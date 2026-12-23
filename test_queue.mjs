import test from 'node:test';
import assert from 'node:assert/strict';
import {createJobQueue, MAX_JOBS, queueSavePayload, applicationBlocker} from './extension/queue.mjs';
import {createQueueStorage} from './extension/queue-storage.mjs';
import {runPreparation, selectRunApplication} from './extension/run-display.mjs';

const link = 'https://job-boards.greenhouse.io/example/jobs/123';
const tick = () => new Promise(resolve => setImmediate(resolve));
const permit = () => ({id: crypto.randomUUID()});
const startAuto = (queue, windowId, applicant, id) =>
  queue.openNext(windowId, applicant, 'single', id, null, undefined, permit());

test('a lost reply after native commit replays the same queue mutation', async () => {
  const session = {};
  const calls = [];
  let durable = [], revision = 0;
  const storage = createQueueStorage({
    session: {get: async key => ({[key]: session[key]}), set: async changes => Object.assign(session, changes)},
    restore: job => ({job}),
    request: async (operation, payload) => {
      if (operation === 'queue-load') return {queueProtocol: 1, jobs: durable, revision, nextOffset: null};
      calls.push(payload);
      if (calls.length === 1) {
        durable = payload.changes.map(change => change.job);
        revision++;
        throw Object.assign(new Error('Lost reply after commit'), {transport: true, retryAfter: 0});
      }
      return {revision, committed: true};
    },
  });
  assert.deepEqual(await storage.load(), []);
  await storage.save([{id: 'saved', windowId: 7, status: 'waiting'}], []);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal((await storage.load())[0].id, 'saved');
  assert.equal(revision, 1);
});

test('a terminal Auto run cannot enroll new links or block another window', async () => {
  const next = link.replace('123', '456');
  let rows = [
    {id: 'finished', applicant: 'Person', windowId: 1, mode: 'auto', run: 'running', status: 'submitted', url: link, canonical: link},
    {id: 'waiting', applicant: 'Person', windowId: 2, mode: 'auto', status: 'waiting', url: next, canonical: next},
  ];
  const queue = createJobQueue({load: async () => rows, save: async updated => { rows = updated; },
    history: async () => ({result: 'clear'}), open: async () => { throw new Error('End of fixture'); }});
  await queue.enqueue(1, [{url: next, canonical: next}], 'Person', false, false, 'auto');
  assert.equal(rows.find(job => job.windowId === 1 && job.status === 'waiting').run, undefined);
  await startAuto(queue, 2, 'Person', 'waiting');
  await queue.idle();
  assert.equal(rows.find(job => job.id === 'finished').run, null);
  assert.equal(rows.find(job => job.id === 'waiting').status, 'attention');
});

test('cold Auto recovery reconciles durable history without a live preview', async () => {
  let rows = [{id: 'interrupted', windowId: null, mode: 'auto', status: 'submitting', attempt: 'reserved'}];
  const queue = createJobQueue({load: async () => rows, save: async updated => { rows = updated; },
    history: async () => ({record: {status: 'submitted', attemptId: 'reserved'}}),
    verify: async () => assert.fail('A terminal history record requires no tab'), submit: () => assert.fail('Never dispatch again')});
  await queue.checkReceipts();
  assert.equal(rows[0].status, 'submitted');
});

test('a successful history check clears a stale companion busy message without another click', async () => {
  let rows = [{id: 'awaiting', windowId: 7, tabId: 44, mode: 'auto', status: 'uncertain', attempt: 'reserved',
    submissionProgress: 'clicked', message: 'The companion is busy. Try again shortly.'}];
  const queue = createJobQueue({load: async () => rows, save: async updated => { rows = updated; },
    history: async (_job, action) => {
      assert.equal(action, 'Lookup');
      return {record: {status: 'needs_verification', attemptId: 'reserved'}};
    },
    verify: async () => false, submit: () => assert.fail('Never dispatch the original application again')});
  await queue.checkReceipts();
  assert.equal(rows[0].status, 'uncertain');
  assert.equal(rows[0].message, 'Submit clicked. No submission response was detected.');
});

test('recovering an in-flight Auto application leaves later jobs waiting in that window', async () => {
  for (const status of ['filling', 'submitting', 'uncertain']) {
    let rows = [{id: 'interrupted', windowId: 7, applicant: 'Applicant', mode: 'auto', run: 'running', status},
      {id: 'next', windowId: 7, applicant: 'Applicant', mode: 'auto', run: 'running', status: 'waiting'}];
    const queue = createJobQueue({load: async () => rows, save: async updated => { rows = updated; },
      open: () => assert.fail('The other job must stay waiting while the original is recovered')});
    const [original, next] = await queue.list(7);
    assert.ok(['attention', 'uncertain'].includes(original.status));
    assert.equal(next.status, 'waiting');
  }
});

test('failed shared ownership is visible and never opens a second form', async () => {
  let rows = [{id: 'waiting', applicant: 'Person', windowId: 7, mode: 'single', status: 'queued', url: link, canonical: link}];
  const queue = createJobQueue({load: async () => rows, save: async updated => { rows = updated; },
    history: async () => ({result: 'clear'}), claim: async () => { throw new Error('Companion disconnected'); },
    open: async () => assert.fail('An unacknowledged claim cannot open the form')});
  await queue.list(7);
  await queue.idle();
  assert.equal(rows[0].status, 'attention');
  assert.match(rows[0].message, /disconnected/);
});

test('a rejected tab-binding write and a failed failure-state write recover when storage returns', async t => {
  const remove = t.mock.fn(async () => {});
  const chrome = globalThis.chrome;
  globalThis.chrome = {tabs: {remove}};
  t.after(() => { globalThis.chrome = chrome; });
  const warn = t.mock.method(console, 'error', () => {});
  let faults = 2;
  let rows = [{id: 'job', windowId: 7, mode: 'single', status: 'queued'}];
  const queue = createJobQueue({load: async () => rows, save: async updated => {
    if (updated[0].status !== 'opening' && faults > 0) {
      faults -= 1;
      throw new Error('Unavailable');
    }
    rows = updated;
  }, history: async () => ({result: 'clear'}), open: async () => 19});
  await queue.list(7);
  await queue.idle();
  assert.equal(remove.mock.calls[0].arguments[0], 19);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal((await queue.list(7))[0].status, 'attention');
});

test('parent exposure must be saved before Single can open a posting', async () => {
  const platform = {scope: 'scope', queueItemId: 'item'};
  let rows = [{id: 'job', windowId: 1, applicant: 'Person', canonical: link, url: link,
    mode: 'single', status: 'queued', platform}];
  const calls = [];
  const queue = createJobQueue({load: async () => rows, save: async updated => { rows = updated; },
    history: async () => ({result: 'clear'}), platformClaim: async (job, action, operationId) => {
      assert.equal(rows[0].platform.operations[action], operationId);
      calls.push(action);
      if (action === 'expose') throw new Error('Parent offline');
      return {attemptId: 'parent-attempt'};
    }, open: async () => { calls.push('open'); return 4; }});
  await queue.list(1);
  await queue.idle();
  assert.deepEqual(calls, ['claim', 'expose']);
  assert.equal(rows[0].platform.attemptId, 'parent-attempt');
  assert.equal(rows[0].status, 'attention');
});

test('a consumed parent dispatch intent leaves the original Auto attempt open for reconciliation', async () => {
  let clicks = 0;
  const calls = [];
  let rows = [{id: 'job', windowId: 1, applicant: 'Person', canonical: link, tabId: 4,
    mode: 'auto', run: 'running', status: 'filled', result: {submitReady: true}, preview: {},
    platform: {scope: 'scope', queueItemId: 'item', attemptId: 'parent-attempt'}}];
  const queue = createJobQueue({load: async () => rows, save: async updated => { rows = updated; },
    history: async (_job, action) => action === 'Reserve' ? {result: 'reserved', attemptId: 'local-attempt'} : {},
    platformClaim: async (_job, action) => { calls.push(action); return {attemptId: 'parent-attempt'}; },
    platformDispatch: async () => { calls.push('dispatch'); return false; },
    submit: async (_job, validate, canDispatch) => {
      if (validate) return {ready: true};
      if (await canDispatch()) ++clicks;
      return {clicked: clicks > 0};
    }, verify: async () => true});
  await queue.list(1);
  await queue.idle();
  assert.equal(clicks, 0);
  assert.deepEqual(calls, ['begin', 'dispatch']);
  assert.equal(rows[0].status, 'uncertain');
  assert.equal(rows[0].attempt, 'local-attempt');
});

test('replicated parent work waits for individual authorization and terminal replay keeps local receipt evidence', async () => {
  let rows = [];
  const queue = createJobQueue({load: async () => rows, save: async updated => { rows = updated; }});
  const remote = {queueItemId: 'parent', revision: 2, applyUrl: link, status: 'queued', role: 'Engineer'};
  assert.equal(typeof queue.mergePlatform, 'function');
  assert.deepEqual(await queue.mergePlatform(7, 'Person', 'scope', [remote]), [{queueItemId: 'parent', revision: 2}]);
  assert.equal(rows[0].status, 'waiting');
  assert.ok(!rows[0].run);
  assert.equal(rows[0].platform.scope, 'scope');
  await queue.mergePlatform(7, 'Person', 'scope', [{...remote, status: 'submitted', revision: 4}]);
  await queue.mergePlatform(7, 'Person', 'scope', [remote]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'submitted');
});

test('closing a held Single tab persists uncertainty once and survives losing the native reply', async () => {
  let rows = [{id: 'job', windowId: 7, tabId: 3, mode: 'single', status: 'filled', preview: {}, result: {},
    platform: {scope: 'scope', queueItemId: 'item', attemptId: 'original'}}];
  let sent = [];
  let offline = true;
  const queue = createJobQueue({load: async () => rows, save: async updated => {rows = updated;}, verify: async () => false,
    platformOutcome: async (job, outcome, evidence) => {
      if (offline) throw new Error('Native companion offline');
      sent.push([job.platform.attemptId, outcome, evidence]);
    }});
  await queue.tabClosed(3);
  assert.equal(rows[0].status, 'uncertain');
  await queue.checkReceipts(undefined, 7).catch(() => {});
  offline = false;
  await queue.checkReceipts(undefined, 7);
  await queue.checkReceipts(undefined, 7);
  assert.deepEqual(sent, [['original', 'needs_verification', 'ambiguous_dispatch']]);
});

test('queue persistence sends only dashboard trace data from large live previews', () => {
  const edit = {id: 'f1', editor: 'page', value: 'Updated answer', pageAction: 'remembered', memoryKind: 'structured'};
  const outcome = {id: 'f1', status: 'retained'};
  const job = {id: 'fixture', status: 'attention', preview: {
    posting: {employer: 'Example', role: 'Engineer', description: 'a'.repeat(24_000)},
    binding: {revision: 'test-revision'}, answers: [edit, {id: 'f2', value: 'draft'}],
  }, result: {outcomes: [{...outcome, unused: 'live detail'}]}};
  const jobs = Array.from({length: 25}, (_, index) => ({...job, id: `fixture-${index}`}));
  assert.ok(Buffer.byteLength(JSON.stringify(jobs)) > 512 * 1024);
  const payload = queueSavePayload(jobs);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 512 * 1024);
  assert.deepEqual(payload[0], {id: 'fixture-0', status: 'attention', preview: {
    posting: {employer: 'Example', role: 'Engineer'}, binding: {revision: 'test-revision'}, answers: [edit],
  }, result: {outcomes: [outcome]}});
  assert.equal(jobs[0].preview.posting.description.length, 24_000);
});

test('preparation progress stays with its attempt and clears when a job fails', async () => {
  const first = {id: 'first', tabId: 41, windowId: 7, mode: 'single', status: 'queued', startedAt: 10};
  const second = {...first, id: 'second', tabId: 42, windowId: 8, startedAt: 11};
  let jobs = [first, second];
  const progress = [];
  const inFlight = new Map();
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
    history: async () => ({result: 'clear'}), onPreparationProgress: snapshot => progress.push(snapshot),
    prepare: async (job, report) => {
      report('classifying');
      await new Promise((resolve, reject) => { inFlight.set(job.id, {resolve, reject, report}); });
      return {fields: []};
    },
    fill: async (_, job, {onProgress}) => {
      onProgress('validating-form');
      return {remaining: [], outcomes: [], submitReady: true};
    }});
  await queue.list(7);
  while (inFlight.size < 2) await tick();
  inFlight.get('first').report('drafting');
  assert.deepEqual(progress.at(-1), {first: {startedAt: 10, stage: 'drafting'}, second: {startedAt: 11, stage: 'classifying'}});
  const fieldCounts = {required: {filled: 11, total: 20}, optional: {filled: 1, total: 4}};
  inFlight.get('first').report(undefined, fieldCounts);
  assert.deepEqual(progress.at(-1).first, {startedAt: 10, stage: 'drafting', fieldCounts});
  assert.equal(progress.at(-1).second.fieldCounts, undefined);
  const before = progress.length;
  inFlight.get('first').report(undefined, structuredClone(fieldCounts));
  assert.equal(progress.length, before);
  inFlight.get('first').report('validating-drafts');
  assert.deepEqual(progress.at(-1).first, {startedAt: 10, stage: 'validating-drafts', fieldCounts});
  inFlight.get('first').reject(new Error('Drafting timed out.'));
  inFlight.get('second').resolve();
  await queue.idle();
  assert.equal(jobs.find(job => job.id === 'first').status, 'attention');
  assert.equal(jobs.find(job => job.id === 'second').status, 'filled');
  assert.ok(progress.some(snapshot => snapshot.second?.stage === 'validating-form'));
  assert.deepEqual(progress.at(-1), {});
  inFlight.get('first').report('validating-drafts');
  assert.deepEqual(progress.at(-1), {});
});

test('Review later keeps the current application in Attention without blocking the next job', async () => {
  const preview = {answers: [{id: 'f1', value: 'Already filled'}]};
  const result = {remaining: ['One question']};
  let jobs = [{id: 'current', windowId: 7, mode: 'single', status: 'attention', tabId: 42, preview, result}];
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; }});
  await queue.reviewLater(7, 'current');
  const [parked] = await queue.list(7);
  assert.equal(parked.status, 'attention');
  assert.equal(parked.deferred, true);
  assert.equal(parked.tabId, 42);
  assert.deepEqual(parked.preview, preview);
  assert.deepEqual(parked.result, result);
  assert.equal(applicationBlocker([parked]), undefined);
  await assert.rejects(queue.reviewLater(8, 'current'));
});

test('clearing shown history preserves other finished jobs, active jobs, and other windows', async () => {
  let jobs = [
    {id: 'shown', windowId: 20, mode: 'single', status: 'submitted'},
    {id: 'other-applicant', windowId: 20, mode: 'single', status: 'submitted'},
    {id: 'other-mode', windowId: 20, mode: 'auto', status: 'deferred'},
    {id: 'other-window', windowId: 21, mode: 'single', status: 'submitted'},
    {id: 'unverified', windowId: 20, mode: 'single', status: 'uncertain'},
  ];
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; }});
  await queue.clear(20, ['shown', 'other-window', 'unverified']);
  assert.deepEqual(jobs.map(job => job.id), ['other-applicant', 'other-mode', 'other-window', 'unverified']);
});

test('page edits stay on the bound Single attempt and cleared values reopen required fields', async () => {
  const preview = {binding: {document_id: 'document', frame_id: 0, revision: 'revision'},
    observation: {signatures: {f1: 'live-signature'}}, answers: [{id: 'f1', status: 'confirmed', value: 'Original'}]};
  let jobs = [{id: 'job', tabId: 10, windowId: 20, mode: 'single', status: 'attention', preview, result: {outcomes: []}}];
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; }});
  const sender = {tab: {id: 10, windowId: 20}, documentId: 'document', frameId: 0};
  const edits = {id: 'job', revision: 'revision', matches: true,
    edits: [{id: 'f1', signature: 'live-signature', value: 'Edited on page', verified: true}],
    validation: {completed: ['f1'], remaining: [], submitReady: true}};
  assert.equal(await queue.pageEditsObserved(edits, {...sender, documentId: 'replacement-document'}), 0);
  assert.equal(await queue.pageEditsObserved({...edits, revision: 'stale'}, sender), 0);
  assert.equal(await queue.pageEditsObserved(edits, sender), 1);
  assert.equal(jobs[0].preview.answers[0].status, 'manual-entry');
  assert.equal(jobs[0].preview.answers[0].value, 'Edited on page');
  assert.equal(jobs[0].status, 'filled');
  await queue.pageEditsObserved({...edits, edits: [{...edits.edits[0], value: '', verified: false}],
    validation: {completed: [], remaining: ['Preferred name'], submitReady: true}}, sender);
  assert.equal(jobs[0].status, 'attention');
  assert.deepEqual(jobs[0].result.outcomes, [{id: 'f1', status: 'cleared'}]);
});

test('new fields are rebound before inline actions are shown, and actions persist to that attempt', async () => {
  const binding = {document_id: 'document', frame_id: 0, revision: 'old'};
  const preview = {binding, observation: {signatures: {f1: 'existing-field'}},
    answers: [{id: 'f1', status: 'draft', value: 'Existing answer'}]};
  let jobs = [{id: 'job', tabId: 10, windowId: 20, mode: 'single', status: 'attention', preview,
    result: {outcomes: [{id: 'f1', status: 'retained'}]}}];
  const sender = {tab: {id: 10, windowId: 20}, documentId: 'document', frameId: 0};
  const edit = {id: 'f1', signature: 'discipline', value: 'Computer Science', verified: true};
  const refreshed = {binding: {...binding, revision: 'new'}, observation: {signatures: {f1: 'discipline', f2: 'existing-field'}},
    answers: [{id: 'f1', status: 'skipped'}, {id: 'f2', status: 'skipped'}]};
  const shown = [];
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
    readPageEdits: async () => ({preview: refreshed, edits: [edit], matches: true,
      validation: {completed: ['f1', 'f2'], remaining: [], submitReady: true}}),
    showPageEditActions: async job => { shown.push(job.preview.binding.revision); },
    applyPageAnswer: async (job, message) => {
      assert.equal(job.preview.binding.revision, 'new');
      assert.equal(message.remember, true);
      const answer = job.preview.answers.find(row => row.id === message.fieldId);
      return {answer: {...answer, pageAction: 'remembered', memoryId: 'saved-record'}, message: 'Saved to SQLite.'};
    }});
  assert.equal(await queue.pageEditsObserved({id: 'job', revision: 'old', refresh: true}, sender), 1);
  assert.deepEqual(shown, ['new']);
  assert.equal(jobs[0].preview.answers[1].value, 'Existing answer');
  assert.equal(jobs[0].preview.answers[0].value, 'Computer Science');
  assert.deepEqual(jobs[0].result.outcomes.map(item => item.id).sort(), ['f1', 'f2']);
  const action = {id: 'job', revision: 'new', fieldId: 'f1', signature: 'discipline', value: edit.value, remember: true};
  await assert.rejects(queue.applyPageAnswer(action, {...sender, documentId: 'another'}), /application changed/);
  await assert.rejects(queue.applyPageAnswer({...action, signature: 'removed-field'}, sender), /question changed/);
  assert.deepEqual(await queue.applyPageAnswer(action, sender), {message: 'Saved to SQLite.', remembered: true});
  assert.equal(jobs[0].preview.answers[0].pageAction, 'remembered');
  // A button drawn before the rescan still saves to the renumbered field.
  const stale = {id: 'job', revision: 'old', fieldId: 'f1', signature: 'existing-field', value: 'Existing answer', remember: true};
  assert.deepEqual(await queue.applyPageAnswer(stale, sender), {message: 'Saved to SQLite.', remembered: true});
  assert.equal(jobs[0].preview.answers[1].pageAction, 'remembered');
});

test('preserves repeated links and limits simultaneous previews across windows', async () => {
  let checkpoint;
  const waiting = new Map();
  const opened = [];
  const queue = createJobQueue({
    load: async () => checkpoint,
    save: async jobs => { checkpoint = structuredClone(jobs); },
    open: async job => { opened.push(job.id); return opened.length; },
    prepare: job => new Promise(resolve => waiting.set(job.id, resolve)),
  });
  await queue.enqueue(7, [link, link, link].map(url => ({url})), 'Applicant', false, true);
  await queue.enqueue(8, [{url: link}], 'Applicant', false, false);
  while (waiting.size < 2) await tick();
  assert.equal(opened.length, 2);
  const [first, second, third] = await queue.list(7);
  assert.notEqual(first.id, second.id);
  assert.equal(third.status, 'queued');
  waiting.get(second.id)({modelCalls: 0});
  while (!waiting.has(third.id)) await tick();
  assert.equal((await queue.list(7))[1].status, 'ready');
  waiting.get(first.id)({modelCalls: 0});
  waiting.get(third.id)({modelCalls: 0});
  await queue.idle();
  const [manual] = await queue.list(8);
  assert.equal(manual.status, 'waiting');
  await queue.openNext(8);
  while (!waiting.has(manual.id)) await tick();
  waiting.get(manual.id)({modelCalls: 0});
  await queue.idle();
  assert.equal((await queue.list(8))[0].status, 'ready');
});

test('recovers ready jobs and makes an interrupted write explicitly retryable', async () => {
  const preview = {modelCalls: 0};
  let saved = [{id: 'ready', windowId: 7, url: link, status: 'ready', preview},
    {id: 'interrupted', windowId: 7, url: link, status: 'filling', preview}];
  const queue = createJobQueue({load: async () => saved, save: async jobs => { saved = structuredClone(jobs); },
    fill: async () => ({outcomes: [{status: 'retained'}]})});
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['ready', 'attention']);
  await queue.fill(7, 'interrupted');
  await queue.idle();
  assert.equal((await queue.list(7))[1].status, 'filled');
  await assert.rejects(queue.fill(8, 'ready'));
});

test('reopens a stale tab when the user refreshes its job', async () => {
  let jobs = [{id: 'old', windowId: 7, tabId: 42, status: 'attention', url: link}];
  const queue = createJobQueue({load: async () => jobs, save: async value => { jobs = value; },
    open: async () => 43, prepare: async job => ({tab: job.tabId})});
  await queue.retry(7, 'old', true, null);
  await queue.idle();
  assert.equal((await queue.list(7))[0].preview.tab, 43);
});

test('refreshing the same applicant and current job tab updates its existing card', async () => {
  let jobs = [{id: 'old', windowId: 7, tabId: 42, status: 'ready', url: link, canonical: link,
    applicant: 'Applicant', preview: {modelCalls: 1}}];
  const queue = createJobQueue({load: async () => jobs, save: async value => { jobs = value; },
    prepare: async job => ({modelCalls: job.useCodex ? 1 : 0})});
  await queue.enqueue(7, [{url: link, canonical: link, tabId: 42}], 'Applicant', false, true);
  await queue.idle();
  const [job] = await queue.list(7);
  assert.equal(jobs.length, 1);
  assert.equal(job.id, 'old');
  assert.equal(job.preview.modelCalls, 0);
});

test('automatically refreshes a changed form and fills newly confirmed answers once', async () => {
  const previous = {binding: {document_id: 'doc'}, observation: {signatures: {f1: 'original'}}};
  const updated = {binding: {document_id: 'doc'}, observation: {signatures: {f1: 'original', f2: 'new'}}};
  let jobs = [{id: 'old', windowId: 7, tabId: 42, status: 'ready', url: link, preview: previous}];
  const fills = [];
  const queue = createJobQueue({load: async () => jobs, save: async value => { jobs = value; },
    prepare: async () => updated,
    fill: async (preview, job, options) => {
      fills.push([preview, options]);
      return fills.length === 1 ? {followUp: true, remaining: ['Follow-up'], outcomes: [{id:'f1', status:'retained'}]}
        : {followUp: false, remaining: [], outcomes: [{id:'f1', status:'retained'}, {id:'f2', status:'retained'}]};
    }});
  await queue.fill(7, 'old');
  await queue.idle();
  assert.equal(fills.length, 2);
  assert.equal(fills[1][0], updated);
  assert.equal(fills[1][1].previous, previous);
  assert.equal(typeof fills[1][1].canContinue, 'function');
  const [job] = await queue.list(7);
  assert.equal(job.status, 'filled');
  assert.deepEqual(job.result.outcomes, [{id:'f1', status:'retained'}, {id:'f2', status:'retained'}]);
});

test('only missing or conflicting required answers block required-field completion', async () => {
  const preview = {fields: [{id: 'f1', required: true}, {id: 'f2', required: false}]};
  let jobs = [{id:'old', windowId:7, tabId:42, status:'ready', url:link, preview}];
  let status = 'retained';
  const queue = createJobQueue({load: async () => jobs, save: async value => { jobs = value; },
    fill: async () => ({changed:false, remaining:[], outcomes:[{id:'f1', status}, {id:'f2', status:'unsupported'}]})});
  await queue.fill(7, 'old');
  await queue.idle();
  assert.equal((await queue.list(7))[0].status, 'filled');
  status = 'existing';
  await queue.fill(7, 'old');
  await queue.idle();
  assert.equal((await queue.list(7))[0].status, 'attention');
});

test('final completion review catches required and optional values that are no longer complete', async () => {
  const preview = {fields: [{id: 'f1', required: true}, {id: 'f2', required: false}]};
  let jobs = [{id: 'job', windowId: 7, status: 'ready', preview}];
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
    fill: async () => ({changed: false, remaining: [], completed: [], submitReady: true,
      outcomes: [{id: 'f1', status: 'retained'}, {id: 'f2', status: 'retained'}]})});
  await queue.fill(7, 'job');
  await queue.idle();
  const [job] = await queue.list(7);
  assert.equal(job.status, 'attention');
  assert.deepEqual(job.result.outcomes.map(row => row.status), ['unverified', 'unverified']);
});

test('follows successive conditional questions on the same application page', async () => {
  const initial = {binding: {document_id: 'doc', frame_id: 0}, observation: {signatures: {f1: 'first'}}};
  const second = {...initial, observation: {signatures: {f1: 'first', f2: 'second'}}};
  const third = {...initial, observation: {signatures: {f1: 'first', f2: 'second', f3: 'third'}}};
  let jobs = [{id: 'one', windowId: 7, tabId: 42, status: 'ready', url: link, preview: initial}];
  let pass = 0;
  const queue = createJobQueue({load: async () => jobs, save: async value => { jobs = value; },
    prepare: async () => pass === 1 ? second : third,
    fill: async preview => {
      pass += 1;
      return {followUp: pass < 3, remaining: [], submitReady: pass === 3,
        outcomes: Object.keys(preview.observation.signatures).map(id => ({id, status: 'retained'}))};
    }});
  await queue.fill(7, 'one');
  await queue.idle();
  const [job] = await queue.list(7);
  assert.equal(pass, 3);
  assert.equal(job.status, 'filled');
  assert.deepEqual(job.result.outcomes.map(row => row.id), ['f1', 'f2', 'f3']);
});

function workflowFixture(seed = [], options = {}) {
  let rows = seed;
  let manualReceipt = false;
  const events = [];
  const preview = {binding: {document_id: 'fixture-document', frame_id: 0},
    fields: [{id: 'name', required: true}, {id: 'extra', required: false}]};
  const queue = createJobQueue({load: async () => rows, save: async next => { rows = next; },
    open: async job => { events.push(['open', job.canonical]); return rows.indexOf(job) + 1; },
    prepare: async () => preview,
    fill: async () => ({remaining: [], completed: ['name'], submitReady: true,
      outcomes: [{id: 'name', status: 'retained'}, {id: 'extra', status: 'unsupported'}]}),
    history: async (job, action, detail) => {
      events.push([action, job.canonical, detail?.outcome]);
      if (action === 'Reserve') return {result: 'reserved', attemptId: 'fixture-attempt'};
      if (action === 'RecordReceipt') return {record: {status: 'submitted'}};
      return {result: 'clear'};
    },
    submit: async (job, validateOnly) => {
      if (validateOnly) return {ready: true};
      assert.equal(rows.find(row => row.id === job.id).status, 'submitting');
      assert.equal(rows.find(row => row.id === job.id).attempt, 'fixture-attempt');
      events.push(['click', job.canonical]);
      return {clicked: true, clickObserved: true};
    },
    verify: async job => (job.mode === 'auto' && events.some(([event, url]) => event === 'click' && url === job.canonical)) || manualReceipt,
    ...options,
  });
  return {queue, events, confirmManual: () => { manualReceipt = true; }};
}

for (const parallel of [2, 3, 4, 5]) test(`Auto bounds background jobs at ${parallel} and replenishes only this applicant`, async () => {
  const permission = {...permit(), parallel};
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const started = [];
  const {queue, events} = workflowFixture([], {
    open: async job => {
      assert.equal(job.activate, false);
      started.push(job.id);
      const tab = started.length;
      await gate;
      return tab;
    },
  });
  const targets = [1, 2, 3, 4, 5, 6].map(i => ({url: link + i, canonical: link + i}));
  await queue.enqueue(7, targets, 'Applicant', false, false, 'single');
  await queue.enqueue(7, targets.slice(0, 1), 'Other', false, false, 'single');
  await queue.openNext(7, 'Applicant', 'single', undefined, null, undefined, permission);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.length, parallel);
  const again = await queue.openNext(7, 'Applicant', 'single', undefined, null, undefined, permission);
  assert.equal(again.started, false);
  release();
  await queue.idle();
  assert.equal(new Set(started).size, 6);
  assert.equal(events.filter(([event]) => event === 'click').length, 6);
  assert.deepEqual((await queue.list(7)).map(job => job.status), [...Array(6).fill('submitted'), 'waiting']);
});

test('switching to Single revokes all three concurrent jobs before submission', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const opened = [];
  const {queue, events} = workflowFixture([], {
    open: async job => {
      const id = opened.push(job.id);
      await gate;
      return id;
    },
  });
  const targets = [1, 2, 3, 4].map(i => ({url: link + i, canonical: link + i}));
  await queue.enqueue(7, targets, 'Applicant', false, true, 'single', undefined, false, undefined,
    {...permit(), parallel: 3});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened.length, 3);
  await queue.setSubmissionPermission(7, 'Applicant', null);
  release();
  await queue.idle();
  assert.equal(events.some(([event]) => event === 'click'), false);
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['filled', 'filled', 'filled', 'waiting']);
});

test('parallel Auto closes only the saved successful tab and leaves its review peer open', async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  let rows = [];
  const removed = [];
  const tabs = [41, 42].map(id => ({id, windowId: 7, url: link + id}));
  const {queue, events} = workflowFixture([], {
    save: async next => { rows = next; },
    submit: async (_, validateOnly) => validateOnly ? {ready: true, receiptBaseline: []} : {clicked: true},
    verify: async job => job.tabId === 41,
    open: async job => job.canonical === link ? 41 : 42,
    fill: async (_, job) => ({outcomes: [], remaining: job.tabId === 41 ? [] : ['Name'], submitReady: job.tabId === 41}),
  });
  globalThis.chrome = {tabs: {
    get: async id => tabs.find(tab => tab.id === id), query: async () => tabs,
    remove: async id => removed.push([id, rows.find(row => row.tabId === id)?.status, events.at(-1)[0]]),
  }};
  await queue.enqueue(7, [link, link + '2'].map(url => ({url, canonical: url})), 'Applicant',
    false, true, 'single', undefined, false, undefined, {...permit(), parallel: 2});
  await queue.idle();
  assert.deepEqual(removed, [[41, 'submitted', 'Resolve']]);
  await queue.tabClosed(41);
  assert.deepEqual(rows.map(row => [row.status, row.tabId]), [['submitted', null], ['attention', 42]]);
});

test('late Auto receipts close only an unchanged, unpinned queue tab with another tab open', async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  for (const scenario of ['success', 'pinned', 'last', 'moved', 'navigated', 'user', 'unverified', 'failure']) {
    const tab = {id: 41, windowId: scenario === 'moved' ? 9 : 7, url: link, pinned: scenario === 'pinned'};
    const removed = [];
    globalThis.chrome = {tabs: {
      get: async () => tab,
      query: async () => scenario === 'last' ? [tab] : [{...tab, url: scenario === 'navigated' ? link + '2' : link}, {id: 42}],
      remove: async id => {
        removed.push(id);
        if (scenario === 'failure') throw new Error('Already closed');
      },
    }};
    const job = {id: 'late', applicant: 'Applicant', tabId: 41, windowId: 7, mode: 'auto', status: 'uncertain',
      openedByQueue: scenario !== 'user', canonical: link, attempt: 'a', receiptBaseline: []};
    const {queue} = workflowFixture([job], {
      history: async () => ({record: {status: 'needs_verification', attemptId: 'a'}}),
      verify: async () => scenario !== 'unverified',
    });
    await queue.checkReceipts(41, 7);
    await queue.idle();
    assert.deepEqual(removed, ['success', 'failure'].includes(scenario) ? [41] : [], scenario);
    assert.equal((await queue.list(7))[0].status, scenario === 'unverified' ? 'uncertain' : 'submitted', scenario);
  }
});

test('Auto advances after proof even when older applications still need review', async () => {
  const parked = [
    {id: 'older-review', windowId: 7, mode: 'single', status: 'attention', applicant: 'Other applicant'},
    {id: 'older-unverified', windowId: 7, mode: 'auto', status: 'uncertain', applicant: 'Applicant'},
  ];
  const {queue, events} = workflowFixture(parked);
  const urls = [link, link.replace('123', '124'), link.replace('123', '125')];
  const targets = urls.map(url => ({url, canonical: url}));
  await queue.enqueue(7, [...targets, targets[0]], 'Applicant', false, false, 'single');
  const jobs = (await queue.list(7)).filter(job => job.status === 'waiting');
  assert.equal(jobs.length, 3);
  assert.deepEqual(events, []);
  await startAuto(queue, 7, 'Applicant', jobs[0].id);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['attention', 'uncertain', 'submitted', 'submitted', 'submitted']);
  assert.deepEqual(events, urls.flatMap(url => [
    ['Lookup', url, undefined], ['open', url], ['Reserve', url, undefined],
    ['Begin', url, undefined], ['click', url], ['Resolve', url, 'submitted'],
  ]));
});

test('both modes prepare and fill once and only permission turns Ready into a submit click', async () => {
  const fields = [{id: 'f1', question: 'Why this role?', required: true},
    {id: 'f2', question: 'Anything else?', required: false}];
  const phases = [];
  for (const permission of [null, permit()]) {
    const {queue, events} = workflowFixture([], {
      prepare: async job => {
        assert.equal(job.useCodex, true);
        phases.push('prepare');
        return {fields, binding: {document_id: 'fixture-doc', frame_id: 0},
          observation: {signatures: {f1: 'first', f2: 'second'}},
          answers: [{id: 'f1', status: 'draft', review_required: true}, {id: 'f2', status: 'draft', review_required: true}]};
      },
      fill: async () => {
        phases.push('fill');
        return {changed: true, remaining: [], completed: ['f1'],
          outcomes: [{id: 'f1', status: 'review'}, {id: 'f2', status: 'unverified'}], submitReady: true};
      },
    });
    await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', true, true, 'single', undefined, false, undefined, permission);
    await queue.idle();
    const [job] = await queue.list(7);
    assert.equal(job.status, permission ? 'submitted' : 'filled');
    assert.equal(events.filter(([event]) => event === 'click').length, permission ? 1 : 0);
  }
  assert.deepEqual(phases, ['prepare', 'fill', 'prepare', 'fill']);
});

test('Auto waits for a required answer and resumes the same form before advancing', async () => {
  const urls = [123, 124, 125].map(id => link.replace('123', String(id)));
  let complete = false;
  const {queue, events} = workflowFixture([], {
    prepare: async job => {
      if (job.canonical === urls[1]) throw new Error('ineligible:unavailable');
      return {fields: [{id: 'required', question: 'Required question', required: true}],
        answers: [{id: 'required', status: 'unresolved'}], observation: {signatures: {required: 'required'}}};
    },
    fill: async (_preview, job) => job.canonical === urls[0]
      ? {remaining: ['Required question'], submitReady: false, outcomes: []}
      : {remaining: [], submitReady: true, outcomes: [{id: 'required', status: 'retained'}]},
    readPageEdits: async () => ({matches: true, edits: [], validation: {
      remaining: complete ? [] : ['Required question'], completed: complete ? ['required'] : [], submitReady: complete,
    }}),
    submit: async (job, validateOnly) => {
      if (validateOnly) return {ready: complete};
      events.push(['click', job.canonical]);
      return {clicked: true};
    },
  });
  await queue.enqueue(7, urls.map(url => ({url, canonical: url})), 'Applicant', false, false, 'auto');
  const jobs = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', jobs[0].id);
  await queue.idle();
  const held = await queue.list(7);
  assert.deepEqual(held.map(job => job.status), ['attention', 'waiting', 'waiting']);
  await queue.checkReceipts(undefined, 7);
  assert.deepEqual(events.filter(([action]) => action === 'open').map(([, url]) => url), [urls[0]]);
  complete = true;
  await queue.checkReceipts(undefined, 7);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'skipped', 'submitted']);
  assert.deepEqual(events.filter(([action]) => action === 'click').map(([, url]) => url), [urls[0], urls[2]]);
});

test('Auto submits a complete form and records optional answers omitted at dispatch', async () => {
  const {queue, events} = workflowFixture([], {
    fill: async () => ({remaining: [], completed: ['name'], submitReady: true,
      outcomes: [{id: 'extra', status: 'unverified'}]}),
    submit: async (job, validateOnly) => {
      if (validateOnly) return {ready: true};
      events.push(['click', job.canonical]);
      return {clicked: true, omittedOptional: ['extra']};
    },
  });
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', true, true, 'single', undefined, false, undefined, permit());
  await queue.idle();
  const [job] = await queue.list(7);
  assert.equal(job.status, 'submitted');
  assert.deepEqual(events.filter(([action]) => action === 'click'), [['click', link]]);
  assert.equal(job.result.outcomes.find(outcome => outcome.id === 'extra').status, 'skipped');
});

test('a stale Attention status cannot block live revalidation of an authorized complete application', async () => {
  const {queue, events} = workflowFixture([{id: 'prepared', windowId: 7, tabId: 42, applicant: 'Applicant', canonical: link,
    mode: 'auto', run: 'running', runId: permit().id, status: 'attention', message: 'Needs review', preview: {},
    result: {remaining: [], completed: ['name'], submitReady: true, outcomes: [{id: 'extra', status: 'review'}]}}]);
  await queue.idle();
  assert.equal((await queue.list(7))[0].status, 'submitted');
  assert.deepEqual(events.filter(([action]) => action === 'click'), [['click', link]]);
});

test('Auto waits when the final check refuses the click after preflight passed', async () => {
  let tries = 0;
  const {queue} = workflowFixture([], {
    submit: async (_job, validateOnly) => {
      if (validateOnly) return {ready: true};
      tries++;
      return {clicked: false, reason: 'The site still reports an invalid form value.'};
    },
  });
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', true, true, 'single', undefined, false, undefined, permit());
  await queue.idle();
  assert.equal((await queue.list(7))[0].status, 'attention');
  assert.equal(tries, 1);
});

test('Auto reports an employer validation failure after one click and keeps the receipt lock', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const urls = [link, link.replace('123', '124')];
  const {queue, events} = workflowFixture([], {
    submit: async (job, validateOnly) => {
      if (validateOnly) return {ready: true};
      events.push(['click', job.canonical]);
      return {clicked: true, validationRejection: 'The site blocked Submit on a conditional field.'};
    },
    verify: async () => { now += 9000; return false; },
  });
  await queue.enqueue(7, urls.map(url => ({url, canonical: url})), 'Applicant', false, false, 'single');
  await startAuto(queue, 7, 'Applicant', (await queue.list(7))[0].id);
  await queue.idle();
  const [job, next] = await queue.list(7);
  assert.equal(job.status, 'uncertain');
  assert.equal(job.submissionValidationBlocked, true);
  assert.match(job.message, /conditional field/);
  assert.equal(next.status, 'waiting');
  assert.deepEqual(events.filter(([action]) => action === 'click'), [['click', link]]);
  assert.deepEqual(events.filter(([action]) => action === 'Resolve'), [['Resolve', link, 'needs_verification']]);
});

test('Auto waits at verification before clicking and Retry keeps the original run authorization', async () => {
  let verified = false;
  const {queue, events} = workflowFixture([], {prepare: async () => {
    if (!verified) throw new Error('blocked:challenge');
    return {fields: []};
  }});
  const urls = [link, link.replace('123', '124')];
  await queue.enqueue(7, urls.map(url => ({url, canonical: url})), 'Applicant', false, false, 'auto');
  const jobs = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', jobs[0].id);
  await queue.idle();
  const [held, next] = await queue.list(7);
  assert.match(held.message, /verification/);
  assert.equal(next.status, 'waiting');
  assert.ok(!events.some(([action]) => action === 'Reserve'));
  verified = true;
  await queue.retry(7, held.id, false, held.tabId);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'submitted']);
  assert.deepEqual(events.filter(([action]) => action === 'click').map(([, url]) => url), urls);
});

test('Auto resumes a verification hold when the same job form becomes readable', async () => {
  let cleared = false;
  const {queue, events} = workflowFixture([], {
    prepare: async () => {
      if (!cleared) throw new Error('blocked:challenge');
      return {fields: []};
    },
    formAvailable: async job => job.canonical === link && cleared,
  });
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', false, false, 'auto');
  const [waiting] = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', waiting.id);
  await queue.idle();
  await queue.checkReceipts(undefined, 7);
  assert.equal((await queue.list(7))[0].status, 'attention');
  cleared = true;
  await queue.checkReceipts(undefined, 7);
  await queue.idle();
  assert.equal((await queue.list(7))[0].status, 'submitted');
  assert.equal(events.filter(([action]) => action === 'open').length, 1);
  assert.equal(events.filter(([action]) => action === 'click').length, 1);
});

test('Auto releases a refused click when the live form changes and keeps the window on that job', async () => {
  const urls = [link, link.replace('123', '124')];
  let refreshed = false;
  const {queue, events} = workflowFixture([], {submit: async (job, validateOnly) => {
    if (validateOnly) return {ready: true};
    if (!refreshed) return {clicked: false, changed: true, reason: 'The form changed.'};
    events.push(['click', job.canonical]);
    return {clicked: true};
  }});
  await queue.enqueue(7, urls.map(url => ({url, canonical: url})), 'Applicant', false, false, 'auto');
  const jobs = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', jobs[0].id);
  await queue.idle();
  const [held, next] = await queue.list(7);
  assert.equal(held.status, 'attention');
  assert.equal(held.attempt, null);
  assert.equal(next.status, 'waiting');
  assert.deepEqual(events.filter(([action]) => action === 'Resolve'), [['Resolve', link, 'not_submitted']]);
  refreshed = true;
  await queue.retry(7, held.id, false, held.tabId);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'submitted']);
});

test('Auto confirms and advances when navigation closes the dispatch response channel', async () => {
  const next = link.replace('123', '124');
  let originalClicks = 0;
  const {queue, events} = workflowFixture([], {
    submit: async (job, validateOnly) => {
      if (validateOnly) return {ready: true};
      if (job.canonical === link) {
        originalClicks++;
        throw new Error('Chrome lost the form document during navigation.');
      }
      return {clicked: true};
    },
    verify: async job => job.canonical === next || originalClicks === 1,
  });
  await queue.enqueue(7, [link, next].map(url => ({url, canonical: url})), 'Applicant', false, false, 'auto');
  const [first] = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', first.id);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'submitted']);
  assert.equal(originalClicks, 1);
  assert.deepEqual(events.filter(([action]) => action === 'Resolve'),
    [['Resolve', link, 'submitted'], ['Resolve', next, 'submitted']]);
});

test('a stopped Auto run cannot use the authorization from a new run to click', {timeout: 5000}, async () => {
  const began = Promise.withResolvers();
  const release = Promise.withResolvers();
  const dispatches = [];
  const {queue, events} = workflowFixture([], {submit: async (job, validateOnly, canDispatch) => {
    if (validateOnly) return {ready: true};
    if (!dispatches.length) {
      began.resolve(job.runId);
      await release.promise;
    }
    const clicked = await canDispatch();
    dispatches.push([job.runId, clicked]);
    if (clicked) events.push(['click', job.canonical]);
    return {clicked};
  }});
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', false, false, 'auto');
  const [waiting] = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', waiting.id);
  const oldRun = await began.promise;
  await queue.setSubmissionPermission(7, 'Applicant', null);
  await queue.setSubmissionPermission(7, 'Applicant', permit(), waiting.id);
  const [restarted] = await queue.list(7);
  assert.notEqual(restarted.runId, oldRun);
  release.resolve();
  await queue.idle();
  assert.deepEqual(dispatches, [[oldRun, false], [restarted.runId, true]]);
  assert.equal((await queue.list(7))[0].status, 'submitted');
});

test('an unconfirmed Auto click pauses its window until the original receipt is verified', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const urls = [link, link.replace('123', '124')];
  let confirmed = false;
  const {queue, events} = workflowFixture([], {
    history: async (job, action) => action === 'Reserve' ? {result: 'reserved', attemptId: 'fixture-attempt'}
      : action === 'Lookup' && job.status === 'uncertain'
        ? {result: 'found', record: {status: 'needs_verification', attemptId: 'fixture-attempt'}} : {result: 'clear'},
    verify: async job => {
      now += 9000;
      return job.canonical !== link || confirmed;
    },
  });
  await queue.enqueue(7, urls.map(url => ({url, canonical: url})), 'Applicant', false, false, 'auto');
  const jobs = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', jobs[0].id);
  await queue.idle();
  const held = await queue.list(7);
  assert.deepEqual(held.map(job => job.status), ['uncertain', 'waiting']);
  assert.equal(held[0].submissionProgress, 'clicked');
  assert.equal(held[0].message, 'Submit clicked. No submission response was detected.');
  assert.deepEqual(events.filter(([action]) => action === 'click'), [['click', link]]);
  confirmed = true;
  await queue.checkReceipts(undefined, 7);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'submitted']);
});

test('Auto rechecks the original receipt after one second and retries at most once', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const atOneSecond of [true, 'retry:ready', 'pending:site']) {
    const clicks = [];
    let retryCheck = 0;
    const {queue} = workflowFixture([], {
      submit: async (job, preflight, authorize, retry) => {
        if (preflight) return {ready: true};
        assert.equal(await authorize(), true);
        clicks.push({time: now, retry: Boolean(retry), attempt: job.attempt});
        return {clicked: true, clickObserved: true, retryEligible: !retry};
      },
      verify: async (_job, _watch, checkRetry) => {
        if (checkRetry) {
          retryCheck++;
          assert.ok(now - clicks[0].time >= 1000);
          return atOneSecond;
        }
        if (clicks.length === 1 && !retryCheck) now += 1000;
        else now += 20_000;
        return false;
      },
    });
    await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', false, false, 'auto');
    const [first] = await queue.list(7);
    await startAuto(queue, 7, 'Applicant', first.id);
    await queue.idle();
    const [result] = await queue.list(7);
    assert.equal(retryCheck, 1);
    assert.equal(clicks.length, atOneSecond === 'retry:ready' ? 2 : 1);
    assert.ok(clicks.every(click => click.attempt === clicks[0].attempt));
    assert.equal(result.status, atOneSecond === true ? 'submitted' : 'uncertain');
    assert.equal(Boolean(result.submissionRetried), atOneSecond === 'retry:ready');
  }
});

test('Auto reports and retains an employer pending state until a late receipt resolves it', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let confirmed = false;
  const {queue, events} = workflowFixture([], {
    history: async (job, action) => action === 'Reserve' ? {result: 'reserved', attemptId: 'fixture-attempt'}
      : action === 'Lookup' && job.status === 'uncertain'
        ? {result: 'found', record: {status: 'needs_verification', attemptId: 'fixture-attempt'}} : {result: 'clear'},
    verify: async () => {
      now += 13_000;
      return confirmed ? true : 'pending:site';
    },
  });
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', false, false, 'auto');
  const [waiting] = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', waiting.id);
  await queue.idle();
  const [pending] = await queue.list(7);
  assert.equal(pending.status, 'uncertain');
  assert.equal(pending.submissionProgress, 'site-pending');
  assert.match(pending.message, /site showed that it was submitting/);
  confirmed = true;
  await queue.checkReceipts(undefined, 7);
  assert.equal((await queue.list(7))[0].status, 'submitted');
  assert.deepEqual(events.filter(([action]) => action === 'click'), [['click', link]]);
});

test('Auto keeps the original dispatch locked during verification and advances after its receipt', async () => {
  const urls = [link, link.replace('123', '124')];
  let verified = false;
  const {queue, events} = workflowFixture([], {
    history: async (job, action) => {
      if (action === 'Reserve') return {result: 'reserved', attemptId: 'fixture-attempt'};
      if (action === 'Lookup' && job.status === 'uncertain') {
        return {result: 'found', record: {status: 'needs_verification', attemptId: 'fixture-attempt'}};
      }
      return {result: 'clear'};
    },
    verify: async job => job.canonical !== urls[0] || verified ? true : 'blocked:challenge',
  });
  await queue.enqueue(7, urls.map(url => ({url, canonical: url})), 'Applicant', false, false, 'auto');
  const jobs = await queue.list(7);
  await startAuto(queue, 7, 'Applicant', jobs[0].id);
  await queue.idle();
  const [held, next] = await queue.list(7);
  assert.equal(held.status, 'uncertain');
  assert.equal(held.attempt, 'fixture-attempt');
  assert.equal(next.status, 'waiting');
  await assert.rejects(queue.retry(7, held.id, false, held.tabId), /existing outcome/);
  await queue.checkReceipts(undefined, 7);
  assert.deepEqual(events.filter(([action]) => action === 'click').map(([, url]) => url), [urls[0]]);
  verified = true;
  await queue.checkReceipts(undefined, 7);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'submitted']);
  assert.deepEqual(events.filter(([action]) => action === 'click').map(([, url]) => url), urls);
});

test('preparation errors use the same Attention state and Retry in both modes', async () => {
  for (const permission of [null, permit()]) {
    let attempts = 0;
    const {queue, events} = workflowFixture([], {
      prepare: async () => {
        if (++attempts === 1) throw Object.assign(new Error('Temporarily busy'), {code: 'host_busy'});
        return {fields: [{id: 'name', required: true}]};
      },
    });
    await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', false, true, 'single', undefined, false, undefined, permission);
    await queue.idle();
    const [held] = await queue.list(7);
    assert.equal(held.status, 'attention');
    assert.match(held.message, /Temporarily busy/);
    assert.ok(!events.some(([action]) => action === 'click'));
    await queue.retry(7, held.id, false, held.tabId, undefined, permission);
    await queue.idle();
    assert.equal((await queue.list(7))[0].status, permission ? 'submitted' : 'filled');
    assert.equal(attempts, 2);
  }
});

test('permission can submit a form prepared in Single without preparing it again', async () => {
  const {queue, events} = workflowFixture();
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', true, true, 'single');
  await queue.idle();
  const [ready] = await queue.list(7);
  assert.equal(ready.status, 'filled');
  assert.ok(!events.some(([action]) => action === 'click'));
  await queue.setSubmissionPermission(7, 'Applicant', permit(), ready.id);
  await queue.idle();
  assert.equal((await queue.list(7))[0].status, 'submitted');
  assert.deepEqual(events.filter(([action]) => action === 'open' || action === 'click'), [['open', link], ['click', link]]);
});

test('scraped imports go to the same waiting queue while submission permission is enabled', async () => {
  const {queue, events} = workflowFixture();
  const permission = permit();
  await queue.setSubmissionPermission(7, 'Applicant', permission);
  await queue.importScraped(7, [{url: link, canonical: link}], 'Applicant');
  await queue.idle();
  const [waiting] = await queue.list(7);
  assert.equal(waiting.status, 'waiting');
  assert.deepEqual(events, []);
  await queue.openNext(7, 'Applicant', 'single', waiting.id, null, undefined, permission);
  await queue.idle();
  assert.equal((await queue.list(7))[0].status, 'submitted');
});

test('scraped imports deduplicate across windows and remain isolated by applicant', async () => {
  const {queue} = workflowFixture();
  const target = {url: link, canonical: link};
  await queue.enqueue(7, [target], 'Applicant', false, false, 'single');
  assert.equal((await queue.importScraped(8, [target], 'Applicant')).duplicates, 1);
  await queue.importScraped(8, [target], 'Other Applicant');
  assert.deepEqual((await queue.list(8)).map(job => [job.applicant, job.status]), [['Other Applicant', 'waiting']]);
  await queue.enqueue(9, [target], 'Other Applicant', false, false, 'single');
  assert.deepEqual(await queue.list(9), []);
});

test('waiting scraped jobs can be rebound after their Chrome window closes', async () => {
  const {queue} = workflowFixture();
  await queue.importScraped(7, [{url: link, canonical: link}], 'Applicant');
  await queue.rebindScrapedWaitingJobs(8, new Set([7, 8]));
  assert.equal((await queue.list(8)).length, 0);
  await queue.rebindScrapedWaitingJobs(8, new Set([8]));
  assert.equal((await queue.list(7)).length, 0);
  assert.equal((await queue.list(8))[0].status, 'waiting');
});

test('scraped imports keep the jobs that fit and leave the remainder for a later handoff', async () => {
  const fullRows = Array.from({length: MAX_JOBS - 1}, (_, index) => ({
    id: String(index), windowId: 7, applicant: 'Applicant', canonical: link + index, mode: 'single', status: 'waiting',
  }));
  const {queue} = workflowFixture(fullRows);
  const targets = [link, link.replace('123', '124')].map(url => ({url, canonical: url}));
  assert.deepEqual((await queue.importScraped(7, targets, 'Applicant')).consumed, [link]);
  assert.equal((await queue.list(7)).length, MAX_JOBS);
});

test('Single automatically prepares the next job only after a submission is verified and recorded', async () => {
  const {queue, events, confirmManual} = workflowFixture();
  const urls = [link, link.replace('123', '124')];
  await queue.enqueue(7, urls.map(url => ({url, canonical: url})), 'Applicant', false, true, 'single');
  await queue.idle();
  await queue.openNext(7, 'Applicant', 'single');
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['filled', 'waiting']);
  const [first] = await queue.list(7);
  const sender = {tab: {id: first.tabId, windowId: 7}, frameId: 0};
  await queue.manualStarted(first.id, {...sender, documentId: 'wrong-tab-document'});
  assert.equal((await queue.list(7))[0].status, 'filled');
  await queue.manualStarted(first.id, {...sender, documentId: 'fixture-document'});
  assert.equal(await queue.busy(), true);
  await queue.openNext(7, 'Applicant', 'single');
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['manual-submitting', 'waiting']);
  confirmManual();
  await queue.checkReceipts();
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'filled']);
  assert.deepEqual(events.map(([action]) => action), ['Lookup', 'open', 'RecordReceipt', 'Lookup', 'open']);
});

test('a receipt navigation during a manual check is retried before the queue advances', async () => {
  let startWatch, finishOldPage;
  const checks = [];
  const watching = new Promise(resolve => { startWatch = resolve; });
  const oldPage = new Promise(resolve => { finishOldPage = resolve; });
  const {queue, events} = workflowFixture([], {
    verify: async (job, waitMs) => {
      const target = {tabId: job.tabId, waitMs};
      checks.push(target);
      if (checks.length > 1) return true;
      startWatch(target);
      return oldPage;
    },
  });
  const urls = [link, link.replace('123', '124')];
  await queue.enqueue(7, urls.map(url => ({url, canonical: url})), 'Applicant', false, true, 'single');
  await queue.idle();
  const [first] = await queue.list(7);
  assert.equal(await queue.manualStarted(first.id, {tab: {id: first.tabId, windowId: 7},
    frameId: 0, documentId: 'fixture-document'}), true);
  const check = queue.checkReceipts(first.tabId, 7, true);
  assert.deepEqual(await watching, {tabId: first.tabId, waitMs: 15000});
  await queue.checkReceipts(first.tabId, 7, true);
  await queue.openNext(7, 'Applicant', 'single');
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['manual-submitting', 'waiting']);
  finishOldPage(false);
  await check;
  assert.deepEqual(checks, [{tabId: first.tabId, waitMs: 15000}, {tabId: first.tabId, waitMs: 15000}]);
  assert.equal(events.filter(([action]) => action === 'RecordReceipt').length, 1);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'filled']);
});

test('Pause & go next starts the next Single job while the old receipt is still pending', async () => {
  let startWatch, showReceipt;
  const watching = new Promise(resolve => { startWatch = resolve; });
  const receipt = new Promise(resolve => { showReceipt = resolve; });
  const next = link.replace('123', '124');
  const {queue, events} = workflowFixture([], {
    verify: job => { assert.equal(job.canonical, link); startWatch(); return receipt; },
  });
  await queue.enqueue(7, [link, next].map(url => ({url, canonical: url})), 'Applicant', false, true, 'single');
  await queue.idle();
  const [current, waiting] = await queue.list(7);
  await queue.manualStarted(current.id, {tab: {id: current.tabId, windowId: 7}, frameId: 0, documentId: 'fixture-document'});
  const check = queue.checkReceipts(current.tabId, 7, true);
  await watching;

  const mismatched = await queue.openNext(7, 'Applicant', 'single', undefined, {previousId: waiting.id, pauseConfirmation: true});
  assert.equal(mismatched.blockedId, current.id);
  const result = await queue.openNext(7, 'Applicant', 'single', undefined, {previousId: current.id, pauseConfirmation: true});
  assert.deepEqual(result, {started: true, id: waiting.id});
  const [paused] = await queue.list(7);
  assert.equal(paused.status, 'uncertain');
  assert.equal(paused.deferred, true);
  assert.equal(paused.manualReceiptPending, true);
  assert.equal(paused.tabId, current.tabId);
  assert.equal(paused.preview, current.preview);
  assert.equal(events.filter(([event]) => event === 'RecordReceipt').length, 0);
  while (!events.some(([event, url]) => event === 'open' && url === next)) await tick();

  showReceipt(true);
  await check;
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['submitted', 'filled']);
  assert.deepEqual(events.filter(([event]) => event === 'RecordReceipt'), [['RecordReceipt', link, undefined]]);
});

test('Single reports the recorded role for a submitted duplicate before opening or preparing the form', async () => {
  let rows = [];
  const priorSubmission = {employer: 'Fixture Company', role: 'Fixture Engineer'};
  const queue = createJobQueue({load: async () => rows, save: async next => { rows = next; },
    history: async (job, action) => {
      assert.equal(action, 'Lookup');
      return {result: 'found', record: {...priorSubmission, status: 'submitted'}};
    },
    open: () => assert.fail('A submitted duplicate must not open another application'),
    prepare: () => assert.fail('A submitted duplicate must not be prepared'),
  });
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', false, true, 'single');
  await queue.idle();
  const [job] = await queue.list(7);
  assert.equal(job.status, 'skipped');
  assert.deepEqual(job.priorSubmission, priorSubmission);
});

test('adding a previously queued Auto URL in Single starts the same job without authorizing submission', async () => {
  const {queue, events} = workflowFixture();
  const target = {url: link, canonical: link};
  await queue.enqueue(7, [target], 'Applicant', false, false, 'auto');
  const [waiting] = await queue.list(7);
  const result = await queue.enqueue(7, [target], 'Applicant', true, true, 'single');
  assert.deepEqual(result, {duplicates: 1, started: true});
  await queue.idle();
  const [prepared, ...duplicates] = await queue.list(7);
  assert.equal(prepared.id, waiting.id);
  assert.equal(prepared.mode, 'single');
  assert.equal(prepared.status, 'filled');
  assert.equal(prepared.useCodex, true);
  assert.equal(duplicates.length, 0);
  assert.deepEqual(events.map(([action]) => action), ['Lookup', 'open']);
});

test('Single can open a parked Auto queue item after a mode switch', async () => {
  const {queue, events} = workflowFixture([{id: 'pending', windowId: 7, applicant: 'Applicant',
    url: link, canonical: link, mode: 'auto', run: 'paused', status: 'waiting'}]);
  assert.deepEqual(await queue.openNext(7, 'Applicant', 'single'), {started: true});
  await queue.idle();
  const [job] = await queue.list(7);
  assert.equal(job.status, 'filled');
  assert.equal(job.mode, 'single');
  assert.equal(job.run, null);
  assert.deepEqual(events.map(([action]) => action), ['Lookup', 'open']);
});

test('after a restart a verified receipt advances and is recorded only once', async () => {
  const submitted = {id: 'manual', mode: 'single', status: 'filled', windowId: 7, tabId: 42,
    applicant: 'Applicant', canonical: link, preview: {binding: {frame_id: 0, document_id: 'document'},
      observation: {posting: {url: link + '?source=original'}}}};
  const waiting = {...submitted, id: 'next', status: 'waiting', tabId: 43, canonical: link.replace('123', '456')};
  let jobs = [submitted, waiting];
  const recorded = [];
  const waitingForReceipt = [];
  let sawReceipt = false;
  const options = {load: async () => jobs, save: async next => { jobs = next; },
    verify: async (job, waitMs) => { waitingForReceipt.push([job.id, waitMs]); return sawReceipt; },
    history: async (job, action) => {
      if (action !== 'RecordReceipt') return {result: 'clear'};
      recorded.push(job.id);
      return {record: {status: 'submitted'}};
    },
    prepare: async () => ({fields: []}), fill: async () => ({remaining: [], outcomes: [], submitReady: true})};
  const queue = createJobQueue(options);
  const sender = {tab: {id: 42, windowId: 7}, frameId: 0, documentId: 'document'};
  assert.equal(await queue.manualStarted(submitted.id, sender, ['thank you for applying']), true);
  assert.equal(jobs[0].receiptUrl, link + '?source=original');
  assert.deepEqual(jobs[0].receiptBaseline, ['thank you for applying']);
  await queue.checkReceipts(42, 7, true);
  assert.equal(jobs[0].status, 'manual-submitting');
  assert.equal(applicationBlocker(jobs)?.id, submitted.id);
  assert.deepEqual(recorded, []);

  sawReceipt = true;
  jobs = jobs.map(({preview, ...job}) => job);
  const reloaded = createJobQueue(options);
  await reloaded.checkReceipts(42, 7);
  await reloaded.checkReceipts(42, 7);
  await reloaded.idle();
  assert.deepEqual(waitingForReceipt, [[submitted.id, 15000], [submitted.id, 0]]);
  assert.deepEqual(recorded, [submitted.id]);
  assert.equal(jobs[0].status, 'submitted');
  assert.equal(applicationBlocker(jobs)?.id, waiting.id);
  assert.equal(jobs.find(job => job.id === waiting.id).status, 'filled');
});

test('a receipt starts the first waiting tab in its window and leaves other windows alone', async () => {
  const prior = {windowId: 7, applicant: 'Applicant', mode: 'single', status: 'filled', tabId: 70, preview: {}};
  const first = {...prior, id: 'prior', url: link, canonical: link};
  const other = {...first, id: 'other-window', windowId: 8, tabId: 80};
  const waiting = ['124', '125'].map(job => {
    const canonical = link.replace('123', job);
    return {id: job, windowId: 7, applicant: 'Applicant', mode: 'single', status: 'waiting',
      url: canonical, canonical, tabId: Number(job)};
  });
  const {queue, events, confirmManual} = workflowFixture([first, other, ...waiting]);
  assert.equal((await queue.openNext(7, 'Applicant', 'single')).blockedId, first.id);
  confirmManual();
  await queue.checkReceipts(undefined, 7);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(({id, status, tabId}) => [id, status, tabId]),
    [['prior', 'submitted', 70], ['124', 'filled', 124], ['125', 'waiting', 125]]);
  assert.equal((await queue.list(8))[0].status, 'filled');
  assert.deepEqual(events.map(([event, url]) => [event, url]), [['RecordReceipt', link], ['Lookup', waiting[0].canonical]]);
});

test('receipt continuation leaves incompatible links behind and prepares the first usable job for the same applicant', async () => {
  const waiting = (id, suffix, overrides = {}) => {
    const url = link.replace('123', suffix);
    return {id, applicant: 'Applicant', windowId: 7, mode: 'single', status: 'waiting', url, canonical: url, ...overrides};
  };
  const settings = {provider: 'codex', enabled: true};
  const current = {...waiting('current', '123'), status: 'filled', tabId: 70, preview: {}, draftSettings: settings};
  const invalid = waiting('invalid', '124', {url: 'https://example.org/role'});
  const duplicate = waiting('duplicate', '125');
  const claimed = waiting('claimed', '126');
  const unknown = waiting('unresolved', '127');
  const closed = waiting('closed', '128');
  const noForm = waiting('no-form', '129');
  const usable = waiting('usable', '130');
  const last = waiting('last', '131');
  const anotherApplicant = waiting('another-applicant', '132', {applicant: 'Someone Else'});
  const anotherWindow = waiting('another-window', '133', {windowId: 8});
  const operations = [];
  const {queue, events} = workflowFixture([current, anotherApplicant, invalid, duplicate, claimed, unknown, closed, noForm, usable, last, anotherWindow], {
    verify: async job => job.id === current.id,
    history: async (job, action) => {
      operations.push([job.id, action]);
      if (action === 'RecordReceipt' || job.id === duplicate.id) return {record: {status: 'submitted'}};
      if (job.id === unknown.id) return {record: {status: 'submitting'}};
      return {result: 'clear'};
    },
    claim: async job => job.id !== claimed.id,
    prepare: async job => {
      assert.deepEqual(job.draftSettings, settings);
      if (job.id === closed.id) throw Object.assign(new Error('Job is closed.'), {code: 'ineligible:unavailable'});
      if (job.id === noForm.id) throw Object.assign(new Error('The application form did not load.'), {code: 'form_not_ready'});
      return {fields: []};
    },
  });
  await queue.checkReceipts(70, 7);
  await queue.idle();
  const jobs = new Map((await queue.list(7)).map(job => [job.id, job]));
  assert.equal(jobs.get(current.id).status, 'submitted');
  for (const job of [invalid, duplicate, claimed, closed]) assert.equal(jobs.get(job.id).status, 'skipped');
  for (const job of [unknown, noForm]) {
    assert.equal(jobs.get(job.id).status, 'attention');
    assert.equal(jobs.get(job.id).deferred, true);
  }
  assert.equal(jobs.get(usable.id).status, 'filled');
  assert.equal(jobs.get(last.id).status, 'waiting');
  assert.equal(jobs.get(anotherApplicant.id).status, 'waiting');
  assert.equal((await queue.list(8))[0].status, 'waiting');
  assert.deepEqual(operations[0], [current.id, 'RecordReceipt']);
  assert.ok(operations.every(([id]) => ![invalid.id, anotherApplicant.id, anotherWindow.id].includes(id)));
  assert.deepEqual(events, [closed, noForm, usable].map(job => ['open', job.canonical]));
});

test('a browser confirmation without a recorded receipt leaves the next Single job waiting', async () => {
  const current = {id: 'current', applicant: 'Applicant', windowId: 7, mode: 'single', status: 'filled',
    tabId: 70, canonical: link, url: link, preview: {}};
  const link2 = link.replace('123', '124');
  const next = {...current, id: 'next', status: 'waiting', url: link2, canonical: link2, tabId: null};
  const {queue, events} = workflowFixture([current, next], {
    verify: async () => true, history: async () => ({record: {status: 'needs_verification'}}),
  });
  await queue.checkReceipts(70, 7);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['uncertain', 'waiting']);
  assert.deepEqual(events, []);
});

test('an individual job prepares while earlier Single jobs await review or verification', async () => {
  const [previous, uncertain, next, selected] = ['123', '124', '125', '126'].map((id, index) => {
    const canonical = link.replace('123', id);
    return {id, windowId: 7, applicant: 'Applicant', mode: 'single', status: 'waiting',
      url: canonical, canonical, tabId: index + 1};
  });
  previous.status = 'filled';
  uncertain.status = 'uncertain';
  const {queue, events} = workflowFixture([previous, uncertain, next, selected]);
  assert.equal((await queue.openNext(7, 'Applicant', 'single')).blockedId, previous.id);
  assert.deepEqual(await queue.openNext(7, 'Applicant', 'single', selected.id), {started: true});
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(({status}) => status), ['filled', 'uncertain', 'waiting', 'filled']);
  assert.deepEqual(events, [['Lookup', selected.canonical, undefined]]);
});

test('Go next sets the current application aside and opens the first waiting link for this applicant', async () => {
  const [current, other, next, later] = ['123', '124', '125', '126'].map(id => {
    const canonical = link.replace('123', id);
    return {id, windowId: 7, applicant: 'Applicant', mode: 'single', status: 'waiting', url: canonical, canonical};
  });
  Object.assign(current, {status: 'attention', tabId: 1, result: {remaining: ['Unanswered question']}});
  other.applicant = 'Other Applicant';
  next.useCodex = false;
  next.draftSettings = {provider: 'ollama', model: 'gemma4:26b', enabled: false};
  const currentDraftSettings = {provider: 'codex', enabled: true};
  const {queue, events} = workflowFixture([current, other, next, later]);
  assert.deepEqual(await queue.openNext(7, 'Applicant', 'single', undefined, {previousId: current.id}, currentDraftSettings),
    {started: true, id: next.id});
  await queue.idle();
  const [parked, untouched, prepared, waiting] = await queue.list(7);
  assert.equal(parked.status, 'attention');
  assert.equal(parked.deferred, true);
  assert.deepEqual(parked.result, current.result);
  assert.equal(untouched.status, 'waiting');
  assert.equal(prepared.status, 'filled');
  assert.equal(prepared.useCodex, true);
  assert.deepEqual(prepared.draftSettings, currentDraftSettings);
  assert.equal(waiting.status, 'waiting');
  assert.deepEqual(events, [['Lookup', next.canonical, undefined], ['open', next.canonical]]);
});

test('Run follows the application that is drafting when Go next skips a job taken by another window', async t => {
  const first = {id: 'nice', applicant: 'Person A', windowId: 7, mode: 'single', status: 'waiting', url: link, canonical: link};
  const otherWindow = {...first, id: 'other-window', windowId: 8, status: 'filled', tabId: 88};
  const successorUrl = link.replace('123', '456');
  const next = {...first, id: 'profound', mode: 'auto', run: 'paused', url: successorUrl, canonical: successorUrl};
  let rows = [first, otherWindow, next];
  let progress;
  const drafting = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const draftSettings = {provider: 'claude', enabled: true};
  const fieldCounts = {required: {total: 4, completed: 1}, optional: {total: 2, completed: 0}};
  let preparing;
  const queue = createJobQueue({load: async () => rows, save: async jobs => { rows = jobs; },
    history: async () => ({result: 'clear'}), open: async () => 10,
    prepare: async (job, report) => {
      preparing = job;
      report('drafting-claude', fieldCounts);
      drafting.resolve();
      await release.promise;
      return {fields: []};
    },
    fill: async () => ({remaining: [], outcomes: [], submitReady: true}),
    onPreparationProgress: value => { progress = value; },
  });
  assert.deepEqual(await queue.openNext(7, 'Person A', 'single', undefined, {}, draftSettings), {started: true, id: first.id});
  await drafting.promise;
  const inWindow = await queue.list(7);
  assert.equal(inWindow.find(job => job.id === first.id).message, 'Another window took this application.');
  const {current} = selectRunApplication(inWindow, first.id);
  assert.equal(current.id, next.id);
  assert.equal(current.tabId, 10);
  assert.equal(preparing.mode, 'single');
  assert.equal(preparing.useCodex, true);
  assert.deepEqual(preparing.draftSettings, draftSettings);
  assert.deepEqual(runPreparation(current, progress), {startedAt: current.startedAt, stage: 'drafting-claude', fieldCounts});
  release.resolve();
  await queue.idle();
  assert.equal(selectRunApplication(await queue.list(7), first.id).current.id, next.id);
});

test('Run keeps a skipped outcome when idle and ignores progress from a prior attempt', () => {
  const skipped = {id: 'skipped', status: 'skipped', startedAt: 10, updatedAt: 20};
  const deferred = {id: 'deferred', status: 'reading', startedAt: 30, updatedAt: 31, deferred: true};
  assert.equal(selectRunApplication([skipped, deferred], skipped.id).current, skipped);
  const retry = {id: 'retry', startedAt: 40, status: 'reading'};
  const progress = {retry: {startedAt: 25, stage: 'drafting'}};
  assert.equal(selectRunApplication([skipped, deferred, retry], skipped.id).current, retry);
  assert.deepEqual(runPreparation(retry, progress), {stage: 'starting'});
  assert.deepEqual(runPreparation({...retry, run: 'paused'}, progress), {});
  const attention = {...retry, updatedAt: 42, status: 'attention'};
  assert.equal(selectRunApplication([skipped, attention], skipped.id).current, attention);
});

test('individual preparation waits behind an active fill', async () => {
  const canonical = link.replace('123', '124');
  const {queue} = workflowFixture([{id: 'active', windowId: 7, applicant: 'Applicant', mode: 'single',
    status: 'ready', url: link, canonical: link, tabId: 1, preview: {fields: [{id: 'name', required: true}]}},
  {id: 'waiting', windowId: 7, applicant: 'Applicant',
    mode: 'single', status: 'waiting', url: canonical, canonical}]);
  assert.equal((await queue.openNext(7, 'Applicant', 'single', 'waiting')).blockedId, 'active');
  await queue.idle();
  const [first, second] = await queue.list(7);
  assert.equal(first.status, 'filled');
  assert.deepEqual(await queue.openNext(7, 'Applicant', 'single', second.id), {started: true});
  await queue.idle();
});

test('Speed-apply switches to the active tab before an earlier preview finishes', async () => {
  const next = link.replace('123', '124');
  const prepared = [];
  const fills = [];
  let finishEarlier;
  let rows = [];
  const queue = createJobQueue({load: async () => rows, save: async jobs => { rows = jobs; },
    open: async () => assert.fail('Both postings already have a tab'), history: async () => ({result: 'clear'}),
    prepare: async job => {
      prepared.push(job.canonical);
      if (job.canonical === link) await new Promise(resolve => { finishEarlier = resolve; });
      return {fields: []};
    },
    fill: async (_, job) => {
      fills.push(job.canonical);
      return {remaining: [], outcomes: [], submitReady: true};
    }});
  const first = await queue.speedApply(7, {url: link, canonical: link, tabId: 1}, 'Applicant', false);
  while (!finishEarlier) await tick();
  const second = await queue.speedApply(7, {url: next, canonical: next, tabId: 2}, 'Applicant', false, first.id);
  while (!fills.length) await tick();
  assert.equal(rows.find(row => row.id === first.id).reviewRequested, true);
  assert.equal(rows.find(row => row.id === second.id).tabId, 2);
  assert.deepEqual(prepared, [link, next]);
  finishEarlier();
  await queue.idle();
  assert.deepEqual(rows.map(({status}) => status), ['attention', 'filled']);
  assert.deepEqual(fills, [next]);
});

test('a new Speed-apply attempt starts with fresh model counters', async () => {
  const job = {id: 'retry', url: link, canonical: link, tabId: 1, applicant: 'Applicant',
    mode: 'single', windowId: 7, status: 'attention', startedAt: 1, modelCalls: 2, modelUsage: [{output: 80}]};
  let jobs = [job];
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
    history: async () => ({result: 'clear'}),
    prepare: async () => ({fields: [], modelCalls: 1, modelUsage: {output: 12}}),
    fill: async () => ({remaining: [], outcomes: [], submitReady: true})});
  await queue.speedApply(7, {url: link, canonical: link, tabId: 1}, 'Applicant', true);
  await queue.idle();
  assert.equal(jobs[0].id, job.id);
  assert.notEqual(jobs[0].startedAt, job.startedAt);
  assert.equal(jobs[0].modelCalls, 1);
  assert.deepEqual(jobs[0].modelUsage, [{output: 12}]);
});

test('Speed-apply parks the previous prepared job and preserves uncertain submissions', async () => {
  const active = {id: 'previous', url: link, canonical: link, tabId: 1,
    applicant: 'Applicant', mode: 'single', windowId: 7, status: 'filled', result: {completed: ['name']}};
  const uncertain = {...active, id: 'uncertain', tabId: 2, status: 'uncertain', canonical: link.replace('123', '124'), attempt: 'saved'};
  const {queue, events} = workflowFixture([active, uncertain]);
  const target = link.replace('123', '125');
  const selected = await queue.speedApply(7, {url: target, canonical: target, tabId: 3}, 'Applicant', false, active.id);
  await queue.idle();
  const [parked, receipt, prepared] = await queue.list(7);
  assert.equal(parked.status, 'attention');
  assert.deepEqual(parked.result, active.result);
  assert.deepEqual(receipt, uncertain);
  assert.equal(prepared.id, selected.id);
  assert.equal(prepared.status, 'filled');
  assert.deepEqual(events, [['Lookup', target, undefined]]);
});

test('submission permission scoped to another window and applicant leaves a prepared form in Ready', async () => {
  const permission = permit();
  const {queue, events} = workflowFixture([], {
    canAutoSubmit: async job => job.windowId === 7 && job.applicant === 'Applicant' && job.runId === permission.id,
  });
  const urls = [link, link.replace('123', '124')];
  await queue.enqueue(8, [{url: urls[0], canonical: urls[0]}], 'Applicant', false, true, 'single', undefined, false, undefined, permission);
  await queue.enqueue(7, [{url: urls[1], canonical: urls[1]}], 'Other', false, true, 'single', undefined, false, undefined, permission);
  await queue.idle();
  assert.equal((await queue.list(8))[0].status, 'filled');
  assert.equal((await queue.list(7))[0].status, 'filled');
  assert.ok(!events.some(([action]) => action === 'click'));
});

test('a closed Single job tab is surfaced and stays parked until the user defers it', async () => {
  const {queue} = workflowFixture();
  const next = link.replace('123', '124');
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', false, true, 'single');
  await queue.idle();
  const [first] = await queue.list(7);
  const waiting = await queue.enqueue(7, [{url: next, canonical: next}], 'Applicant', false, true, 'single');
  assert.deepEqual(waiting, {duplicates: 0, started: false, blockedBy: 'Applicant', blockedId: first.id});
  await queue.tabClosed(first.tabId);
  assert.equal((await queue.list(7))[0].status, 'uncertain');
  assert.equal((await queue.openNext(7, 'Applicant', 'single')).started, false);
  await queue.defer(7, first.id);
  assert.equal((await queue.openNext(7, 'Applicant', 'single')).started, true);
  await queue.idle();
  assert.deepEqual((await queue.list(7)).map(job => job.status), ['uncertain', 'filled']);
});

test('an interrupted automatic submission is never available for another click', async () => {
  const {queue, events} = workflowFixture([{id: 'interrupted', windowId: 7, applicant: 'Applicant',
    canonical: link, mode: 'auto', run: 'running', status: 'submitting', attempt: 'fixture-attempt', preview: {}}]);
  const [job] = await queue.list(7);
  assert.equal(job.status, 'uncertain');
  await assert.rejects(queue.retry(7, job.id, true, 1));
  await queue.checkReceipts();
  await queue.idle();
  assert.deepEqual(events.map(([action]) => action), ['Lookup']);
});

test('interrupted recovery only mutates a matching reservation and restores definitive outcomes', async () => {
  const scenarios = [
    {attempt: null, status: 'submitting', evidence: 'click_not_started', expected: 'uncertain'},
    {attempt: 'old', status: 'submitting', evidence: 'click_not_started', expected: 'uncertain'},
    {attempt: 'old', status: 'needs_verification', expected: 'uncertain'},
    {attempt: null, status: null, expected: 'attention'},
    {attempt: 'current', status: 'unused', expected: 'attention'},
    {attempt: 'current', status: 'not_submitted', expected: 'attention'},
    {attempt: 'current', status: 'submitting', evidence: 'click_not_started', expected: 'attention', action: 'ReleaseUnused'},
    {attempt: 'current', status: 'needs_verification', expected: 'submitted', action: 'Reconcile'},
  ];
  for (const {attempt, status, evidence, expected, action} of scenarios) {
    const events = [];
    let rows = [{id: 'recover', windowId: 7, mode: 'auto', run: 'running', status: 'submitting', attempt, preview: {}}];
    const queue = createJobQueue({load: async () => rows, save: async next => { rows = next; },
      history: async (job, requested, detail) => {
        events.push(requested);
        if (requested === 'Lookup') return status
          ? {result: 'found', record: {attemptId: 'current', status, evidence}} : {result: 'clear'};
        assert.equal(detail.attempt, 'current');
        return {result: 'recorded'};
      },
      verify: async () => { events.push('verify'); return true; },
      submit: async () => assert.fail('Recovery must not dispatch'),
    });
    await queue.checkReceipts();
    await queue.idle();
    assert.equal((await queue.list(7))[0].status, expected);
    assert.deepEqual(events, ['Lookup', ...(action === 'Reconcile' ? ['verify'] : []), ...(action ? [action] : [])]);
  }
});

test('a job another browser is working on goes to Attention without opening a second form', async () => {
  let jobs = [{id: 'shared', applicant: 'Person A', canonical: link, url: link, windowId: 7, mode: 'single',
    status: 'queued', startedAt: 10}];
  const opened = [];
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
    history: async () => ({result: 'clear'}),
    elsewhere: async job => job.canonical === link && job.applicant === 'Person A',
    open: async job => { opened.push(job.id); return 1; },
    prepare: async () => ({fields: []}),
    fill: async () => ({remaining: [], outcomes: [], submitReady: true})});
  await queue.list(7);
  await queue.idle();
  assert.deepEqual(opened, []);
  assert.equal(jobs[0].status, 'attention');
  assert.equal(jobs[0].message, 'This application is already in progress in another browser.');
});

test('shared queue jobs are claimed before opening and copies taken elsewhere leave the queue', async () => {
  const second = 'https://job-boards.greenhouse.io/example/jobs/456';
  const third = 'https://job-boards.greenhouse.io/example/jobs/789';
  let jobs = [];
  const opened = [];
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
    history: async () => ({result: 'clear'}),
    claim: async job => job.canonical !== link,
    open: async job => { opened.push(job.canonical); return 1; },
    prepare: async () => ({fields: []}),
    fill: async () => ({remaining: [], outcomes: [], submitReady: true})});
  await queue.importShared(7, [{url: link, canonical: link, title: 'Taken'}, {url: second, canonical: second}], 'Person A');
  assert.deepEqual(jobs.map(job => [job.canonical, job.source, job.status, job.mode]),
    [[link, 'shared', 'waiting', 'single'], [second, 'shared', 'waiting', 'single']]);
  await queue.importShared(7, [{url: link, canonical: link}], 'Person A');
  assert.equal(jobs.length, 2);
  await queue.openNext(7, 'Person A', 'single', jobs[0].id);
  await queue.idle();
  assert.deepEqual(opened, [second]);
  assert.equal(jobs[0].status, 'skipped');
  assert.equal(jobs[0].message, 'Another browser took this application.');
  await queue.importShared(7, [{url: third, canonical: third}], 'Person A');
  assert.equal(await queue.dropTaken(7, 'Person A', [third]), 1);
  assert.deepEqual(jobs.map(job => job.canonical), [link, second]);
});

test('windows of one profile share waiting jobs and claim each one once', async () => {
  const second = 'https://job-boards.greenhouse.io/example/jobs/456';
  let jobs = [];
  const opened = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
    history: async () => ({result: 'clear'}),
    open: async job => { opened.push([job.windowId, job.canonical]); await held; return 1; },
    prepare: async () => ({fields: []}),
    fill: async () => ({remaining: [], outcomes: [], submitReady: true})});
  await queue.enqueue(1, [{url: link, canonical: link}, {url: second, canonical: second}], 'Person A', false, false, 'single');
  await queue.importShared(2, [{url: link, canonical: link}, {url: second, canonical: second}], 'Person A');
  assert.deepEqual(jobs.map(job => [job.windowId, job.canonical]),
    [[1, link], [1, second], [2, link], [2, second]]);

  await queue.openNext(1, 'Person A', 'single', jobs[0].id);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(opened, [[1, link]]);
  assert.deepEqual(jobs.map(job => [job.windowId, job.canonical]), [[1, link], [1, second], [2, second]]);
  // A posting another window has started is not imported again.
  await queue.importShared(2, [{url: link, canonical: link}], 'Person A');
  assert.equal(jobs.filter(job => job.windowId === 2).length, 1);
  release();
  await queue.idle();
});

test('parallel Auto windows claim a common posting once and keep working independently through a hold', {timeout: 5000}, async () => {
  const second = link.replace('123', '124');
  const third = link.replace('123', '125');
  const posting = url => ({url, canonical: url});
  const simultaneous = Promise.withResolvers();
  const opened = [];
  let lookups = 0;
  const {queue, events} = workflowFixture([], {
    history: async (job, action) => {
      if (action === 'Lookup' && job.canonical === link) {
        if (++lookups === 2) simultaneous.resolve();
        await simultaneous.promise;
      }
      return action === 'Reserve' ? {result: 'reserved', attemptId: 'fixture-attempt'} : {result: 'clear'};
    },
    open: async job => opened.push([job.windowId, job.canonical]),
    fill: async (_preview, job) => job.canonical === link
      ? {remaining: ['Required question'], outcomes: [], submitReady: false}
      : {remaining: [], outcomes: [], submitReady: true},
  });
  await queue.enqueue(7, [posting(link), posting(second)], 'Applicant', false, false, 'auto');
  await queue.enqueue(8, [posting(link), posting(third)], 'Applicant', false, false, 'auto');
  const left = await queue.list(7);
  const right = await queue.list(8);
  await Promise.all([startAuto(queue, 7, 'Applicant', left[0].id),
    startAuto(queue, 8, 'Applicant', right[0].id)]);
  await queue.idle();
  const [[owner], [worker, submitted]] = opened;
  assert.notEqual(owner, worker);
  assert.equal(submitted, worker === 7 ? second : third);
  assert.deepEqual(opened, [[owner, link], [worker, submitted]]);
  assert.deepEqual((await queue.list(owner)).map(job => job.status), ['attention', 'waiting']);
  assert.deepEqual((await queue.list(worker)).map(job => job.status), ['skipped', 'submitted']);
  await queue.setSubmissionPermission(owner, 'Applicant', null);
  await queue.checkReceipts(undefined, owner);
  assert.deepEqual(events.filter(([action]) => action === 'click').map(([, url]) => url), [submitted]);
});

test('a remote clear before dispatch prevents the click even before the panel syncs', async () => {
  let checks = 0;
  const {queue, events} = workflowFixture([], {
    dispatchPending: async () => { checks++; return false; },
    submit: async (job, validate, canDispatch) => {
      if (validate) return {ready: true};
      const clicked = await canDispatch();
      if (clicked) events.push(['click', job.canonical]);
      return {clicked};
    },
  });
  await queue.enqueue(7, [{url: link, canonical: link}], 'Applicant', false, true, 'single',
    undefined, false, undefined, permit());
  await queue.idle();
  assert.equal(checks, 1);
  assert.equal(events.some(([event]) => event === 'click'), false);
});

test('clear from an empty profile removes review, verification and completed rows in other profiles', async () => {
  let revision = 1;
  let rows = ['attention', 'uncertain', 'submitted'].map(status =>
    ({id: status, windowId: 7, status, applicant: 'Person A', deferred: true}));
  function profile(remote) {
    const session = {};
    return createJobQueue(createQueueStorage({
      session: {get: async key => ({[key]: session[key]}), set: async changes => Object.assign(session, changes)},
      restore: job => ({job}),
      request: async (operation, payload) => {
        if (operation === 'queue-load') return {queueProtocol: 1, jobs: remote ? rows : [], revision};
        assert.equal(operation, 'queue-clear-applicant');
        assert.equal(payload.applicant, 'Person A');
        rows = rows.filter(job => job.applicant !== payload.applicant);
        return {removed: 3, revision: ++revision};
      },
    }));
  }
  const local = profile(false), remote = profile(true);
  assert.equal((await remote.list(7)).length, 3);
  assert.throws(() => local.clearApplicant(''), /Select an applicant/);
  assert.equal((await local.clearApplicant('Person A')).removed, 3);
  await remote.refreshQueue(revision);
  assert.deepEqual(await remote.list(7), []);
});

test('Retry stops a job that is preparing answers and starts it over without the abandoned result', async () => {
  let jobs = [];
  const cancelled = [];
  const prepared = [];
  let releaseFirst;
  const firstDraft = new Promise(resolve => { releaseFirst = resolve; });
  const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
    history: async () => ({result: 'clear'}),
    cancel: async id => { cancelled.push(id); },
    open: async () => 1,
    prepare: async job => {
      prepared.push(job.id);
      if (prepared.length === 1) await firstDraft;
      return {binding: {revision: job.id}, fields: [], answers: [], observation: {signatures: {}}};
    },
    fill: async () => ({remaining: [], outcomes: [], submitReady: true})});
  await queue.enqueue(7, [{url: link, canonical: link}], 'Person A', false, true, 'single');
  for (let wait = 0; prepared.length < 1 && wait < 50; ++wait) await new Promise(resolve => setTimeout(resolve, 5));
  const original = jobs[0].id;
  assert.equal(jobs[0].status, 'reading');
  await queue.retry(7, original, false, 1, undefined);
  assert.deepEqual(cancelled, [original]);
  assert.equal(jobs.length, 1);
  assert.notEqual(jobs[0].id, original);
  for (let wait = 0; prepared.length < 2 && wait < 50; ++wait) await new Promise(resolve => setTimeout(resolve, 5));
  releaseFirst();
  await queue.idle();
  assert.equal(prepared.length, 2);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].preview.binding.revision, jobs[0].id, 'the restarted draft, not the abandoned one, is kept');
  // A submission in progress is never restarted.
  let submitting = [{id: 'sub', windowId: 7, applicant: 'Person A', canonical: link, mode: 'single', status: 'submitting'}];
  const guarded = createJobQueue({load: async () => submitting, save: async next => { submitting = next; }});
  await assert.rejects(guarded.retry(7, 'sub', false, 1, undefined), /Review the existing outcome/);
  assert.equal(submitting[0].id, 'sub');
});

test('both modes allow individual preparation past review jobs and wait behind active work', async () => {
  const waiting = {id: 'auto', windowId: 7, applicant: 'Applicant', canonical: link, url: link, status: 'waiting'};
  const left = ['attention', 'uncertain', 'filled'].map(status =>
    ({id: status, windowId: 7, applicant: 'Someone Else', mode: 'single', status, tabId: 9}));
  const fixture = workflowFixture([...left, waiting]);
  await startAuto(fixture.queue, 7, 'Applicant', 'auto');
  await fixture.queue.idle();
  const after = await fixture.queue.list(7);
  assert.equal(after.find(job => job.id === 'auto').status, 'submitted');
  assert.deepEqual(left.map(row => after.find(job => job.id === row.id).status), ['attention', 'uncertain', 'filled']);

  // One still being prepared, or watching the applicant's own submit, does hold it up.
  for (const status of ['queued', 'manual-submitting']) {
    let jobs = [{id: 'busy', windowId: 7, applicant: 'Someone Else', mode: 'single', status, tabId: 9}, waiting];
    let release;
    const queue = createJobQueue({load: async () => jobs, save: async next => { jobs = next; },
      history: async () => ({result: 'clear'}), prepare: () => new Promise(resolve => { release = resolve; })});
    await queue.list(7);
    assert.equal((await startAuto(queue, 7, 'Applicant', 'auto')).blockedId, 'busy');
    release?.({fields: []});
  }
});
