import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

function event() {
  const listeners = [];
  return {addListener: callback => listeners.push(callback), listeners,
    emit: (...args) => listeners.forEach(callback => callback(...args))};
}

function storage() {
  const values = {};
  return {
    get: async key => Object.fromEntries([].concat(key).map(k=>[k,structuredClone(values[k])])),
    set: async updates => Object.assign(values, structuredClone(updates)),
    remove: async keys => { for (const key of [].concat(keys)) delete values[key]; },
  };
}

test('Scrape keeps running alongside Apply through refreshes, scheduler failures, and Stop', async t => {
  const people = ['Applicant','Other','Bound'].map((name,id)=>({id,email:name+'@example.org',fields:{name},revision:'1'}));
  const directory = {scope:'fixture',workspace_id:'fixture',data:{accounts:people,defaults:{version:'1'}}};
  const {createHash} = await import('node:crypto');
  const [fixtureApplicant,fixtureOther,fixtureBound] = people.map(a=>a.fields.name+' · '+
    createHash('sha256').update(JSON.stringify(['fixture',a.id,a.email,a.generation])).digest('hex').slice(0,16));
  const origin = 'chrome-extension://fixture/';
  const jobright = 'https://jobright.ai/jobs/recommend';
  const board = 'https://job-boards.greenhouse.io/example/jobs/123';
  const sourceUrl = 'https://jobright.ai/jobs/info/example-123';
  let handoffs = [];
  let inbox = [
    {id: 'previous', applyUrl: board, category: 'one-page'},
    {id: 'unresolved', applyUrl: '', category: 'complex'},
  ];
  let queue = [];
  let queueRevision = 0;
  const sharedByApplicant = new Map();
  const nativeCalls = [];
  const captures = [];
  const admissions = [];
  const platformOps = [];
  let applicants = [{name: fixtureApplicant}];
  let boundApplicant;
  let boundComplexApplicant;
  let platformChanges = [];
  let complexPending = 0;
  let failOnePageSync = false;
  let failPlatformStatus = false;
  const sent = [];
  const onMessage = event();
  const port = {
    onMessage: event(), onDisconnect: event(),
    disconnect: () => port.onDisconnect.emit(),
    postMessage(message) {
      nativeCalls.push(message.operation);
      let result;
      switch (message.operation) {
        case 'pilot-device': result = {state:'unpaired'}; break;
        case 'pilot-current': result = {current:true}; break;
        case 'pilot-sync': result = {applicant:{name:message.name+' · '+message.key}}; break;
        case 'applicants': result = {applicants}; break;
        case 'platform-status':
          if (failPlatformStatus) {
            queueMicrotask(() => port.onMessage.emit({ok: false, error: 'Companion offline', message_id: message.message_id}));
            return;
          }
          platformOps.push({op: message.operation, category: message.category});
          result = message.category === 'complex'
            ? (message.applicant === boundComplexApplicant && boundComplexApplicant
              ? {bound: true, state: 'ready', scope: 'fixture-complex-scope', stats: {pending: complexPending, accepted: 0, skipped: 0}}
              : {bound: false, state: 'unbound'})
            : (message.applicant === boundApplicant && boundApplicant
              ? {bound: true, state: 'ready', scope: 'fixture-scope', stats: {pending: 1, accepted: 2, skipped: 3}}
              : {bound: false, state: 'unbound'});
          break;
        case 'platform-sync':
          platformOps.push({op: message.operation, scope: message.scope});
          if (message.scope === 'fixture-scope' && failOnePageSync) {
            queueMicrotask(() => port.onMessage.emit({ok: false, error: 'Fixture sync failure', message_id: message.message_id}));
            return;
          }
          if (message.scope === 'fixture-complex-scope') complexPending = 0;
          result = {state: 'ready', jobs: message.scope === 'fixture-scope' ? platformChanges : []};
          break;
        case 'platform-ack': result = {}; break;
        case 'platform-stage': admissions.push(message); result = {staged: true}; break;
        case 'platform-retry':
          platformOps.push({op: message.operation, scope: message.scope, category: message.category});
          result = {accepted: 0, duplicates: 1, skipped: 0};
          break;
        case 'scrape-list': result = {jobs: message.applicant ? inbox : []}; break;
        case 'scrape-classify': {
          assert.equal(message.applicant, fixtureBound);
          assert.equal(message.scope, 'fixture-scope');
          assert.equal(message.category, 'complex');
          const job = {...inbox[0], category: message.category, reason: message.reason};
          inbox = [job];
          result = {job};
          break;
        }
        case 'scrape-upsert':
          if (message.job.applyUrl === 'https://www.linkedin.com/jobs/view/123') {
            result = {job: {...message.job, category: 'complex', reason: 'linkedin-excluded'}};
            break;
          }
          captures.push(message);
          inbox = [{...message.job, category: 'one-page', canonical: board}];
          result = {job: inbox[0]};
          break;
        case 'scrape-handoff-add':
          handoffs = [{id: 'handoff-one', url: board, canonical: board, title: 'Platform Engineer'}];
          result = {accepted: 1, duplicates: 0};
          break;
        case 'scrape-handoff-list': result = {jobs: handoffs}; break;
        case 'scrape-handoff-ack':
          assert.equal(queue[0].status, 'waiting');
          handoffs = [];
          result = {acknowledged: 1};
          break;
        case 'application-history': result = {history: {result: 'clear'}}; break;
        case 'queue-elsewhere': result = {active: false}; break;
        case 'shared-claim': result = {claimed: true}; break;
        case 'queue-load': result = {jobs: queue, queueProtocol: 1, revision: queueRevision, nextOffset: null}; break;
        case 'shared-sync': {
          assert.match(message.browser, /^[a-f0-9-]{36}$/);
          const shared = sharedByApplicant.get(message.applicant) ?? new Map();
          for (const job of message.publish) shared.set(job.canonical, job);
          sharedByApplicant.set(message.applicant, shared);
          result = {pull: message.includePull === false ? [] : [...shared.values()], taken: [], nextAfter: null};
          break;
        }
        case 'queue-patch':
          assert.equal(message.revision, queueRevision);
          assert.equal(message.parts, 1);
          queue.length = message.length;
          for (const {position, job} of message.changes) {
            queue[position] = job;
            if (job.status !== 'waiting' || !job.mode || job.source === 'shared' || job.platform) continue;
            const shared = sharedByApplicant.get(job.applicant) ?? new Map();
            const {url, canonical, title, company} = job;
            if (!shared.has(canonical)) shared.set(canonical, {url, canonical, title, company});
            sharedByApplicant.set(job.applicant, shared);
          }
          result = {committed: true, revision: ++queueRevision};
          break;
        default: throw new Error('Unexpected native call ' + message.operation);
      }
      queueMicrotask(() => port.onMessage.emit({...result, ok: true, message_id: message.message_id}));
    },
  };
  const setOptions = [];
  const alarms = new Map();
  const reloaded = [];
  const scrapeStorage = storage();
  // An upgraded profile must use Native Messaging even before onInstalled runs.
  await scrapeStorage.set({offerPathRemoteCompanion: {enabled: true, origin: 'https://old.invalid', token: 'fixture'}});
  const chrome = {
    scripting: {executeScript: async () => [{result:directory}]},
    runtime: {sendNativeMessage: async (_,message) => {
      assert.equal(message.operation,'extension-version');
      assert.equal(message.busy,true);
      return {ok:true};
    },id: 'fixture', getURL: name => origin + name, getContexts: async () => [{documentUrl: origin + 'preview.html'}], onMessage,
      onStartup: event(), onInstalled: event(), connectNative: name => {
        assert.equal(name, 'com.offerpath.pilot');
        return port;
      }},
    tabs: {onUpdated: event(), onRemoved: event(), query: async () => [{id: 10, windowId: 42, url: jobright}],
      get: async id => ({id, windowId: 42, url: jobright, status: 'complete'}),
      reload: async (id, options) => reloaded.push({id, options}),
      sendMessage: async (tabId, message) => { sent.push({tabId, ...message}); return {ok: true}; }},
    windows: {getAll: async () => [{id: 42}, {id: 43}]},
    sidePanel: {setOptions: async options => setOptions.push(options),
      setPanelBehavior: async () => {}},
    alarms: {onAlarm: event(), get: async name => alarms.get(name),
      create: async (name, options) => alarms.set(name, options), clear: async name => alarms.delete(name)},
    storage: {local: scrapeStorage, session: storage()},
  };
  globalThis.chrome = chrome;
  try {
    await import('./extension/background.js');
    const [dispatch] = onMessage.listeners;
    const from = (file, message) => new Promise(resolve =>
      dispatch({windowId: 42, ...message}, {url: origin + file}, resolve));
    const preview = message => from('preview.html', {windowId: 43, ...message});
    const scrape = message => from('scrape.html', {applicant: fixtureApplicant, ...message});
    assert.equal((await preview({action: 'list'})).ok, false);
    assert.deepEqual(nativeCalls, []);
    assert.equal((await preview({action: 'scrape-switch-role', windowId: 42, role: 'scrape'})).ok, true);
    assert.equal((await preview({action: 'scrape-switch-role', role: 'apply'})).ok, true);
    assert.equal((await preview({action: 'browser-role', windowId: 42})).result, 'scrape');
    assert.equal((await preview({action: 'browser-role'})).result, 'apply');
    assert.ok(setOptions.every(option => option.path !== 'scrape.html'));
    assert.deepEqual((await scrape({action: 'scrape-settings'})).result, {minimumMatchScore: 0, refreshMinutes: 10});
    await scrapeStorage.set({offerPathScrapeSettings: {minimumMatchScore: 82, refreshMinutes: 15}});
    assert.deepEqual((await scrape({action: 'scrape-settings'})).result, {minimumMatchScore: 82, refreshMinutes: 10});
    for (const refreshMinutes of [0.25, 0.5, 1, 10]) {
      const settings = {minimumMatchScore: 70, refreshMinutes};
      assert.equal((await scrape({action: 'scrape-settings', settings})).ok, true);
      assert.deepEqual((await scrape({action: 'scrape-settings'})).result, settings);
    }
    for (const refreshMinutes of [0, 11, 1.5, '5', null]) {
      assert.equal((await scrape({action: 'scrape-settings', settings: {minimumMatchScore: 70, refreshMinutes}})).ok, false);
    }
    assert.equal((await scrape({action: 'scrape-settings', settings: {minimumMatchScore: 70, refreshMinutes: 5}})).ok, true);
    assert.equal((await scrape({action: 'scrape-settings', settings: {minimumMatchScore: -1, refreshMinutes: 5}})).ok, false);
    chrome.tabs.query = async () => [
      {id: 99, windowId: 42, url: 'https://jobright.ai/settings', active: true},
      {id: 10, windowId: 42, url: jobright},
    ];
    assert.equal((await scrape({action: 'scrape-start'})).ok, true);
    assert.equal(sent[0].tabId, 10);
    assert.deepEqual(sent[0].savedJobIds, ['previous']);
    assert.equal(sent[0].minimumMatchScore, 70);
    failPlatformStatus = true;
    const offlineState = (await scrape({action: 'scrape-state'})).result;
    assert.equal(offlineState.running, true, 'a reopened panel must still offer Stop when the companion is offline');
    assert.equal(offlineState.jobsError, 'Companion offline');
    failPlatformStatus = false;
    const {runId} = sent[0];
    const collect = (token, applyUrl = board) => new Promise(resolve => dispatch({
      type: 'offerpath-scrape-job', runId: token, job: {id: 'example-123', title: 'Platform Engineer', applyUrl, sourceUrl},
    }, {url: jobright, id: 'fixture', tab: {id: 10, windowId: 42}, frameId: 0}, resolve));
    assert.equal((await collect('stale-run')).ok, false);
    assert.deepEqual(await collect(runId, 'https://www.linkedin.com/jobs/view/123'), {ok: true, stored: true, excluded: 'linkedin'});
    assert.equal((await collect(runId)).ok, true);
    assert.equal((await scrape({action: 'scrape-state'})).result.jobs[0].category, 'one-page');
    assert.deepEqual(queue, []);
    assert.equal((await scrape({action: 'scrape-send', applicant: fixtureApplicant, jobIds: ['example-123']})).result.accepted, 1);
    assert.deepEqual(queue, []);
    assert.equal((await preview({action: 'sync-scraped-jobs', applicant: fixtureApplicant})).ok, true);
    assert.equal((await preview({action:'applicants'})).ok,true);
    const {result: jobs} = await preview({action: 'list'});
    assert.deepEqual(jobs.map(job => [job.title, job.source, job.status]), [['Platform Engineer', 'jobright', 'waiting']]);
    assert.deepEqual(handoffs, []);
    await preview({action: 'sync-scraped-jobs', applicant: fixtureApplicant});
    assert.ok(sharedByApplicant.get(fixtureApplicant).has(board));

    const pasted = await preview({action: 'enqueue', mode: 'single', applicant: fixtureApplicant, links: [
      'Example Company\tStaff Engineer\thttps://job-boards.greenhouse.io/example/jobs/321',
      'https://job-boards.greenhouse.io/example/jobs/322',
    ]});
    assert.equal(pasted.ok, true, pasted.error);
    assert.deepEqual(queue.slice(-2).map(job => [job.url, job.company, job.title]), [
      ['https://job-boards.greenhouse.io/example/jobs/321', 'Example Company', 'Staff Engineer'],
      ['https://job-boards.greenhouse.io/example/jobs/322', undefined, undefined],
    ]);
    assert.equal((await scrape({action: 'scrape-state'})).result.running, true);
    assert.equal((await scrape({action: 'scrape-stop', windowId: 43})).ok, false);

    const manifest = JSON.parse(readFileSync(new URL('./extension/manifest.json', import.meta.url), 'utf8'));
    const tower = 'https://tower-research.com/open-positions/?gh_jid=7583213';
    const speedApply = {action: 'enqueue', current: true, speed: true, start: true, mode: 'single', applicant: fixtureApplicant};
    chrome.tabs.query = async () => [{id: 11, windowId: 43}];
    assert.match((await preview(speedApply)).error, /cannot read the active tab’s address/);
    chrome.tabs.query = async () => [{id: 11, windowId: 43,
      ...(manifest.host_permissions.includes(`${new URL(tower).origin}/*`) && {url: tower})}];
    let opened;
    chrome.tabs.create = async details => {
      opened = details;
      throw new Error('Fixture stopped before loading the form');
    };
    const accepted = await preview(speedApply);
    assert.equal(accepted.ok, true, accepted.error);
    for (let i=0;i<100 && !opened?.url;i++) await new Promise(resolve => setTimeout(resolve,5));
    assert.equal(opened?.url, 'https://job-boards.greenhouse.io/embed/job_app?for=towerresearchcapital&token=7583213');

    assert.ok(manifest.permissions.includes('webNavigation'));
    assert.deepEqual(manifest.optional_host_permissions, ['https://claude.ai/*']);
    const employer = 'https://example-employer.test/careers/role?gh_jid=456';
    const formUrl = 'https://job-boards.greenhouse.io/embed/job_app?for=example&token=456';
    chrome.tabs.query = async () => [{id: 12, windowId: 42}];
    chrome.webNavigation = {getAllFrames: async ({tabId}) => {
      assert.equal(tabId, 12);
      return [{frameId: 0, url: employer}, {frameId: 1, parentFrameId: 0, url: formUrl}];
    }};
    assert.equal((await preview(speedApply)).ok, true);
    for (let i=0;i<100 && opened?.url !== formUrl;i++) await new Promise(resolve => setTimeout(resolve,5));
    assert.equal(opened?.url, formUrl);
    assert.equal(opened.windowId, 43);
    assert.equal((await collect(runId)).ok, true);
    assert.equal((await scrape({action: 'scrape-state'})).result.running, true);
    const finishCollection = (windowId = 42, tabId = 10, completed = true) => {
      const token = sent.findLast(message => message.type === 'offerpath-scrape-start' && message.tabId === tabId).runId;
      const sender = {url: jobright, id: 'fixture', tab: {id: tabId, windowId}, frameId: 0};
      return new Promise(resolve => dispatch({type: 'offerpath-scrape-progress', runId: token, running: false, completed,
        ...(completed ? {message: 'Collection finished.'} : {message: 'The JobRight jobs list did not load.', retryable: true})}, sender, resolve));
    };
    assert.equal(alarms.size, 1, 'a long-running scan must not be interrupted by a scheduled reload');
    await finishCollection();
    assert.equal((await scrape({action: 'scrape-state'})).result.running, true);
    assert.equal((await scrape({action: 'scrape-settings', settings: {minimumMatchScore: 80, refreshMinutes: 7}})).ok, true);
    const [name, {when}] = [...alarms].find(([, options]) => options.when);
    assert.ok(when - Date.now() > 290_000 && when - Date.now() <= 300_000);
    chrome.alarms.onAlarm.emit({name, scheduledTime: when});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reloaded, [{id: 10, options: {bypassCache: true}}]);
    const refreshedTab = {id: 10, windowId: 42, url: jobright};
    chrome.tabs.onUpdated.emit(10, {status: 'loading'}, refreshedTab);
    chrome.tabs.onUpdated.emit(10, {status: 'complete'}, refreshedTab);
    await new Promise(resolve => setImmediate(resolve));
    const resumed = sent.filter(message => message.type === 'offerpath-scrape-start').at(-1);
    assert.notEqual(resumed.runId, runId);
    assert.equal(resumed.minimumMatchScore, 80);
    assert.equal(alarms.has(name), false);
    await finishCollection();
    assert.ok(alarms.get(name).when - Date.now() > 410_000 && alarms.get(name).when - Date.now() <= 420_000);
    assert.deepEqual(resumed.savedJobIds, ['example-123']);
    assert.equal((await collect(runId)).ok, false);
    assert.equal((await scrape({action: 'scrape-stop'})).ok, true);
    assert.equal((await collect(resumed.runId)).ok, false);
    assert.equal(alarms.has(name), false);
    chrome.alarms.onAlarm.emit({name, scheduledTime: when});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reloaded.length, 1);

    chrome.tabs.query = async () => [{id: 10, windowId: 42, url: jobright}];
    assert.equal((await scrape({action: 'scrape-start'})).ok, true);
    await finishCollection();
    const reloadWhen = alarms.get(name).when;
    const session = chrome.storage.session;
    const save = session.set;
    let refreshWriting, releaseRefresh;
    const startWrite = new Promise(resolve => { refreshWriting = resolve; });
    const finishWrite = new Promise(resolve => { releaseRefresh = resolve; });
    session.set = async updates => {
      const collector = updates.offerPathCollector?.[42];
      if (collector?.phase === 'refreshing' && collector.running) {
        refreshWriting();
        await finishWrite;
      }
      return save(updates);
    };
    chrome.alarms.onAlarm.emit({name, scheduledTime: reloadWhen});
    await startWrite;
    const stopping = scrape({action: 'scrape-stop'});
    await new Promise(resolve => setImmediate(resolve));
    releaseRefresh();
    assert.equal((await stopping).ok, true);
    assert.equal((await scrape({action: 'scrape-state'})).result.running, false);
    assert.equal(alarms.has(name), false);
    assert.equal(reloaded.length, 1);
    session.set = save;

    const reload = chrome.tabs.reload;
    chrome.tabs.reload = async () => { throw new Error('Network unavailable'); };
    assert.equal((await scrape({action: 'scrape-start'})).ok, true);
    await finishCollection();
    chrome.alarms.onAlarm.emit({name, scheduledTime: alarms.get(name).when});
    await new Promise(resolve => setImmediate(resolve));
    const retry = (await scrape({action: 'scrape-state'})).result;
    assert.equal(retry.running, true);
    assert.match(retry.message, /retry/i);
    assert.ok(alarms.get(name).when > Date.now());
    chrome.tabs.reload = reload;
    chrome.alarms.onAlarm.emit({name, scheduledTime: alarms.get(name).when});
    await new Promise(resolve => setImmediate(resolve));
    chrome.tabs.onUpdated.emit(10, {status: 'loading'}, refreshedTab);
    chrome.tabs.onUpdated.emit(10, {status: 'complete'}, refreshedTab);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await scrape({action: 'scrape-state'})).result.phase, 'collecting');
    await finishCollection(42, 10, false);
    assert.equal((await scrape({action: 'scrape-state'})).result.phase, 'retrying');
    assert.equal((await scrape({action: 'scrape-stop'})).ok, true);

    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    assert.equal((await scrape({action: 'scrape-start'})).ok, true);
    const started = sent.filter(message => message.type === 'offerpath-scrape-start').at(-1);
    chrome.tabs.onUpdated.emit(10, {status: 'loading'}, refreshedTab);
    chrome.tabs.onUpdated.emit(10, {status: 'complete'}, refreshedTab);
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(sent.filter(message => message.type === 'offerpath-scrape-start').at(-1).runId, started.runId);
    const beforeSoak = reloaded.length;
    for (let cycle = 0; cycle < 16; cycle++) {
      assert.equal(alarms.has(name), false);
      await finishCollection();
      const due = alarms.get(name).when;
      assert.equal(due, clock + 420_000);
      clock = due;
      if (cycle === 0) {
        alarms.delete(name);
        chrome.alarms.onAlarm.emit({name: 'autobid-workspace-update', scheduledTime: clock});
      } else chrome.alarms.onAlarm.emit({name, scheduledTime: due});
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reloaded.length, beforeSoak + cycle + 1);
      assert.deepEqual(reloaded.at(-1), {id: 10, options: {bypassCache: true}});
      chrome.tabs.onUpdated.emit(10, {status: 'loading'}, refreshedTab);
      chrome.tabs.onUpdated.emit(10, {status: 'complete'}, refreshedTab);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal((await scrape({action: 'scrape-state'})).result.phase, 'collecting');
    }
    assert.equal((await scrape({action: 'scrape-stop'})).ok, true);
    assert.equal(alarms.has(name), false);
    boundApplicant = fixtureBound;
    assert.equal((await scrape({action: 'scrape-start', applicant: fixtureBound})).ok, true);
    let activeRun = sent.at(-1).runId;
    chrome.tabs.onUpdated.emit(10, {status: 'loading'}, refreshedTab);
    chrome.tabs.onUpdated.emit(10, {status: 'complete'}, refreshedTab);
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(sent.at(-1).runId, activeRun);
    assert.equal((await collect(sent.at(-1).runId)).ok, true);
    assert.equal(captures.at(-1).applicant, fixtureBound);
    assert.equal(captures.at(-1).scope, 'fixture-scope');
    assert.equal((await scrape({action: 'scrape-state', applicant: fixtureOther})).result.applicant, fixtureBound);
    assert.equal((await scrape({action: 'scrape-send', applicant: fixtureBound, jobIds: ['example-123']})).result.duplicates, 1);

    const complexUnbound = await scrape({action: 'scrape-send', applicant: fixtureBound, category: 'complex', jobIds: ['example-123']});
    assert.equal(complexUnbound.ok, false);
    assert.match(complexUnbound.error, /No queue is paired/);
    boundComplexApplicant = fixtureBound;
    const complexSend = await scrape({action: 'scrape-send', applicant: fixtureBound, category: 'complex', jobIds: ['example-123']});
    assert.equal(complexSend.ok, true, complexSend.error);
    assert.equal(complexSend.result.duplicates, 1);
    assert.deepEqual(platformOps.filter(op => op.op === 'platform-retry').at(-1),
      {op: 'platform-retry', scope: 'fixture-complex-scope', category: 'complex'});
    assert.equal(platformOps.filter(op => op.op === 'platform-sync').at(-1).scope, 'fixture-complex-scope');

    const ashby = 'https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application';
    const beforePaste = platformOps.length;
    const pastedWhilePaired = await preview({action: 'enqueue', mode: 'single', applicant: fixtureBound,
      links: [`${ashby}?jr_id=tracking`, `Example\tEngineer\t${board}`]});
    assert.equal(pastedWhilePaired.ok, true, pastedWhilePaired.error);
    const manualJobs = (await preview({action: 'list'})).result.filter(job => job.applicant === fixtureBound);
    assert.deepEqual(manualJobs.map(job => [job.canonical, job.company, job.title, job.status, job.platform]), [
      [ashby, undefined, undefined, 'waiting', undefined],
      [board, 'Example', 'Engineer', 'waiting', undefined],
    ]);
    assert.deepEqual(admissions, []);
    assert.equal(platformOps.length, beforePaste);
    assert.deepEqual([...sharedByApplicant.get(fixtureBound).keys()], [ashby, board], 'waiting links publish when saved');

    platformChanges = [{queueItemId: 'sheet-only', revision: 1, status: 'queued',
      applyUrl: 'https://job-boards.greenhouse.io/example/jobs/999', role: 'Sheet job', company: 'Example'}];
    assert.equal((await preview({action: 'sync-scraped-jobs', applicant: fixtureBound})).ok, true);
    assert.deepEqual((await preview({action: 'list'})).result.filter(job => job.applicant === fixtureBound).map(job => job.canonical),
      [ashby, board]);
    assert.deepEqual([...sharedByApplicant.get(fixtureBound)?.keys() ?? []], [ashby, board]);

    await chrome.storage.session.set({'offerPathBrowserRole:45': 'apply'});
    assert.equal((await preview({action: 'sync-scraped-jobs', applicant: fixtureOther, windowId: 45})).ok, true);
    assert.deepEqual((await preview({action: 'list', windowId: 45})).result, []);
    const refreshedQueue = await preview({action: 'list', applicant: fixtureBound, windowId: 45, syncWaiting: true});
    assert.equal(refreshedQueue.ok, true, refreshedQueue.error);
    assert.deepEqual(refreshedQueue.result.map(job => [job.canonical, job.applicant, job.source]),
      [[ashby, fixtureBound, 'shared'], [board, fixtureBound, 'shared']]);

    let openedManualUrl;
    chrome.tabs.create = async ({url}) => {
      openedManualUrl = url;
      throw new Error('Fixture stopped before loading the form');
    };
    const prepared = await preview({action: 'enqueue', mode: 'single', applicant: fixtureBound, windowId: 45,
      start: true, links: [`${ashby}?jr_id=tracking`]});
    assert.equal(prepared.ok, true, prepared.error);
    assert.equal(prepared.result.started, true, JSON.stringify(prepared.result));
    for (let i=0;i<100 && !openedManualUrl;i++) await new Promise(resolve => setTimeout(resolve,5));
    assert.equal(openedManualUrl, `${ashby}?jr_id=tracking`);
    assert.equal((await scrape({action: 'scrape-stop'})).ok, true);

    await chrome.storage.session.set({'offerPathBrowserRole:44': 'scrape'});
    const getTab = chrome.tabs.get;
    chrome.tabs.query = async ({windowId}) => [{id: windowId === 44 ? 14 : 10, windowId, url: jobright}];
    chrome.tabs.get = async id => id === 14 ? {id, windowId: 44, url: jobright, status: 'complete'} : getTab(id);
    assert.equal((await scrape({action: 'scrape-start'})).ok, true);
    assert.equal((await scrape({action: 'scrape-start', windowId: 44})).ok, true);
    await finishCollection();
    await finishCollection(44, 14);
    const beforeParallel = reloaded.length;
    clock = alarms.get(name).when;
    chrome.alarms.onAlarm.emit({name, scheduledTime: clock});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reloaded.slice(beforeParallel).map(({id}) => id).sort((a, b) => a - b), [10, 14]);
    assert.equal((await scrape({action: 'scrape-stop'})).ok, true);
    assert.equal((await scrape({action: 'scrape-stop', windowId: 44})).ok, true);

    // The alarm resumes a saved backlog even after restarting the Scrape window's collection state.
    await chrome.storage.session.set({offerPathCollector: {}});
    applicants = [{name: fixtureBound}];
    inbox = [{id: 'complex-job', applyUrl: 'https://careers.example.com/job/1', category: 'checking'}];
    chrome.tabs.create = async () => { throw new Error('Page unavailable'); };
    const wake = async () => {
      chrome.alarms.onAlarm.emit({name: 'autobid-workspace-update', scheduledTime: clock});
      await new Promise(resolve => setImmediate(resolve));
    };
    await wake();
    assert.equal(inbox[0].category, 'complex');
    assert.equal(complexPending, 0);

    // A failing One-page sync leaves Complex uploads able to reach their own scope.
    complexPending = 1; // An explicitly sent job is waiting for the scheduled sync.
    failOnePageSync = true;
    const warn = t.mock.method(console, 'warn', () => {});
    const beforeWake = platformOps.length;
    await wake();
    assert.deepEqual(platformOps.slice(beforeWake).filter(op => op.op === 'platform-sync').map(op => op.scope).sort(),
      ['fixture-complex-scope', 'fixture-scope']);
    assert.equal(complexPending, 0);
    assert.equal(warn.mock.callCount(), 1);

    chrome.tabs.query = async () => [{id: 10, windowId: 42, url: jobright}];
    chrome.tabs.get = async id => ({id, windowId: 42, url: jobright, status: 'complete'});
    const timers = [];
    const setTimer = globalThis.setTimeout;
    const clockTimer = t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
      if (delay > 14_900 && delay <= 15_000 || delay > 29_900 && delay <= 30_000) {
        timers.push({callback, delay});
        return undefined;
      }
      return setTimer(callback, delay, ...args);
    });
    for (const refreshMinutes of [0.25, 0.5]) {
      await scrape({action: 'scrape-settings', settings: {minimumMatchScore: 80, refreshMinutes}});
      assert.equal((await scrape({action: 'scrape-start'})).ok, true);
      await finishCollection();
      const next = (await scrape({action: 'scrape-state'})).result;
      const interval = refreshMinutes * 60_000;
      assert.equal(next.phase, 'waiting');
      assert.equal(alarms.get(name).when, next.refreshAt);
      const {callback, delay} = timers.pop();
      assert.ok(delay > interval - 100 && delay <= interval);
      const reloadCount = reloaded.length;
      callback();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reloaded.length, reloadCount + 1, 'the timer reloads without waiting for the alarm');
      chrome.alarms.onAlarm.emit({name, scheduledTime: next.refreshAt});
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reloaded.length, reloadCount + 1, 'the fallback alarm cannot reload twice');
      assert.equal((await scrape({action: 'scrape-stop'})).ok, true);
    }
    clockTimer.mock.restore();
  } finally {
    port.disconnect();
    delete globalThis.chrome;
  }
});
