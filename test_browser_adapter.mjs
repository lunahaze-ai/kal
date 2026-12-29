import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {applyPageAnswer, correctAnswer, fillJob, goToAnswer, history, openDashboard, openJob, prepareJob, readConfirmation, send, showPageEditActions, submitJob, verifyJob} from './extension/browser.mjs';

const url = 'https://job-boards.greenhouse.io/example/jobs/123';
const job = {tabId: 42, windowId: 7, canonical: url};
const preview = {
  binding: {tab_id: 42, document_id: 'reviewed-document', frame_id: 0},
  observation: {posting: {url}, formKey: 'application', signatures: {f1: 'controlled-field'}},
  fields: [{id: 'f1', type: 'text'}],
  answers: [{id: 'f1', value: 'Synthetic Applicant', status: 'confirmed'}],
};

test('a manual receipt can be checked on a redirect without a saved form', async t => {
  const canonical = 'https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application';
  const receiptUrl = canonical + '?jr_id=fixture';
  const pending = {...job, canonical, mode: 'single', status: 'manual-submitting', receiptUrl};
  const saved = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
  t.after(() => Object.assign(globalThis, saved));
  const notice = {innerText: 'Your application was received. We will review it soon.', getClientRects: () => [{}], closest: () => null};
  globalThis.getComputedStyle = () => ({visibility: 'visible'});
  globalThis.document = {querySelectorAll: selector => selector.startsWith('h1, h2, h3,') ? [notice] : []};
  let tab = {windowId: 7, url: canonical + '/confirmation'};
  const checks = [];
  globalThis.chrome = {tabs: {get: async () => tab}, scripting: {executeScript: async ({target, args, func}) => {
    checks.push({target, args});
    globalThis.location = {href: tab.url};
    return [{frameId: 0, result: func(...args)}];
  }}};
  assert.equal(await verifyJob(pending), true);
  assert.equal(await verifyJob({...pending, receiptUrl: null, status: 'filled'}), false);
  tab = {...tab, windowId: 8};
  assert.equal(await verifyJob(pending), false);
  tab = {windowId: 7, url: canonical.replace('/example/', '/another/')};
  assert.equal(await verifyJob(pending), false);
  assert.deepEqual(checks, Array.from({length: 2}, () => ({target: {tabId: 42}, args: [canonical, receiptUrl, 0]})));
});

test('an Auto attempt can verify its receipt using saved dispatch evidence after losing the live preview', async () => {
  const receiptUrl = 'https://boards.greenhouse.io/example/jobs/123?source=fixture';
  const pending = {...job, url, mode: 'auto', status: 'uncertain', attempt: 'fixture-attempt',
    receiptUrl, receiptBaseline: ['thank you for applying.']};
  const checks = [];
  globalThis.chrome = {tabs: {get: async () => ({windowId: 7, url: receiptUrl})}, scripting: {executeScript: async args => {
    checks.push(args);
    return [{frameId: 0, result: true}];
  }}};
  assert.equal(await verifyJob(pending), true);
  assert.equal(await verifyJob({...pending, receiptUrl: receiptUrl.replace('/123', '/124')}), false);
  assert.equal(await verifyJob({...pending, receiptBaseline: null}), false);
  assert.deepEqual(checks, [{target: {tabId: 42}, func: readConfirmation,
    args: [url, receiptUrl, 0, ['thank you for applying.']]}]);
});

test('Auto ignores receipt wording that was already visible before dispatch', t => {
  const posting = 'https://job-boards.greenhouse.io/fixture/jobs/123';
  const saved = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
  t.after(() => Object.assign(globalThis, saved));
  const heading = {innerText: 'Thank you for applying.', getClientRects: () => [{}], closest: () => null};
  globalThis.location = {href: posting};
  globalThis.getComputedStyle = () => ({visibility: 'visible'});
  globalThis.document = {querySelectorAll: selector => selector.startsWith('h1,') ? [heading] : []};
  assert.equal(readConfirmation(posting, posting, 0, ['thank you for applying.']), false);
  heading.innerText = 'Your application was successfully submitted.';
  assert.equal(readConfirmation(posting, posting, 0, ['thank you for applying.']), true);
  document.body = {innerText:'A verification code was sent to user@example.org. To submit your application, enter the 8-character code.'};
  document.querySelectorAll = selector => selector === 'input[maxlength="1"]' ? Array(8).fill(heading) : [];
  assert.equal(readConfirmation(posting,posting), 'blocked:challenge');
});

test('Ashby accepts the be-in-touch success banner only on the bound submitted form', t => {
  const canonical = 'https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application';
  const saved = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
  t.after(() => Object.assign(globalThis, saved));
  let visible = true;
  let formOpen = false;
  const receipt = {innerText: "Success\nYour application was successfully submitted. We'll be in touch soon!",
    getClientRects: () => visible ? [{}] : [], closest: () => null};
  const submit = {innerText: 'Submit application', getClientRects: () => [{}], closest: () => null};
  globalThis.location = {href: canonical};
  globalThis.getComputedStyle = () => ({visibility: 'visible'});
  globalThis.document = {querySelectorAll: selector => {
    if (selector.startsWith('#form[')) return [receipt];
    if (selector.startsWith('button,') && formOpen) return [submit];
    return [];
  }};
  assert.equal(readConfirmation(canonical, canonical), true);
  assert.equal(readConfirmation(canonical, canonical, 0, [receipt.innerText.replace('\n', ' ').toLowerCase()]), false);
  formOpen = true;
  assert.equal(readConfirmation(canonical, canonical), null);
  formOpen = false;
  visible = false;
  assert.equal(readConfirmation(canonical, canonical), false);
  visible = true;
  globalThis.location.href = canonical.replace('/example/', '/other/');
  assert.equal(readConfirmation(canonical, canonical), null);
});

test('embedded Greenhouse receipts and code prompts stay bound to the same board and posting', t => {
  const saved = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
  t.after(() => Object.assign(globalThis, saved));
  const embed = 'https://job-boards.greenhouse.io/embed/job_app';
  const original = embed + '?for=example&token=123';
  const heading = {innerText: 'Thank you for applying.', getClientRects: () => [{}], closest: () => null};
  globalThis.getComputedStyle = () => ({visibility: 'visible'});
  globalThis.document = {querySelectorAll: selector => selector.startsWith('h1,') ? [heading] : []};
  globalThis.location = {href: embed + '/confirmation?token=123&for=example&source=fixture'};
  assert.equal(readConfirmation(url, original), true);
  globalThis.location.href += '&token=125';
  assert.equal(readConfirmation(url, original), null);
  globalThis.location.href = embed + '?token=123&for=example&source=fixture';
  heading.innerText = 'Enter your security code';
  assert.equal(readConfirmation(url, original), 'blocked:challenge');
  globalThis.location.href = embed + '?token=124&for=example';
  assert.equal(readConfirmation(url, original), null);
});

test('a custom Greenhouse confirmation uses employer receipt copy and original posting identity', t => {
  const saved = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
  t.after(() => Object.assign(globalThis, saved));
  const embed = 'https://job-boards.greenhouse.io/embed/job_app';
  const reviewed = embed + '?for=example&token=123';
  const confirmationUrl = embed + '/confirmation?token=123&for=example';
  const element = innerText => ({innerText, getClientRects: () => [{}], closest: () => null});
  const paragraph = element('We can’t wait to look over your application.');
  const back = {...element('Back to job post'), href: reviewed};
  const submit = element('Submit application');
  const challenge = element('Enter your security code');
  let formOpen = false;
  let blocked = false;
  globalThis.getComputedStyle = () => ({visibility: 'visible'});
  globalThis.document = {querySelectorAll: selector => {
    if (selector === 'a[href]') return [back];
    if (selector.startsWith('button,')) return formOpen ? [submit] : [];
    if (selector.startsWith('h1, h2, [role="dialog"]')) return blocked ? [challenge] : [];
    if (selector.startsWith('h1, h2, h3,')) return [paragraph];
    return [];
  }};
  globalThis.location = {href: confirmationUrl};
  assert.equal(readConfirmation(url, reviewed), true);
  assert.equal(readConfirmation(url, reviewed, 0, [paragraph.innerText.toLowerCase()]), false);
  formOpen = true;
  assert.equal(readConfirmation(url, reviewed), null);
  formOpen = false;
  blocked = true;
  assert.equal(readConfirmation(url, reviewed), 'blocked:challenge');
  blocked = false;

  globalThis.location.href = embed + '/confirmation';
  assert.equal(readConfirmation(url, reviewed), true);
  back.href = reviewed.replace('token=123', 'token=124');
  assert.equal(readConfirmation(url, reviewed), null);
  back.href = reviewed;
  globalThis.location.href = confirmationUrl.replace('token=123', 'token=124');
  assert.equal(readConfirmation(url, reviewed), null);
  globalThis.location.href = reviewed;
  assert.equal(readConfirmation(url, reviewed), false);
  globalThis.location.href = confirmationUrl;
  paragraph.innerText = 'View more jobs.';
  assert.equal(readConfirmation(url, reviewed), false);
});

test('bound Greenhouse and Lever redirects require fresh, visible confirmation copy', t => {
  const saved = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
  t.after(() => Object.assign(globalThis, saved));
  let visible = true;
  const notice = {innerText: 'Application submitted! Our recruiting team will review it.',
    getClientRects: () => visible ? [{}] : [], closest: () => null};
  globalThis.getComputedStyle = () => ({visibility: 'visible'});
  globalThis.document = {querySelectorAll: selector => selector.includes('#content') ? [notice] : []};
  const uuid = 'abcdef12-aaaa-bbbb-cccc-0123456789ab';
  const variants = [[url, url, url + '/confirmation'],
    ...['jobs.lever.co', 'jobs.eu.lever.co'].map(host => {
      const base = `https://${host}/fixture/${uuid}`;
      return [base + '/apply', base + '/apply', base + '/thanks'];
    })];
  for (const [canonical, reviewed, receipt] of variants) {
    globalThis.location = {href: receipt + '?source=fixture'};
    assert.equal(readConfirmation(canonical, reviewed), true);
    assert.equal(readConfirmation(canonical, reviewed, 0, ['application submitted']), false);
    visible = false;
    assert.equal(readConfirmation(canonical, reviewed), false);
    visible = true;
    globalThis.location.href = receipt.replace(/\/(?:confirmation|thanks)$/, '/unrelated');
    assert.equal(readConfirmation(canonical, reviewed), null);
    globalThis.location.href = receipt.replace(/\/(example|fixture)\//, '/different/');
    assert.equal(readConfirmation(canonical, reviewed), null);
  }
  const [lever, leverForm] = variants.at(-1);
  globalThis.location.href = 'https://jobs.eu.lever.co/fixture/thanks';
  assert.equal(readConfirmation(lever, leverForm), null);
  document.referrer = leverForm + '?source=fixture';
  assert.equal(readConfirmation(lever, leverForm), true);
  notice.innerText = 'Application could not be submitted. Please try again.';
  assert.equal(readConfirmation(lever, leverForm), false);
});

test('a receipt baseline uses the same normalized confirmation evidence as the post-submit reader', t => {
  const saved = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
  t.after(() => Object.assign(globalThis, saved));
  const canonical = 'https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application';
  const banner = {innerText: 'We’ve received your application. Wait for a reply.', getClientRects: () => [{}], closest: () => null};
  globalThis.location = {href: canonical};
  globalThis.getComputedStyle = () => ({visibility: 'visible'});
  globalThis.document = {querySelectorAll: selector => selector.startsWith('#form[') ? [banner] : []};
  const baseline = readConfirmation(canonical, canonical, 0, [], true);
  assert.deepEqual(baseline, ["we've received your application"]);
  banner.innerText = "Success\nWe've received your application. The team will be in touch.";
  assert.equal(readConfirmation(canonical, canonical, 0, baseline), false);
  banner.innerText = "Success: Your application has been submitted successfully! We'll follow up by email.";
  assert.equal(readConfirmation(canonical, canonical, 0, baseline), true);
});

test('an active Ashby form distinguishes validation, submission progress, and guidance', t => {
  const saved = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
  t.after(() => Object.assign(globalThis, saved));
  const canonical = 'https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application';
  const node = innerText => ({innerText, getClientRects: () => [{}], closest: () => null});
  const alert = node('We could not submit your application. Please check the details.');
  const submit = {...node('Send icon'), getAttribute: name => name === 'aria-label' ? 'Submit Application' : null};
  globalThis.location = {href: canonical};
  globalThis.getComputedStyle = () => ({visibility: 'visible'});
  globalThis.document = {querySelectorAll: selector => selector.startsWith('button,') ? [submit]
    : selector.startsWith('[role="alert"], [aria-live=') ? [alert] : []};
  assert.equal(readConfirmation(canonical, canonical), 'blocked:validation');
  alert.innerText = 'By clicking Submit, you agree to our terms.';
  assert.equal(readConfirmation(canonical, canonical), null);
  submit.innerText = 'Submitting…';
  assert.equal(readConfirmation(canonical, canonical), 'pending:site');
  alert.innerText = 'We could not submit your application.';
  assert.equal(readConfirmation(canonical, canonical), 'blocked:validation');
});

test('an oversized native request is rejected before opening a connection', async () => {
  let connected = false;
  globalThis.chrome = {runtime: {connectNative() { connected = true; throw new Error('Unexpected connection'); }}};
  await assert.rejects(send({operation: 'preview', fixture: 'é'.repeat(1_200_000)}), /preview.*2 MiB/i);
  assert.equal(connected, false);
});

test('native progress is routed by message ID and leaves the final reply pending', async () => {
  let notify, disconnect;
  const requests = [];
  globalThis.chrome = {runtime: {connectNative: () => ({
    onMessage: {addListener: callback => { notify = callback; }},
    onDisconnect: {addListener: callback => { disconnect = callback; }},
    postMessage: message => requests.push(message),
  })}};
  try {
    const stages = [];
    const first = send({operation: 'preview'}, stage => stages.push(stage));
    const other = send({operation: 'preview'});
    assert.equal(requests[0].report_progress, true);
    assert.equal(requests[1].report_progress, undefined);
    notify({event: 'preview-progress', message_id: requests[0].message_id, stage: 'classifying'});
    notify({event: 'preview-progress', message_id: requests[1].message_id, stage: 'drafting'});
    notify({event: 'preview-progress', message_id: requests[0].message_id, stage: 'drafting'});
    notify({message_id: requests[1].message_id, ok: true});
    notify({message_id: requests[0].message_id, ok: true});
    assert.equal((await first).ok, true);
    assert.equal((await other).ok, true);
    assert.deepEqual(stages, ['classifying', 'drafting']);
  } finally {
    disconnect();
  }
});

test('submission history retries an older companion’s explicit busy rejection', async () => {
  let notify, disconnect;
  const requests = [];
  globalThis.chrome = {runtime: {connectNative: () => ({
    onMessage: {addListener: callback => { notify = callback; }},
    onDisconnect: {addListener: callback => { disconnect = callback; }},
    postMessage: ({message_id, ...request}) => {
      requests.push(request);
      const busy = requests.length === 1;
      queueMicrotask(() => notify(busy ? {message_id, ok: false, code: 'host_busy'}
        : {message_id, ok: true, history: {record: {status: 'submitted'}}}));
    },
  })}};
  try {
    const receipt = await history({...job, applicant: 'Fixture Applicant'}, 'Reconcile',
      {attempt: 'original-attempt', outcome: 'submitted'});
    assert.equal(receipt.record.status, 'submitted');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], requests[0]);
  } finally {
    disconnect();
  }
});

test('Single publishes verified form counts before the drafting batch finishes', async () => {
  let notify, disconnect, receiveRequest, filled = false, finishCount;
  const requested = new Promise(resolve => { receiveRequest = resolve; });
  const countPublished = new Promise(resolve => { finishCount = resolve; });
  const stages = [], counts = [];
  const fields = [{id: 'f1', question: 'Project', required: true, type: 'text'},
    {id: 'f2', question: 'Comments', required: false, type: 'text'}];
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url})},
    scripting: {executeScript: async ({args}) => {
      const command = args?.[0];
      let result = {...preview.observation, fields};
      if (command?.mode === 'write') {
        assert.equal(command.answers[0].id, 'f1');
        filled = true;
        result = {changed: false, outcomes: [{id: 'f1', status: 'written'}]};
      } else if (command?.mode === 'required') {
        result = {changed: false, fieldStates: [{required: true, done: filled}, {required: false, done: false}]};
      }
      return [{documentId: 'reviewed-document', frameId: 0, result}];
    }},
    runtime: {connectNative: () => ({
      onMessage: {addListener: callback => { notify = callback; }},
      onDisconnect: {addListener: callback => { disconnect = callback; }},
      postMessage: receiveRequest,
    })},
  };
  const prepared = prepareJob({...job, id: 'fixture', mode: 'single', useCodex: true}, (stage, snapshot) => {
    if (stage) stages.push(stage);
    if (snapshot) counts.push(snapshot);
    if (snapshot?.required.filled) finishCount(snapshot);
  }, async () => true);
  try {
    const {message_id, binding} = await requested;
    const optional = {filled: 0, total: 1};
    assert.deepEqual(counts, [{required: {filled: 0, total: 1}, optional}]);
    notify({message_id, event: 'preview-progress', stage: 'drafting'});
    const answer = {id: 'f1', value: 'A synthetic project', status: 'draft', fill_approved: true};
    notify({message_id, binding, event: 'preview-answer', answer});
    const snapshot = await countPublished;
    assert.deepEqual(snapshot, {required: {filled: 1, total: 1}, optional});
    assert.equal(stages.at(-1), 'drafting');
    notify({message_id, binding, ok: true, answers: [answer, {id: 'f2', status: 'unresolved'}]});
    assert.deepEqual((await prepared).fieldCounts, snapshot);
  } finally {
    disconnect?.();
  }
});

test('Go targets the bound application field and rejects a changed document', async () => {
  const calls = [];
  let documentId = 'reviewed-document';
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url}), update: async (...args) => { calls.push(args); }},
    scripting: {executeScript: async ({target, args: [command]}) => {
      assert.deepEqual(target, {tabId: 42, documentIds: ['reviewed-document']});
      assert.equal(command.mode, 'focus-field');
      assert.deepEqual(command.answers, [{signature: 'controlled-field'}]);
      return [{documentId, frameId: 0, result: {found: true}}];
    }},
  };
  await goToAnswer({...job, preview}, 'f1');
  assert.deepEqual(calls, [[42, {active: true}]]);
  documentId = 'changed-document';
  await assert.rejects(goToAnswer({...job, preview}, 'f1'), /confirm the original form/);
  await assert.rejects(goToAnswer({...job, preview}, 'different-field'), /Refresh the application preview/);
});
test('Remember is offered on required and optional fields before any page edits', async () => {
  const fields = [{id: 'f1', question: 'Discipline', type: 'text', required: true},
    {id: 'f2', question: 'Describe your deployment work', type: 'textarea', required: false},
    {id: 'f3', question: 'Are you Hispanic/Latino?', type: 'text', required: false,
      choice_key: 'hispanic_ethnicity', unsupported: true},
    {id: 'f4', question: 'Gender', type: 'select', required: true, choice_key: 'gender'}];
  const ready = {...job, id: 'fixture', preview: {...preview, fields,
    observation: {...preview.observation, signatures: {f1: 'discipline', f2: 'deployment', f3: 'ethnicity', f4: 'gender'}},
    answers: [{id: 'f1', status: 'confirmed', value: 'Computer Science'}, {id: 'f2', status: 'skipped'}]}};
  globalThis.chrome = {scripting: {executeScript: async ({args: [command]}) => {
    assert.equal(command.mode, 'page-edit-actions');
    assert.deepEqual(command.answers, [{id: 'f1', signature: 'discipline', remember: true},
      {id: 'f2', signature: 'deployment', remember: true}, {id: 'f3', signature: 'ethnicity', remember: true},
      {id: 'f4', signature: 'gender', remember: false}]);
    return [{documentId: 'reviewed-document', frameId: 0, result: {shown: 4}}];
  }}};
  assert.equal((await showPageEditActions(ready)).shown, 4);
});

test('opening the dashboard focuses an existing tab and refreshes expired sessions in place', async () => {
  const dashboard = {id: 17, windowId: 4, url: 'http://127.0.0.1:51156/?view=rules', title: 'Rules · OfferPath Bid'};
  const unrelated = {id: 19, windowId: 7, url: 'http://127.0.0.1:9000/', title: 'Another local application'};
  const tabs = [unrelated, dashboard];
  const actions = [];
  let tracked;
  let healthy = true;
  globalThis.chrome = {
    storage: {local: {get: async () => ({offerPathDashboardTab: tracked}),
      set: async data => { tracked = data.offerPathDashboardTab; }}},
    tabs: {query: async () => tabs, get: async id => tabs.find(tab => tab.id === id),
      update: async (id, options) => { actions.push(['update', id, options]); return tabs.find(tab => tab.id === id); },
      create: async options => { actions.push(['create', options]); return {id: 21}; }},
    windows: {update: async (id, options) => { actions.push(['window', id, options]); }},
    scripting: {executeScript: async () => [{result: healthy}]},
  };
  const handoff = 'http://127.0.0.1:52700/open?handoff=synthetic';
  const request = async payload => { actions.push(['request', payload]); return {ok: true, url: handoff}; };
  await openDashboard(7, {request});
  assert.deepEqual(actions, [['update', 17, {active: true}], ['window', 4, {focused: true}]]);
  actions.length = 0;

  healthy = false;
  dashboard.title = '127.0.0.1';
  await openDashboard(7, {request});
  assert.deepEqual(actions, [['request', {operation: 'dashboard-open'}], ['update', 17, {active: true, url: handoff}],
    ['window', 4, {focused: true}]]);
  actions.length = 0;

  dashboard.url = 'http://127.0.0.1:52700/?id=existing-attempt&field=existing-field';
  healthy = true;
  await openDashboard(7, {request});
  assert.deepEqual(actions, [['update', 17, {active: true}], ['window', 4, {focused: true}]]);
  actions.length = 0;

  await openDashboard(7, {request, attempt: 'current-attempt'});
  assert.deepEqual(actions, [['request', {operation: 'dashboard-open', attempt: 'current-attempt', latest: true}],
    ['update', 17, {active: true, url: handoff}], ['window', 4, {focused: true}]]);
  actions.length = 0;

  tabs.pop();
  await openDashboard(7, {request});
  assert.deepEqual(actions, [['request', {operation: 'dashboard-open'}], ['create', {url: handoff, windowId: 7}]]);
});

test('inline actions recheck the live Discipline selection before saving', async () => {
  const field = {id: 'f1', question: 'Discipline', context: '', type: 'text', unsupported: true,
    choice_key: 'education-discipline', choices: []};
  const appliedJob = {...job, applicant: 'Fixture', preview: {...preview, fields: [field],
    answers: [{id: 'f1', status: 'manual-entry', editor: 'page', value: 'Computer Science'}]}};
  const edit = {fieldId: 'f1', signature: 'controlled-field', value: 'Computer Science'};
  let live = 'Mathematics';
  let onMessage, onDisconnect;
  const saved = [];
  globalThis.chrome = {tabs: {get: async () => ({windowId: 7, url})},
    scripting: {executeScript: async ({target, args: [command]}) => {
      assert.deepEqual(target, {tabId: 42, documentIds: ['reviewed-document']});
      assert.equal(command.mode, 'manual-values');
      assert.deepEqual(command.answers, [{id: 'f1', signature: edit.signature}]);
      return [{documentId: 'reviewed-document', frameId: 0, result: {edits: [{id: 'f1', value: live, verified: true}]}}];
    }}, runtime: {connectNative: () => ({
      onMessage: {addListener: callback => { onMessage = callback; }},
      onDisconnect: {addListener: callback => { onDisconnect = callback; }},
      postMessage: request => {
        saved.push(request);
        onMessage({message_id: request.message_id, ok: true, evidence: 'Saved in setup',
          memory_kind: 'structured', scope: 'applicant'});
        onDisconnect();
      },
    })}};
  await assert.rejects(applyPageAnswer(appliedJob, {...edit, remember: true}), /answer changed/);
  live = edit.value;
  assert.equal((await applyPageAnswer(appliedJob, edit)).answer.pageAction, 'applied');
  assert.equal(saved.length, 0);
  assert.equal((await applyPageAnswer(appliedJob, {...edit, remember: true})).answer.pageAction, 'remembered');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].operation, 'save-reviewed-answer');
  assert.equal(saved[0].applicant, 'Fixture');
  assert.equal(saved[0].value, edit.value);
  assert.deepEqual(saved[0].fields, [{...field, unsupported: false}]);

  const prefilled = {...appliedJob, id: 'fixture', startedAt: 1780000000000, preview: {...appliedJob.preview,
    answers: [{id: 'f1', status: 'confirmed', value: edit.value}]}};
  const remembered = await applyPageAnswer(prefilled, {...edit, remember: true, rememberCurrent: true});
  assert.equal(remembered.answer.editor, 'page');
  assert.equal(remembered.answer.pageAction, 'remembered');
  assert.match(remembered.message, /Saved to SQLite/);
  assert.equal(saved[1].trace_attempt, 'fixture:1780000000000');

  const survey = {...prefilled, preview: {...prefilled.preview, fields: [{...field, required: false,
    question: 'How would you describe your racial/ethnic background?', choice_key: 'optional-survey'}]}};
  live = ['Example category'];
  const chips = await applyPageAnswer(survey, {...edit, value: live, remember: true, rememberCurrent: true});
  assert.deepEqual(chips.answer.value, live);
  assert.deepEqual(saved[2].value, live);
  const referral = {...prefilled, preview: {...prefilled.preview, fields: [{id: 'f1', type: 'text',
    question: "If you were referred by a current employee, what is the employee's full name?"}]}};
  live = 'Example Employee';
  const savedReferral = await applyPageAnswer(referral, {...edit, value: live, remember: true, rememberCurrent: true});
  assert.equal(savedReferral.answer.pageAction, 'remembered');
  assert.equal(saved[3].value, live);

  const ashbyUrl = 'https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application';
  const location = {...prefilled, canonical: ashbyUrl, preview: {...prefilled.preview, fields: [{id: 'f1',
    question: 'Current Location', type: 'text', choice_key: 'ashby-current-location', unsupported: true}]}};
  globalThis.chrome.tabs.get = async () => ({windowId: 7, url: ashbyUrl});
  live = 'Example City, Texas, United States';
  const savedLocation = await applyPageAnswer(location, {...edit, value: live, remember: true, rememberCurrent: true});
  assert.equal(savedLocation.answer.pageAction, 'remembered');
  assert.equal(saved[4].fields[0].unsupported, false);
  assert.equal(saved[4].value, live);
});

test('Auto validates the original form and applicant identity regardless of draft trace status', async () => {
  const candidate = {id: 'f2', type: 'text', required: true};
  const email = {id: 'f1', type: 'email', question: 'Email', required: true};
  const contact = {id: 'f1', value: 'fixture@example.test', status: 'confirmed'};
  const reviewed = {...preview, fields: [email, candidate],
    observation: {...preview.observation, signatures: {...preview.observation.signatures, f2: 'optional'}},
    answers: [contact, {id: 'f2', review_required: true, draft_value: 'Review this answer'}]};
  const auto = {...job, mode: 'auto', preview: reviewed, result: {outcomes: [{id: 'f2', status: 'review'}]}};
  let ready = false;
  globalThis.chrome = {tabs: {get: async () => ({windowId: 7, url})}, scripting: {executeScript: async ({target, func, args}) => {
    if (func === readConfirmation) {
      assert.deepEqual(target, {tabId: 42, documentIds: ['reviewed-document']});
      assert.deepEqual(args, [url, url, 0, [], true]);
      return [{documentId: 'reviewed-document', frameId: 0, result: ['thanks for applying']}];
    }
    const [command] = args;
    assert.equal(command.mode, 'validate-submit');
    assert.deepEqual(command.answers[1].map(answer => answer.id), ['f1']);
    assert.deepEqual(command.answers[0], ['controlled-field', 'optional']);
    return [{documentId: 'reviewed-document', frameId: 0, result: {ready}}];
  }}};
  assert.equal((await submitJob(auto, true)).ready, false);
  ready = true;
  assert.deepEqual(await submitJob(auto, true), {ready: true, receiptBaseline: ['thanks for applying']});
  const unknown = await submitJob({...auto, preview: {...reviewed, answers: reviewed.answers.slice(1)}}, true);
  assert.match(unknown.reason, /applicant email/);
  globalThis.chrome.tabs.get = async () => ({windowId: 8, url});
  globalThis.chrome.scripting.executeScript = () => assert.fail('The moved tab must not receive a click');
  const moved = await submitJob(auto, false, async () => true);
  assert.equal(moved.clicked, false);
  assert.match(moved.reason, /no longer open/);
  globalThis.chrome.tabs.get = async () => ({windowId: 7, url});
  const paused = await submitJob(auto, false, async () => false);
  assert.equal(paused.clicked, false);
  globalThis.chrome.scripting.executeScript = async () => [{documentId: 'reviewed-document', frameId: 0, result: {changed: true}}];
  const changed = await submitJob(auto, false, async () => true);
  assert.equal(changed.clicked, false);
  assert.match(changed.reason, /form changed/);
  globalThis.chrome.scripting.executeScript = async () => { throw new Error('Browser response lost'); };
  await assert.rejects(submitJob(auto, false, async () => true), /reviewed form/);
});

test('fill sends the approved PDF to the bound résumé control and verifies the portal outcome', async () => {
  const pdf = Buffer.from('%PDF-1.5\n%%EOF');
  const resume = {id: 'f2', type: 'file', question: 'Resume/CV'};
  const reviewed = {...preview, applicant: 'Fixture Person', posting: {url, employer: 'Example', role: 'Engineer'},
    observation: {...preview.observation, signatures: {...preview.observation.signatures, f2: 'reviewed-resume'}},
    fields: [{id: 'f1', type: 'email', question: 'Email'}, resume],
    answers: [{id: 'f1', status: 'confirmed', value: 'fixture@example.test'},
      {id: 'f2', status: 'attachment', value: 'Approved.pdf'}]};
  let attached = false;
  const actions = [];
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url, active: true})},
    scripting: {executeScript: async ({target, args: [command]}) => {
      assert.deepEqual(target, {tabId: 42, documentIds: ['reviewed-document']});
      actions.push(command.mode);
      const [answer] = command.answers;
      let result;
      if (command.mode === 'write') result = {outcomes: [{id: 'f1', status: 'written'}]};
      if (command.mode === 'verify') result = {outcomes: [{id: 'f1', status: 'retained'}]};
      if (command.mode === 'required') result = {remaining: attached ? [] : ['Resume/CV']};
      if (command.mode === 'resume-check') result = {status: attached ? 'retained' : 'empty-attachment'};
      if (command.mode === 'resume-attach') {
        assert.equal(answer.signature, 'reviewed-resume');
        assert.equal(answer.email, 'fixture@example.test');
        assert.equal(answer.filename, 'Approved.pdf');
        assert.equal(Buffer.concat(answer.chunks.map(chunk => Buffer.from(chunk, 'base64'))).toString(), pdf.toString());
        attached = true;
        result = {status: 'upload-started'};
      }
      return [{documentId: 'reviewed-document', frameId: 0, result}];
    }},
  };
  const reply = {ok: true, filename: 'Approved.pdf', offset: 0, size: pdf.length, revision: 'one',
    binding: reviewed.binding, chunk: pdf.toString('base64'), sha256: createHash('sha256').update(pdf).digest('hex')};
  const fill = hash => fillJob(reviewed, job, {sendResume: async message => {
    assert.equal(message.applicant, reviewed.applicant);
    assert.deepEqual(message.fields, [resume]);
    return {...reply, sha256: hash};
  }});
  const corrupt = await fill('0'.repeat(64));
  assert.equal(corrupt.outcomes.at(-1).status, 'resume-unavailable');
  assert.ok(!actions.includes('resume-attach'));
  const verified = await fill(reply.sha256);
  assert.deepEqual(verified.remaining, []);
  assert.deepEqual(verified.outcomes.at(-1), {id: 'f2', status: 'retained'});
  assert.ok(!actions.includes('submit'));
});

test('an explicit correction targets only the reviewed field and rejects a newer form value', async () => {
  const commands = [];
  const reviewed = {...preview, binding: {...preview.binding, revision: 'reviewed-revision'}};
  let current = 'Previous answer';
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url, active: true})},
    scripting: {executeScript: async ({args: [command]}) => {
      commands.push(command.mode);
      let result;
      if (command.mode === 'inspect-answer') result = {current, choices: []};
      if (command.mode === 'write') {
        assert.equal(command.answers.length, 1);
        assert.equal(command.answers[0].replaceCurrent, current);
        current = command.answers[0].value;
        result = {changed: false, outcomes: [{id: 'f1', status: 'written'}]};
      }
      if (command.mode === 'verify') result = {changed: false, outcomes: [{id: 'f1', status: 'retained'}]};
      if (command.mode === 'required') result = {changed: false, remaining: []};
      return [{documentId: 'reviewed-document', frameId: 0, result}];
    }},
  };
  const edit = {fieldId: 'f1', value: 'Corrected', current, choices: [], revision: 'reviewed-revision'};
  const corrected = await correctAnswer({...job, preview: reviewed}, edit);
  assert.equal(corrected.preview.answers[0].value, 'Corrected');
  assert.deepEqual(commands, ['inspect-answer', 'write', 'verify', 'required']);
  await assert.rejects(correctAnswer({...job, preview: reviewed}, edit), /answer changed/);
  assert.equal(commands.at(-1), 'inspect-answer');
  assert.equal(current, 'Corrected');
});

test('the worker targets the reviewed document and verifies the fill results', async () => {
  const commands = [];
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url, active: false}),
      update: async (id, options) => {
        assert.equal(id, 42);
        assert.deepEqual(options, {active: true});
        commands.push('activate');
        return {windowId: 7, url, active: true};
      }},
    scripting: {executeScript: async ({target, func, args: [command]}) => {
      assert.deepEqual(target, {tabId: 42, documentIds: ['reviewed-document']});
      assert.equal(func.name, 'readForm');
      commands.push(command.mode);
      if (command.mode === 'required') {
        return [{documentId: 'reviewed-document', frameId: 0, result: {changed: false, remaining: ['Resume/CV'], completed: ['f1']}}];
      }
      assert.equal(command.answers[0].signature, 'controlled-field');
      const status = command.mode === 'write' ? 'written' : 'retained';
      return [{documentId: 'reviewed-document', frameId: 0, result: {changed: false, outcomes: [{id: 'f1', status}]}}];
    }},
  };
  assert.deepEqual(await fillJob(preview, job), {changed: false, outcomes: [{id: 'f1', status: 'retained'}],
    remaining: ['Resume/CV'], completed: ['f1']});
  assert.deepEqual(commands, ['activate', 'write', 'verify', 'required']);
  commands.length = 0;
  await fillJob(preview, {...job, mode: 'auto'});
  assert.deepEqual(commands, ['write', 'verify', 'required']);
  commands.length = 0;
  const execute = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async params => {
    const response = await execute(params);
    if (commands.length === 1) response[0].result.outcomes[0].status = 'needs-focus';
    return response;
  };
  await fillJob(preview, {...job, mode: 'auto'});
  assert.deepEqual(commands, ['write', 'activate', 'write', 'verify', 'required']);
});

test('rejects navigation to another requisition before requesting any writes', async () => {
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url: url.replace('123', '456')})},
    scripting: {executeScript: async () => assert.fail('A write crossed the job binding')},
  };
  await assert.rejects(fillJob(preview, job), /original job is no longer open/);
});

test('writes required answers first and reports live counts in Single and Auto', async () => {
  const mixed = {...preview, fields: [{id:'f1', type:'text', required:false}, {id:'f2', type:'text', required:true}],
    answers: [...preview.answers, {id:'f2', value:'Required answer', status:'confirmed'}],
    observation: {...preview.observation, signatures: {...preview.observation.signatures, f2:'required'}}};
  const writes = [], counts = [];
  let active = true;
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url, active}),
      update: async () => assert.fail('A required-field check must leave the current tab alone')},
    scripting: {executeScript: async ({args: [command]}) => {
      if (command.mode === 'write') {
        for (const answer of command.answers) {
          if (answer.id === 'f1') assert.equal(counts.at(-1)?.required.filled, 1);
          writes.push(answer.id);
        }
      }
      const result = command.mode === 'required' ? {changed:false, remaining:['Missing required answer'],
        signatures: Object.values(mixed.observation.signatures),
        fieldStates: mixed.fields.map(field => ({required: field.required, done: writes.includes(field.id)}))}
        : {changed:false, outcomes:command.answers.map(({id}) => ({id, status: command.mode === 'write' ? 'written' : 'retained'}))};
      return [{documentId:'reviewed-document', frameId:0, result}];
    }},
  };
  for (const pilot of [false, true]) {
    const result = await fillJob({...mixed, pilot}, job, {onProgress: (_, snapshot) => { if (snapshot) counts.push(snapshot); }});
    assert.deepEqual(result.remaining, ['Missing required answer']);
    assert.deepEqual(writes, ['f2', 'f1']);
    assert.deepEqual(counts[0], {required: {filled: 1, total: 1}, optional: {filled: 0, total: 1}});
    assert.deepEqual(counts.at(-1), {required: {filled: 1, total: 1}, optional: {filled: 1, total: 1}});
    writes.length = counts.length = 0;
  }
  active = false;
  assert.deepEqual((await fillJob({...mixed, answers:[]}, job)).remaining, ['Missing required answer']);
  assert.deepEqual(writes, []);
});

test('fills new confirmed fields, verifies previous values, and holds new drafts for review', async () => {
  const added = [
    {id: 'f2', type: 'text', question: 'Team name'},
    {id: 'f3', type: 'text', question: 'Why this role?'},
    {id: 'f4', type: 'text', question: 'Do you agree to the terms?'},
  ];
  const updated = {...preview, fields: [...preview.fields, ...added],
    observation: {...preview.observation, signatures: {...preview.observation.signatures, f2: 'team', f3: 'draft', f4: 'terms'}},
    answers: [...preview.answers, {id:'f2', value:'Synthetic Team', status:'confirmed'},
      {id:'f3', value:'Draft example', status:'draft'}, {id:'f4', value:'Yes', status:'confirmed'}]};
  const written = [], checked = [];
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url, active: false}),
      update: async () => assert.fail('A follow-up fill must leave the current tab alone')},
    scripting: {executeScript: async ({args: [command]}) => {
      let result;
      if (command.mode === 'required') {
        result = {changed: false, remaining: ['Why this role?', 'Do you agree to the terms?'],
          signatures: Object.values(updated.observation.signatures)};
      } else {
        const write = command.mode === 'write';
        (write ? written : checked).push(...command.answers.map(answer => answer.id));
        result = {changed: false, outcomes: command.answers.map(answer =>
          ({id: answer.id, status: write ? 'written' : 'retained'}))};
      }
      return [{documentId: 'reviewed-document', frameId: 0, result}];
    }},
  };
  const result = await fillJob(updated, job, {previous: preview});
  assert.deepEqual(written, ['f2', 'f4']);
  assert.deepEqual(checked, ['f1', 'f2', 'f4']);
  assert.deepEqual(result.outcomes.filter(item => item.status === 'review').map(item => item.id), ['f3']);
});

test('a follow-up fills a confirmed optional selection even when it was previously held, marked or not', async () => {
  const race = {id: 'f2', question: 'Please identify your race', type: 'text', required: false, unsupported: true, choice_key: 'race'};
  const choices = ['Asian', 'White', 'Decline To Self Identify'];
  const saved = {id: race.id, status: 'confirmed', value: choices[0], choices, confirmed_voluntary_selection: true};
  const updated = {...preview, fields: [...preview.fields, race], answers: [...preview.answers, saved],
    observation: {...preview.observation, signatures: {...preview.observation.signatures, [race.id]: 'race'}}};
  const written = [];
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url})},
    scripting: {executeScript: async ({args: [command]}) => {
      const write = command.mode === 'write';
      if (write) written.push(...command.answers);
      const result = command.mode === 'required' ? {changed: false, remaining: []}
        : {changed: false, outcomes: command.answers.map(({id}) => ({id, status: write ? 'written' : 'retained'}))};
      return [{documentId: 'reviewed-document', frameId: 0, result}];
    }},
  };
  for (const previous of [preview, updated]) {
    const result = await fillJob(updated, {...job, mode: 'single'}, {previous});
    assert.equal(result.outcomes.find(row => row.id === race.id)?.status, 'retained');
  }
  assert.deepEqual(written.map(({id, value}) => [id, value]), [[race.id, choices[0]], [race.id, choices[0]]]);
  assert.ok(written.every(answer => answer.confirmedSelection));
  // A confirmed selection is written even without the voluntary-selection flag: there is no category this
  // engine withholds from a follow-up fill once an answer is already confirmed.
  const unmarked = {...updated, answers: [...preview.answers, {...saved, confirmed_voluntary_selection: false}]};
  const unmarkedResult = await fillJob(unmarked, {...job, mode: 'single'}, {previous: preview});
  assert.equal(unmarkedResult.outcomes.find(row => row.id === race.id)?.status, 'retained');
  assert.equal(written.length, 3);
});

test('a changed résumé control only blocks optional fills if the bound form cannot be rechecked', async () => {
  const resume = {id: 'f2', type: 'file', question: 'Resume/CV', required: true};
  const selections = ['Gender', 'Are you Hispanic/Latino?', 'Veteran Status'].map((question, index) => ({
    id: `f${index + 3}`, question, required: false, unsupported: true, type: 'text',
    choice_key: ['gender', 'hispanic_ethnicity', 'veteran_status'][index],
  }));
  const signatures = Object.fromEntries([['f1', 'email'], ['f2', 'resume'], ...selections.map(field => [field.id, field.choice_key])]);
  const reviewed = {...preview, fields: [{id:'f1', type:'email', question:'Email', required:true}, resume, ...selections],
    posting: {url, employer:'Fixture', role:'Engineer'},
    observation: {...preview.observation, signatures},
    answers: [{id:'f1', value:'fixture@example.test', status:'confirmed'}, {id:'f2', value:'Fixture.pdf', status:'attachment'},
      ...selections.map(field => ({id:field.id, value:'Option A', choices:['Option A','Option B'],
        status:'confirmed', confirmed_voluntary_selection:true}))]};
  for (const pilot of [false, true]) {
    for (const remainsBound of [true, false]) {
      const writes = [];
      let checkedResume = false;
      globalThis.chrome = {tabs: {get: async () => ({windowId:7, url})},
        scripting: {executeScript: async ({args:[command]}) => {
          let result;
          if (command.mode === 'required') result = checkedResume && !remainsBound ? {changed:true}
            : {changed:false, remaining:['Resume/CV'], signatures:Object.values(signatures)};
          else if (command.mode === 'resume-check') {
            checkedResume = true;
            result = {changed:true, status:'changed'};
          } else if (command.mode === 'write') {
            writes.push(...command.answers.map(answer => answer.id));
            result = {changed:false, outcomes:command.answers.map(({id}) => ({id, status:'written'}))};
          } else {
            assert.equal(command.mode, 'verify');
            result = {changed:false, outcomes:command.answers.map(({id}) => ({id, status:'retained'}))};
          }
          return [{documentId:'reviewed-document', frameId:0, result}];
        }}};
      const result = await fillJob({...reviewed, pilot}, {...job, mode:pilot ? 'auto' : 'single'},
        {sendResume:() => assert.fail('A changed résumé control must not receive the PDF')});
      assert.deepEqual(writes, remainsBound ? ['f1','f3','f4','f5'] : ['f1']);
      assert.equal(result.changed, true);
      assert.equal(result.outcomes.find(outcome => outcome.id === 'f2').status, 'changed');
      assert.deepEqual(result.outcomes.filter(outcome => ['f3','f4','f5'].includes(outcome.id)).map(outcome => outcome.status),
        Array(3).fill(remainsBound ? 'retained' : 'pending'));
    }
  }
});

test('a follow-up writes confirmed answers that were never retained on the earlier form', async () => {
  const calls = [];
  globalThis.chrome = {
    tabs: {get: async () => ({windowId: 7, url})},
    scripting: {executeScript: async ({args: [command]}) => {
      calls.push(command.mode);
      const outcome = {id: 'f1', status: command.mode === 'write' ? 'written' : 'retained'};
      const result = command.mode === 'required' ? {changed: false, remaining: []} : {changed: false, outcomes: [outcome]};
      return [{documentId: 'reviewed-document', frameId: 0, result}];
    }},
  };
  for (const earlier of [[], [{id: 'f1', status: 'pending'}], [{id: 'f1', status: 'retained'}]]) {
    calls.length = 0;
    const result = await fillJob(preview, {...job, mode: 'single'}, {previous: preview, previousResult: {outcomes: earlier}});
    assert.equal(result.outcomes[0].status, 'retained');
    assert.deepEqual(calls, earlier[0]?.status === 'retained' ? ['verify', 'required'] : ['write', 'verify', 'required']);
  }
});

test('a validated Codex draft fills during the follow-up pass in either mode', async () => {
  const question = {id: 'f2', type: 'textarea', question: 'What work excites you?', required: true};
  const value = 'I’m most excited about improving how training datasets are selected.';
  const updated = {...preview, fields: [...preview.fields, question],
    answers: [...preview.answers, {id: 'f2', value, status: 'draft', fill_approved: true}],
    observation: {...preview.observation, signatures: {...preview.observation.signatures, f2: 'draft'}}};
  const writes = [];
  globalThis.chrome = {tabs: {get: async () => ({windowId: 7, url})},
    scripting: {executeScript: async ({args: [command]}) => {
      if (command.mode === 'write') writes.push(...command.answers.map(({id, value}) => [id, value]));
      const result = command.mode === 'required' ? {changed: false, remaining: []}
        : {changed: false, outcomes: command.answers.map(({id}) => ({id, status: command.mode === 'write' ? 'written' : 'retained'}))};
      return [{documentId: 'reviewed-document', frameId: 0, result}];
    }}};
  for (const mode of ['single', 'auto']) {
    const draft = {...updated, pilot: mode === 'auto'};
    for (const previous of [preview, updated]) {
      const result = await fillJob(draft, {...job, mode}, {previous});
      assert.equal(result.outcomes.find(item => item.id === 'f2')?.status, 'retained');
    }
  }
  assert.deepEqual(writes, Array.from({length: 4}, () => ['f2', value]));
});
