import test from 'node:test';
import assert from 'node:assert/strict';
import {createScrapeWorkflow, isJobrightUrl} from './extension/scrape-workflow.mjs';

const url = 'https://job-boards.greenhouse.io/example/jobs/123';
const other = 'https://job-boards.greenhouse.io/example/jobs/124';

test('only genuine HTTPS JobRight pages can act as collectors', () => {
  for (const value of ['https://jobright.ai/jobs/recommend', 'https://www.jobright.ai/jobs/info/123']) {
    assert.equal(isJobrightUrl(value), true);
  }
  for (const value of ['http://jobright.ai/', 'https://notjobright.ai/', 'https://jobright.ai.example/',
    'https://jobright.ai@example.org/', 'https://user@jobright.ai/', 'https://jobright.ai:8443/']) {
    assert.equal(isJobrightUrl(value), false);
  }
});

test('a restarted classifier picks up durable checking rows and passes the original URL to the update', async () => {
  const job = {id: '123', applyUrl: url, category: 'checking'};
  const updates = [];
  const workflow = createScrapeWorkflow({
    request: async (operation, payload) => {
      if (operation === 'scrape-list') return {jobs: [job]};
      updates.push(payload);
      job.category = payload.category;
    },
    classify: async () => ({category: 'one-page', reason: 'verified', canonical: url}),
  });
  await workflow.classifyPending(42);
  assert.deepEqual(updates, [{id: '123', applyUrl: url, category: 'one-page', reason: 'verified', canonical: url}]);
});

test('a LinkedIn redirect is reported to the JobRight collector after classification is saved', async () => {
  const job = {id: 'linkedin-redirect', applyUrl: 'https://redirect.example/apply', category: 'checking'};
  const events = [];
  const workflow = createScrapeWorkflow({
    request: async (operation, payload) => {
      if (operation === 'scrape-list') return {jobs: [job]};
      assert.equal(payload.reason, 'linkedin-excluded');
      events.push('saved');
      return {job: {...job, reason: payload.reason}};
    },
    classify: async () => ({category: 'complex', reason: 'linkedin-excluded'}),
    onLinkedInExcluded: (windowId, id) => { events.push([windowId, id]); },
  });
  await workflow.classifyPending(42);
  assert.deepEqual(events, ['saved', [42, job.id]]);
});

test('a stale classification cannot hide a JobRight listing with a newer destination', async () => {
  const job = {id: 'updated', applyUrl: url, category: 'checking'};
  const workflow = createScrapeWorkflow({
    request: async operation => operation === 'scrape-list' ? {jobs: [job]}
      : {stale: true, job: {...job, applyUrl: other}},
    classify: async () => ({category: 'complex', reason: 'linkedin-excluded'}),
    onLinkedInExcluded: () => assert.fail('The newer listing must stay visible'),
  });
  await workflow.classifyPending(42);
});

test('previously unsupported employer links are checked again after support is added', async () => {
  const old = {id: 'tower', applyUrl: 'https://tower-research.com/open-positions/?gh_jid=7583213',
    category: 'complex', reason: 'Unsupported application destination.'};
  const unavailable = {...old, id: 'closed', reason: 'Greenhouse no longer shows the application form for this posting.'};
  const updates = [];
  const workflow = createScrapeWorkflow({
    request: async (operation, payload) => {
      if (operation === 'scrape-list') return {jobs: [old, unavailable]};
      updates.push(payload.id);
      Object.assign(old, payload);
    },
    classify: async () => ({category: 'one-page', reason: 'verified',
      canonical: 'https://job-boards.greenhouse.io/towerresearchcapital/jobs/7583213'}),
  });
  await workflow.classifyPending(42);
  await workflow.classifyPending(42);
  assert.deepEqual(updates, ['tower']);
});

test('one failed classification save leaves that job for retry and lets the rest finish', async () => {
  const jobs = [
    {id: 'new', applyUrl: other, category: 'checking'},
    {id: 'old', applyUrl: url, category: 'checking'},
  ];
  let fail = true;
  const saved = [];
  const inspected = [];
  const workflow = createScrapeWorkflow({
    request: async (operation, payload) => {
      if (operation === 'scrape-list') return {jobs: [...jobs]};
      if (payload.id === 'old' && fail) throw new Error('Companion is busy');
      saved.push(payload.id);
      jobs.find(job => job.id === payload.id).category = 'one-page';
    },
    classify: async link => {
      inspected.push(link);
      return {category: 'one-page', reason: 'verified', canonical: link};
    },
  });
  await assert.rejects(workflow.classifyPending(42), /Companion is busy/);
  assert.deepEqual(inspected, [url, other]);
  assert.deepEqual(saved, ['new']);
  fail = false;
  await workflow.classifyPending(42);
  assert.deepEqual(saved, ['new', 'old']);
});

test('status polling reuses inbox pages and skips sending an unchanged list', async () => {
  let clock = 0;
  let reads = 0;
  const jobs = [{id: 'first'}];
  const workflow = createScrapeWorkflow({
    now: () => clock,
    request: async () => { reads++; return {jobs: [...jobs]}; },
  });
  const initial = await workflow.panelInbox();
  assert.deepEqual(initial.jobs, [{id: 'first'}]);
  assert.deepEqual(await workflow.panelInbox(initial.revision), {revision: initial.revision});
  jobs.push({id: 'new'});
  workflow.noteInboxChange();
  assert.deepEqual(await workflow.panelInbox(initial.revision), {revision: initial.revision});
  assert.equal(reads, 1);
  clock += 5000;
  const updated = await workflow.panelInbox(initial.revision);
  assert.notEqual(updated.revision, initial.revision);
  assert.deepEqual(updated.jobs, [{id: 'first'}, {id: 'new'}]);
  clock += 30_000;
  assert.deepEqual(await workflow.panelInbox(updated.revision), {revision: updated.revision});
  assert.equal(reads, 3);
});

test('clearing the inbox invalidates a read that started before the clear', async () => {
  let completePriorRead;
  let reads = 0;
  const workflow = createScrapeWorkflow({request: () => ++reads === 1
    ? new Promise(resolve => { completePriorRead = resolve; }) : {jobs: []}});
  const poll = workflow.panelInbox();
  workflow.noteInboxChange({immediate: true});
  completePriorRead({jobs: [{id: 'cleared'}]});
  assert.deepEqual((await poll).jobs, []);
  assert.equal(reads, 2);
});

test('classification backoff and attempt limits survive a service-worker restart', async () => {
  let clock = 0, attempts = 0, saved;
  const job = {id: 'job', applyUrl: url, category: 'checking'};
  const retryStorage = {get: async () => saved, set: async value => { saved = structuredClone(value); }};
  const restart = () => createScrapeWorkflow({retryStorage, retryKey: 'fixture', now: () => clock,
    request: async (operation, payload) => operation === 'scrape-list'
      ? {jobs: [{...job}]} : Object.assign(job, payload),
    classify: async () => {
      attempts++;
      return {category: 'complex', reason: 'Temporary inspection failure.', retryable: true};
    },
  });
  await restart().classifyPending(42);
  await restart().classifyPending(42);
  assert.equal(attempts, 1);
  clock += 15_000;
  await restart().classifyPending(42);
  clock += 30_000;
  await restart().classifyPending(42);
  assert.equal(attempts, 3);
  assert.equal(job.category, 'complex');
  assert.deepEqual(saved, {fixture: []});
});

test('handoffs are acknowledged only after a durable queue import', async () => {
  const handoffs = [{id: 'transfer-1', url, canonical: url}];
  let fail = true;
  const acknowledgments = [];
  const workflow = createScrapeWorkflow({
    request: async (operation, payload) => {
      if (operation === 'scrape-handoff-list') return {jobs: handoffs};
      acknowledgments.push(payload);
    },
    lookupHistory: async () => null,
    importJobs: async (windowId, targets, applicant) => {
      assert.equal(windowId, 42);
      assert.equal(applicant, 'Applicant');
      assert.deepEqual(targets.map(target => target.canonical), [url]);
      if (fail) throw new Error('Queue unavailable');
    },
  });
  await assert.rejects(workflow.importHandoffs(42, 'Applicant'), /Queue unavailable/);
  assert.deepEqual(acknowledgments, []);
  fail = false;
  await workflow.importHandoffs(42, 'Applicant');
  assert.deepEqual(acknowledgments, [{applicant: 'Applicant', ids: ['transfer-1']}]);
});

test('a verified employer-page handoff opens the discovered Greenhouse form', async () => {
  const applyUrl = 'https://employer.example/jobs/engineer?gh_jid=123';
  const jobs = [{id: 'embedded', url, canonical: url, applyUrl}];
  const targets = [];
  const workflow = createScrapeWorkflow({
    request: async operation => operation === 'scrape-handoff-list' ? {jobs} : {},
    lookupHistory: async () => null,
    importJobs: async (_window, rows) => targets.push(...rows),
  });
  await workflow.importHandoffs(42, 'Applicant');
  assert.deepEqual(targets, [{canonical: url, url: 'https://job-boards.greenhouse.io/embed/job_app?for=example&token=123'}]);
});

test('a verified hosted handoff uses the hosted form even when the original link was an employer redirect', async () => {
  const jobs = [{id: 'hosted', url, canonical: url, applyUrl: 'https://careers.example.com/apply', applicationVariant: 'hosted'}];
  const workflow = createScrapeWorkflow({request: async operation => operation === 'scrape-handoff-list' ? {jobs} : {},
    lookupHistory: async () => undefined,
    importJobs: async (_windowId, targets) => assert.deepEqual(targets, [{url, canonical: url}]),
  });
  await workflow.importHandoffs(4, 'Applicant');
});

test('old receipts suppress handoff separately from valid new application imports', async () => {
  const handoffs = [{id: 'submitted', url, canonical: url}, {id: 'new', url: other, canonical: other}];
  const accepted = [];
  const workflow = createScrapeWorkflow({
    request: async operation => ({jobs: operation === 'scrape-handoff-list' ? handoffs : []}),
    lookupHistory: async job => job.canonical === url ? {status: 'submitted'} : null,
    importJobs: async (_windowId, targets) => accepted.push(...targets),
  });
  await workflow.importHandoffs(42, 'Applicant');
  assert.deepEqual(accepted.map(job => job.canonical), [other]);
});

test('a full application queue leaves unconsumed handoff IDs pending', async () => {
  const acknowledgments = [];
  const workflow = createScrapeWorkflow({
    request: async (operation, payload) => {
      if (operation === 'scrape-handoff-list') {
        return {jobs: [{id: 'fits', url, canonical: url}, {id: 'later', url: other, canonical: other}]};
      }
      acknowledgments.push(payload.ids);
    },
    lookupHistory: async () => null,
    importJobs: async () => ({consumed: [url]}),
  });
  await workflow.importHandoffs(42, 'Applicant');
  assert.deepEqual(acknowledgments, [['fits']]);
});
test('verified embedded Greenhouse forms carry their variant into native admission', async () => {
  const employer = 'https://employer.test/jobs/123';
  let classified;
  const workflow = createScrapeWorkflow({
    request: async (op, payload) => {
      if (op === 'scrape-list') return {jobs: [{id: 'job', applyUrl: employer, category: 'checking'}]};
      classified = payload;
    },
    classify: async () => ({category: 'one-page', canonical: 'https://job-boards.greenhouse.io/example/jobs/123',
      formUrl: 'https://job-boards.greenhouse.io/embed/job_app?for=example&token=123'}),
  });
  await workflow.classifyPending(42);
  assert.equal(classified.applicationVariant, 'greenhouse_embed');
});
