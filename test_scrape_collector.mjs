import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import {readForm} from './extension/form.mjs';

const greenhouse = 'https://job-boards.greenhouse.io/example/jobs/123';
const postingId = 'abcdef12-aaaa-bbbb-cccc-0123456789ab';
const atsFixtures = [
  ['Greenhouse', 'https://boards.greenhouse.io/embed/job_app?for=example&token=123', greenhouse,
    'https://job-boards.greenhouse.io/embed/job_app?for=example&token=123'],
  ['Ashby', `https://jobs.ashbyhq.com/example/${postingId}?source=list`, `https://jobs.ashbyhq.com/example/${postingId}/application`],
  ['Lever', `https://jobs.lever.co/example/${postingId}`, `https://jobs.lever.co/example/${postingId}/apply`],
  ['Lever EU', `https://jobs.eu.lever.co/example/${postingId}`, `https://jobs.eu.lever.co/example/${postingId}/apply`],
];

async function classifier() {
  const module = await import('./extension/scrape-classifier.mjs').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return {};
  });
  assert.equal(typeof module.classifyScrapedLink, 'function', 'the extension exposes the form classifier');
  return module.classifyScrapedLink;
}

function fixtureDocument({host, submit = true, next = false, blocked = false}) {
  const element = (innerText, type = '', className = '') => ({innerText, type, className, value: '',
    getClientRects: () => [{}], closest: () => null, getAttribute: () => null,
    matches: selector => selector === `.${className}`,
  });
  const ashby = host === 'jobs.ashbyhq.com';
  const lever = host.includes('lever.co');
  const email = element('', 'email');
  const controls = [];
  if (submit) controls.push(element('Submit application', 'submit', ashby ? 'ashby-application-form-submit-button' : ''));
  if (next) controls.push(element('Continue application', 'button'));
  const form = {...element('', '', ashby ? 'ashby-application-form-container' : ''),
    id: lever ? 'application-form' : 'application',
    querySelector: selector => selector.includes('input') ? email : null,
    querySelectorAll: selector => selector.includes('button') ? controls : [],
  };
  const heading = element(blocked ? 'Verify your identity' : 'Engineer');
  return {
    title: blocked ? 'Verify your identity' : 'Engineer', forms: ashby ? [] : [form],
    querySelectorAll(selector) {
      if (selector.includes('ashby-application-form-container')) return ashby ? [form] : [];
      if (selector.includes('iframe') && blocked) return [heading];
      return [];
    },
    querySelector(selector) { return selector.includes('h1') ? heading : null; },
  };
}

async function classifyWithFixture(t, input, canonical, options = {}) {
  const classify = await classifier();
  let location = new URL(options.arrived ?? canonical);
  const opened = [], removed = [], injected = [];
  t.mock.method(globalThis, 'setTimeout', callback => { queueMicrotask(callback); });
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  globalThis.chrome = {
    tabs: {
      create: async properties => { opened.push(properties); return {id: 42, windowId: 7}; },
      get: async () => ({id: 42, windowId: 7, url: options.frames && location.href === options.arrived ? undefined : location.href, status: 'complete'}),
      update: async (id, {url}) => { assert.equal(id, 42); location = new URL(url); },
      remove: async id => removed.push(id),
    },
    webNavigation: {getAllFrames: async () => options.frames},
    scripting: {executeScript: async ({func, target, args = []}) => {
      injected.push(target);
      if (options.error) throw new Error('Cannot access the page');
      const result = func === readForm ? options.observation === false ? null : {
        fields: [{id: 'f1', type: 'email', required: true}], signatures: {f1: 'email'}, formKey: 'application',
        posting: {url: options.observedUrl ?? location.href}, ...options.observation,
      } : vm.runInNewContext(`(${func.toString()})(...args)`, {
        URL, location, document: fixtureDocument({host: location.hostname, ...options}), args,
        getComputedStyle: () => ({visibility: 'visible'}),
      });
      return [{frameId: 0, documentId: 'observed-document', result}];
    }},
  };
  const result = await classify(input, {windowId: 7});
  return {result, opened, removed, injected};
}

for (const [name, input, canonical, inspectionUrl = canonical] of atsFixtures) {
  test(`${name} is one-page only after reading the same hosted form with an explicit submit`, async t => {
    const {result, opened, removed} = await classifyWithFixture(t, input, canonical);
    assert.equal(result.category, 'one-page');
    assert.equal(result.canonical, canonical);
    assert.match(result.reason, /submit/i);
    assert.deepEqual(opened, [{url: inspectionUrl, active: false, windowId: 7}]);
    assert.deepEqual(removed, [42]);
  });
}

test('a Greenhouse board with an employer redirect is checked through its hosted form', async t => {
  const canonical = 'https://job-boards.greenhouse.io/klaviyo/jobs/123';
  const embedded = 'https://job-boards.greenhouse.io/embed/job_app?for=klaviyo&token=123';
  const {result, opened} = await classifyWithFixture(t, 'https://www.klaviyo.com/careers/jobs/123', canonical, {arrived: embedded});
  assert.equal(result.category, 'one-page');
  assert.equal(result.canonical, canonical);
  assert.deepEqual(opened, [{url: embedded, active: false, windowId: 7}]);
});

test('Tower Research is checked on its Greenhouse form', async t => {
  const canonical = 'https://job-boards.greenhouse.io/towerresearchcapital/jobs/7583213';
  const embed = 'https://job-boards.greenhouse.io/embed/job_app?for=towerresearchcapital&token=7583213';
  const {result, opened} = await classifyWithFixture(t, 'https://tower-research.com/open-positions/?gh_jid=7583213', canonical, {arrived: embed});
  assert.equal(result.category, 'one-page');
  assert.equal(result.canonical, canonical);
  assert.equal(opened[0].url, embed);
});

test('a Klaviyo application that redirects to the job board remains complex', async t => {
  const canonical = 'https://job-boards.greenhouse.io/klaviyo/jobs/78027010003';
  const {result, injected} = await classifyWithFixture(t, 'https://klaviyo.com/careers/jobs/78027010003?gh_jid=78027010003', canonical,
    {arrived: 'https://job-boards.greenhouse.io/embed/job_board?for=klaviyo&error=true'});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /no longer shows the application form/i);
  assert.deepEqual(injected, []);
});

test('unsupported and empty application links do not open a classification tab', async t => {
  const {result, opened} = await classifyWithFixture(t, 'http://employer.example/apply', greenhouse);
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /unsupported/i);
  assert.deepEqual(opened, []);
  const classify = await classifier();
  assert.match((await classify('')).reason, /missing/i);
});

test('an unlisted employer with a matching Greenhouse iframe is classified as one-page', async t => {
  const employer = 'https://employer.example/careers/engineering?gh_jid=123';
  const formUrl = 'https://job-boards.greenhouse.io/embed/job_app?for=example&token=123';
  const frames = [{frameId: 0, url: employer}, {frameId: 1, parentFrameId: 0, url: formUrl}];
  const {result, opened, removed} = await classifyWithFixture(t, employer, greenhouse, {arrived: employer, frames});
  assert.equal(result.category, 'one-page');
  assert.equal(result.canonical, greenhouse);
  assert.equal(result.formUrl, formUrl);
  assert.equal(opened[0].url, employer);
  assert.deepEqual(removed, [42]);
});

test('a Greenhouse iframe for a different job does not qualify', async t => {
  const employer = 'https://employer.example/jobs?gh_jid=123';
  const frames = [{frameId: 0, url: employer}, {frameId: 1, parentFrameId: 0,
    url: 'https://job-boards.greenhouse.io/embed/job_app?for=example&token=124'}];
  const {result, injected} = await classifyWithFixture(t, employer, greenhouse, {arrived: employer, frames});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /could not verify as one-page/i);
  assert.deepEqual(injected, []);
});

test('an employer page with two different Greenhouse applications does not select either', async t => {
  const employer = 'https://employer.example/careers/openings';
  const frames = [{frameId: 0, url: employer}, ...[123, 124].map((id, index) => ({frameId: index + 1, parentFrameId: 0,
    url: `https://job-boards.greenhouse.io/embed/job_app?for=example&token=${id}`}))];
  const {result, injected} = await classifyWithFixture(t, employer, greenhouse, {arrived: employer, frames});
  assert.equal(result.category, 'complex');
  assert.deepEqual(injected, []);
});

test('a Continue step keeps a hosted application complex', async t => {
  const {result, removed} = await classifyWithFixture(t, greenhouse, greenhouse, {next: true, submit: false});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /step/i);
  assert.deepEqual(removed, [42]);
});

test('application fields without an explicit submit remain complex', async t => {
  const {result} = await classifyWithFixture(t, greenhouse, greenhouse, {submit: false});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /submit/i);
});

test('a verification prompt keeps a hosted application complex despite a visible form', async t => {
  const {result} = await classifyWithFixture(t, greenhouse, greenhouse, {blocked: true});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /verification/i);
});

test('an employer restriction keeps a hosted application complex despite a visible form', async t => {
  const {result} = await classifyWithFixture(t, greenhouse, greenhouse, {observation: {employerProhibitsAutomation: true}});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /restricts.*automation/i);
});

test('a different destination is classified without injecting a form reader there', async t => {
  const {result, injected, removed} = await classifyWithFixture(t, greenhouse, greenhouse, {arrived: 'https://employer.example/apply'});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /redirect/i);
  assert.deepEqual(injected, []);
  assert.deepEqual(removed, [42]);
});

test('an application redirect to LinkedIn is excluded without inspecting the page', async t => {
  const {result, injected, removed} = await classifyWithFixture(t, 'https://careers.example.com/apply', greenhouse,
    {arrived: 'https://www.linkedin.com/jobs/view/123'});
  assert.deepEqual(result, {category: 'complex', reason: 'linkedin-excluded'});
  assert.deepEqual(injected, []);
  assert.deepEqual(removed, [42]);
});

test('an employer redirect to a supported hosted application is verified as one-page', async t => {
  const {result, injected, removed} = await classifyWithFixture(t, 'https://careers.example.com/apply', greenhouse);
  assert.equal(result.category, 'one-page');
  assert.equal(result.formUrl, greenhouse);
  assert.ok(injected.length > 0);
  assert.deepEqual(removed, [42]);
});

test('an employer redirect does not substitute a different Greenhouse requisition', async t => {
  const {result, injected} = await classifyWithFixture(t, 'https://careers.example.com/apply?gh_jid=456', greenhouse);
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /different Greenhouse posting/);
  assert.deepEqual(injected, []);
});

test('a mapped employer page is never inspected even when its requisition is known', async t => {
  const canonical = 'https://job-boards.greenhouse.io/klaviyo/jobs/123';
  const employer = 'https://www.klaviyo.com/careers/jobs/123';
  const {result, injected} = await classifyWithFixture(t, employer, canonical, {arrived: employer});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /redirect/i);
  assert.deepEqual(injected, []);
});

test('a same-host but different observed requisition remains complex', async t => {
  const {result, removed} = await classifyWithFixture(t, greenhouse, greenhouse, {observedUrl: greenhouse.replace('/123', '/456')});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /posting/i);
  assert.deepEqual(removed, [42]);
});

test('a failed page read preserves a reason and removes the inspection tab', async t => {
  const {result, removed} = await classifyWithFixture(t, greenhouse, greenhouse, {error: true});
  assert.equal(result.category, 'complex');
  assert.match(result.reason, /inspect/i);
  assert.deepEqual(removed, [42]);
});

const origin = 'https://www.jobright.ai';
const detailHref = id => `/jobs/info/${id}`;

function jobDetail(title, company, applyUrl) {
  return {
    body: {innerText: ''},
    querySelector(selector) {
      if (selector.includes('index_origin')) return applyUrl ? {getAttribute: () => applyUrl} : null;
      if (selector.includes('h1')) return title ? {textContent: title} : null;
      if (selector.includes('company-name')) return company ? {textContent: company} : null;
      return null;
    },
    querySelectorAll: () => [],
  };
}

function jobAnchor(id, title, company, href = detailHref(id)) {
  const card = {querySelector: selector => selector.includes('job-title') ? {textContent: title}
    : selector.includes('company') ? {textContent: company} : null};
  return {isConnected: true, href: new URL(href, origin).href, closest: () => card,
    getAttribute: key => key === 'href' ? href : null,
    click() { assert.fail('this fixture supplies a read-only detail response'); },
  };
}

async function collectorFixture({location, document, fetch, parsed = {}, delays = [],
  jobReply = message => ({ok: true, savedApplyUrl: message.job.applyUrl}), reinject = false, sessionStorage}) {
  const source = await readFile(new URL('./extension/scrape-collector.js', import.meta.url), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  let listen, finish;
  const sent = [];
  const complete = new Promise(resolve => { finish = resolve; });
  const actualWindow = {location, getComputedStyle: element => ({overflowY: element.overflowY ?? 'visible'})};
  actualWindow.top = actualWindow;
  const context = vm.createContext({
    window: actualWindow, location, document, fetch, URL, AbortController, Event, sessionStorage,
    DOMParser: class { parseFromString(html) { return parsed[html]; } },
    setTimeout: (callback, delay) => { delays.push(delay); return setTimeout(callback, delay === 4500 ? delay : 0); }, clearTimeout,
    chrome: {runtime: {onMessage: {addListener: handler => {
      assert.equal(listen, undefined, 'reinjection must not register a second collector');
      listen = handler;
    }}, sendMessage: async message => {
      sent.push(structuredClone(message));
      if (message.type === 'offerpath-scrape-progress' && message.running === false) finish();
      return message.type === 'offerpath-scrape-job' ? (typeof jobReply === 'function' ? jobReply(message) : jobReply) : {ok: true};
    }}},
  });
  vm.runInContext(source, context);
  if (reinject) vm.runInContext(source, context);
  assert.equal(typeof listen, 'function', 'the collector registers on JobRight');
  const send = message => {
    let reply;
    listen(message, {}, response => { reply = structuredClone(response); });
    return reply;
  };
  return {send, complete, sent};
}

test('a direct JobRight detail is collected on explicit start without navigating or posting', async () => {
  const document = jobDetail('Engineer', 'Example', greenhouse);
  const location = new URL(`${origin}${detailHref('j1')}?source=list`);
  const {send, complete, sent} = await collectorFixture({location, document, reinject: true,
    fetch: async () => assert.fail('the direct page already has the link')});
  assert.deepEqual(sent, []);
  assert.equal(send({type: 'offerpath-scrape-start', limit: 0, runId: 'first'}).ok, true);
  await complete;
  assert.deepEqual(sent.filter(item => item.type === 'offerpath-scrape-job'), [{type: 'offerpath-scrape-job', runId: 'first', job: {
    id: 'j1', title: 'Engineer', company: 'Example', applyUrl: greenhouse, sourceUrl: `${origin}${detailHref('j1')}`,
  }}]);
  assert.equal(sent.at(-1).collected, 1);
});

test('a LinkedIn application on a JobRight detail is captured and then excluded', async () => {
  const document = jobDetail('Engineer', 'Example', 'https://uk.linkedin.com/jobs/view/123');
  const {send, complete, sent} = await collectorFixture({location: new URL(origin + detailHref('j1')), document,
    fetch: async () => assert.fail('the direct page already has the link'),
    jobReply: () => ({ok: true, stored: true, excluded: 'linkedin'})});
  send({type: 'offerpath-scrape-start', limit: 1});
  await complete;
  assert.deepEqual(sent.find(message => message.type === 'offerpath-scrape-job').job, {
    id: 'j1', title: 'Engineer', company: 'Example', applyUrl: 'https://uk.linkedin.com/jobs/view/123',
    sourceUrl: `${origin}${detailHref('j1')}`,
  });
  assert.equal(sent.at(-1).collected, 0);
  assert.match(sent.at(-1).message, /1 LinkedIn job recorded and excluded/);
});

test('a JobRight subdomain yields a canonical source and metadata accepted by storage', async () => {
  const location = new URL(`https://app.jobright.ai${detailHref('j1')}`);
  const document = jobDetail(`Engineer\u200b ${'x'.repeat(301)}`, 'Example', greenhouse);
  const {send, complete, sent} = await collectorFixture({location, document,
    fetch: async () => assert.fail('the detail already has the link')});
  send({type: 'offerpath-scrape-start', limit: 1});
  await complete;
  const {job} = sent.find(item => item.type === 'offerpath-scrape-job');
  assert.equal(job.sourceUrl, 'https://jobright.ai/jobs/info/j1');
  assert.equal(job.title, `Engineer ${'x'.repeat(291)}`);
});

test('virtual-list collection advances through distinct mounted cards and respects the limit', async () => {
  const anchors = [jobAnchor('j1', 'Engineer', 'Example'), jobAnchor('j2', 'Designer', 'Example'), jobAnchor('j3', 'Writer', 'Example')];
  const list = {scrollTop: 0, clientHeight: 100, scrollHeight: 260, querySelectorAll() {
    return this.scrollTop === 0 ? [anchors[0], anchors[0], jobAnchor('fake', 'Fake', 'Fake', 'https://other.example/jobs/info/fake')]
      : this.scrollTop < 160 ? [anchors[0], anchors[1]] : [anchors[1], anchors[2]];
  }};
  const main = {querySelector: () => list};
  const document = {...jobDetail(), querySelector: selector => selector.includes('jobs-page-main-content') ? main : null};
  const location = new URL(`${origin}/jobs/recommend`);
  const fetched = [];
  const fetch = async (url, options) => {
    const id = new URL(url).pathname.split('/').at(-1);
    fetched.push(id);
    assert.equal(options.method ?? 'GET', 'GET');
    return {ok: true, url, text: async () => id};
  };
  const {send, complete, sent} = await collectorFixture({location, document, fetch,
    parsed: {j1: jobDetail('', '', greenhouse), j2: jobDetail('', '', greenhouse.replace('/123', '/456'))}});
  assert.equal(send({type: 'offerpath-scrape-start', limit: 2}).ok, true);
  await complete;
  assert.deepEqual(fetched, ['j1', 'j2']);
  assert.deepEqual(sent.filter(item => item.type === 'offerpath-scrape-job').map(item => [item.job.id, item.job.title]),
    [['j1', 'Engineer'], ['j2', 'Designer']]);
});

test('a first page of saved jobs advances the outer scroll pane to reach new jobs', async () => {
  const previous = jobAnchor('saved', 'Saved job', 'Example');
  const next = jobAnchor('new', 'New job', 'Example');
  const pane = {scrollTop: 25, clientHeight: 100, scrollHeight: 200, overflowY: 'auto'};
  const list = {scrollTop: 0, clientHeight: 200, scrollHeight: 200, parentElement: pane,
    querySelector: () => previous, querySelectorAll: () => pane.scrollTop === 0 ? [previous] : [previous, next]};
  previous.parentElement = list;
  const document = {...jobDetail(), querySelector: selector =>
    selector.includes('jobs-page-main-content') ? {querySelector: () => list} : null};
  const {send, complete, sent} = await collectorFixture({location: new URL(origin + '/jobs/recommend'), document,
    fetch: async url => ({ok: true, url, text: async () => 'detail'}),
    parsed: {detail: jobDetail('New job', 'Example', greenhouse)}});
  send({type: 'offerpath-scrape-start', savedJobIds: ['saved'], limit: 1});
  await complete;
  assert.deepEqual(sent.filter(message => message.job).map(message => message.job.id), ['new']);
  assert.match(sent.at(-1).message, /1 already saved for this applicant/);
});

test('JobRight starts at the top and stops at the first score at the cutoff', async () => {
  const cards = [['high', '88%'], ['unknown', ''], ['equal', '75%'], ['later', '90%']].map(([id, score]) => {
    const anchor = jobAnchor(id, id, 'Example');
    const card = anchor.closest();
    const read = card.querySelector;
    card.querySelector = selector => selector.includes('percent-value') ? (score ? {textContent: score} : null)
      : selector.includes('score') || selector.includes('progressbar') ? null : read(selector);
    if (id === 'unknown') anchor.getAttribute = key => key === 'target' ? '_blank' : detailHref(id);
    return anchor;
  });
  const list = {scrollTop: 60, clientHeight: 100, scrollHeight: 200,
    querySelectorAll: () => list.scrollTop === 0 ? cards : cards.slice(-1)};
  const moves = [];
  list.getBoundingClientRect = () => ({top: 10});
  list.scrollBy = options => moves.push(options.top);
  cards.forEach((anchor, i) => {
    anchor.closest().getBoundingClientRect = () => ({top:10+i*50,height:48});
  });
  const document = {...jobDetail(),
    querySelector: selector => selector.includes('jobs-page-main-content') ? {querySelector: () => list} : null};
  const fetched = [];
  const {send, complete, sent} = await collectorFixture({location: new URL(origin + '/jobs/recommend'), document,
    fetch: async url => {
      fetched.push(url.split('/').at(-1));
      return {ok: true, url, text: async () => 'detail'};
    },
    parsed: {detail: jobDetail('Engineer', 'Example', greenhouse)},
  });
  send({type: 'offerpath-scrape-start', minimumMatchScore: 75});
  await complete;
  assert.deepEqual(fetched, ['high', 'unknown']);
  assert.deepEqual(sent.filter(message => message.type === 'offerpath-scrape-job')
    .map(({job}) => [job.id, job.matchScore]), [['high', 88]]);
  assert.deepEqual(moves, [50], 'advance by one row without hiding cards');
  assert.match(sent.at(-1).message, /Reached 75%/);
  assert.equal(sent.at(-1).completed, true);
});

test('a direct JobRight detail uses its visible match score', async () => {
  const document = jobDetail('Engineer', 'Example', greenhouse);
  const read = document.querySelector;
  document.querySelector = selector => selector.includes('percent-value') ? {textContent: '72 %'} : read(selector);
  const {send, complete, sent} = await collectorFixture({location: new URL(origin + detailHref('j1')), document,
    fetch: async () => assert.fail('the detail already has a score and link')});
  send({type: 'offerpath-scrape-start', minimumMatchScore: 75});
  await complete;
  assert.equal(sent.some(message => message.type === 'offerpath-scrape-job'), false);
});

test('a zero collection cutoff saves a low score for filtering later', async () => {
  const document = jobDetail('Engineer', 'Example', greenhouse);
  const read = document.querySelector;
  document.querySelector = selector => selector.includes('percent-value') ? {textContent: '63.5%'} : read(selector);
  const {send, complete, sent} = await collectorFixture({location: new URL(origin + detailHref('j1')), document});
  send({type: 'offerpath-scrape-start', minimumMatchScore: 0});
  await complete;
  assert.equal(sent.find(message => message.type === 'offerpath-scrape-job')?.job.matchScore, 63.5);
});

function appliedBoard({applied = false, onMark = () => {}, onOtherAction = () => {}, onHide, next, keepMenuOpen = false} = {}) {
  const anchor = jobAnchor('j1', 'Engineer', 'Example');
  const card = anchor.closest();
  let menuOpen = false;
  let hidden = false;
  const more = {isConnected: true, click() { menuOpen = !menuOpen; }, querySelector: () => null,
    getAttribute: () => null};
  card.querySelector = selector => {
    if (selector.includes('job-more-button')) return more;
    if (selector.includes('apply-button')) return {textContent: applied ? 'Already Applied' : 'Apply Now'};
    return null;
  };
  card.querySelectorAll = () => [];
  const item = (textContent, click) => ({
    textContent, click, isConnected: true, getClientRects: () => [{}],
    getAttribute: () => null, classList: {contains: () => false},
  });
  const menu = {
    getClientRects: () => menuOpen ? [{}] : [],
    querySelectorAll: () => [
      item('Not Applied', onOtherAction),
      item('Already Applied', () => { onMark(); applied = true; menuOpen = keepMenuOpen; }),
      ...(onHide ? [item('Remove From List', () => { onHide(); hidden = true; menuOpen = false; })] : []),
    ],
  };
  const list = {scrollTop: 0, clientHeight: 100, scrollHeight: 100, querySelectorAll: () => hidden ? next ? [next] : [] : [anchor]};
  const document = {...jobDetail(),
    querySelector: selector => selector.includes('jobs-page-main-content') ? {querySelector: () => list} : null,
    querySelectorAll: () => [menu],
  };
  return {document, isApplied: () => applied, menuOpen: () => menuOpen};
}

test('a saved employer link leaves JobRight unchanged and is skipped on the next pass', async () => {
  const actions = [];
  const board = appliedBoard({onMark: () => actions.push('mark'), onOtherAction: () => actions.push('wrong action'),
    keepMenuOpen: true});
  const location = new URL(origin + '/jobs/recommend');
  const first = await collectorFixture({location, document: board.document,
    fetch: async url => ({ok: true, url, text: async () => 'detail'}),
    parsed: {detail: jobDetail('Engineer', 'Example', greenhouse)},
    jobReply: message => { actions.push('saved'); return {ok: true, savedApplyUrl: message.job.applyUrl}; },
  });
  first.send({type: 'offerpath-scrape-start', limit: 1});
  await first.complete;
  assert.deepEqual(actions, ['saved']);
  assert.equal(board.isApplied(), false);
  assert.equal(board.menuOpen(), false);

  let fetched = 0;
  const refreshed = await collectorFixture({location, document: appliedBoard({applied: board.isApplied()}).document,
    fetch: async () => { fetched++; },
  });
  refreshed.send({type: 'offerpath-scrape-start', limit: 1, savedJobIds: ['j1']});
  await refreshed.complete;
  assert.equal(fetched, 0);
  assert.equal(refreshed.sent.some(message => message.type === 'offerpath-scrape-job'), false);
});

test('a job already marked as applied on JobRight is skipped', async () => {
  const board = appliedBoard({applied: true, onMark: () => assert.fail('Should not open the menu')});
  let fetched = 0;
  const location = new URL(origin + '/jobs/recommend');
  const {send, complete, sent} = await collectorFixture({location, document: board.document,
    fetch: async () => { fetched++; },
  });
  send({type: 'offerpath-scrape-start'});
  await complete;
  assert.equal(fetched, 0);
  assert.equal(board.isApplied(), true);
  assert.equal(sent.some(message => message.type === 'offerpath-scrape-job'), false);
});

test('a rejected save leaves the JobRight listing unmarked and collection continues', async () => {
  const board = appliedBoard();
  board.document.documentElement = {append() { assert.fail('A failed save must leave the card visible'); }};
  board.document.createElement = () => ({});
  const location = new URL(origin + '/jobs/recommend');
  const {send, complete, sent} = await collectorFixture({location, document: board.document,
    fetch: async url => ({ok: true, url, text: async () => 'detail'}),
    parsed: {detail: jobDetail('Engineer', 'Example', greenhouse)},
    jobReply: {ok: false, error: 'Connection lost'},
  });
  send({type: 'offerpath-scrape-start'});
  await complete;
  assert.equal(board.isApplied(), false);
  assert.match(sent.at(-1).message, /1 could not be saved and was skipped/);
});

test('a high-scoring LinkedIn card is dismissed and the next eligible job fills the collection limit', async () => {
  const actions = [];
  const next = jobAnchor('j2', 'Next role', 'Employer');
  const board = appliedBoard({next, onHide: () => actions.push('hide'), onMark: () => assert.fail('Do not mark LinkedIn applied')});
  const applyUrl = `${origin}/jobs/redirect?url=${encodeURIComponent('https://www.linkedin.com/jobs/view/123')}`;
  const {send, complete, sent} = await collectorFixture({location: new URL(origin + '/jobs/recommend'), document: board.document,
    fetch: async url => ({ok: true, url, text: async () => new URL(url).pathname.split('/').at(-1)}),
    parsed: Object.fromEntries([['j1', applyUrl, '98%'], ['j2', greenhouse, '87%']].map(([id, url, score]) => {
      const detail = jobDetail(id, 'Employer', url);
      const query = detail.querySelector;
      detail.querySelector = selector => selector.includes('percent-value') ? {textContent: score} : query(selector);
      return [id, detail];
    })),
    jobReply: ({job}) => {
      if (job.id === 'j1') {
        assert.equal(job.applyUrl, applyUrl);
        actions.push('record');
        return {ok: true, stored: true, excluded: 'linkedin'};
      }
      assert.equal(job.applyUrl, greenhouse);
      actions.push('save');
      return {ok: true};
    },
  });
  send({type: 'offerpath-scrape-start', limit: 1, minimumMatchScore: 75});
  await complete;
  assert.equal(board.isApplied(), false);
  assert.deepEqual(actions, ['record', 'hide', 'save']);
  assert.equal(sent.at(-1).collected, 1);
  assert.match(sent.at(-1).message, /1 LinkedIn job recorded and excluded/);
  assert.match(sent.at(-1).message, /1 hidden on JobRight/);
});

test('a classified LinkedIn redirect is hidden in this tab when JobRight has no dismissal control', async () => {
  const board = appliedBoard({onMark: () => assert.fail('Do not mark LinkedIn applied')});
  let style;
  board.document.createElement = () => ({});
  board.document.documentElement = {append(node) { style = node; node.isConnected = true; }};
  const saved = new Map();
  const sessionStorage = {getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value)};
  const {send, complete, sent} = await collectorFixture({location: new URL(origin + '/jobs/recommend'),
    document: board.document, sessionStorage,
    fetch: async url => ({ok: true, url, text: async () => 'detail'}),
    parsed: {detail: jobDetail('Engineer', 'Example', 'https://redirect.example/click?id=123')},
    jobReply: () => ({ok: true, stored: true, excluded: 'linkedin'}),
  });
  send({type: 'offerpath-scrape-start', limit: 1});
  await complete;
  assert.equal(board.isApplied(), false);
  assert.equal(sent.at(-1).collected, 0);
  assert.match(style.textContent, /\/jobs\/info\/j1"/);
  assert.deepEqual([...saved.values()], ['["j1"]']);
});

test('a listing is left available when storage saves only its JobRight fallback', async () => {
  const board = appliedBoard();
  board.document.documentElement = {append() { assert.fail('A missing employer link must leave the card visible'); }};
  board.document.createElement = () => ({});
  const location = new URL(origin + '/jobs/recommend');
  const {send, complete} = await collectorFixture({location, document: board.document,
    fetch: async url => ({ok: true, url, text: async () => 'detail'}),
    parsed: {detail: jobDetail('Engineer', 'Example', greenhouse)},
    jobReply: {ok: true, savedApplyUrl: ''},
  });
  send({type: 'offerpath-scrape-start', limit: 1});
  await complete;
  assert.equal(board.isApplied(), false);
});

test('a loaded JobRight detail without an external URL still yields a reviewable row', async () => {
  const document = jobDetail('Engineer', 'Example', 'https://jobright.ai/jobs/info/other');
  const location = new URL(`${origin}${detailHref('j1')}`);
  const {send, complete, sent} = await collectorFixture({location, document,
    fetch: async url => ({ok: true, url, text: async () => 'detail'}), parsed: {detail: document}});
  send({type: 'offerpath-scrape-start', limit: 1});
  await complete;
  assert.equal(sent.find(item => item.type === 'offerpath-scrape-job')?.job.applyUrl, '');
  assert.equal(sent.at(-1).collected, 1);
});

test('a JobRight drawer waits for the selected job link to replace the previous drawer', async () => {
  const jobUrl = greenhouse.replace('/123', '/456');
  const board = `${origin}/jobs/recommend`;
  const location = new URL(board);
  const anchor = jobAnchor('j2', 'Designer', 'Example');
  anchor.click = () => { location.href = `${origin}${detailHref('j2')}`; };
  const list = {scrollTop: 0, clientHeight: 100, scrollHeight: 100, querySelectorAll: () => [anchor]};
  let drawerReads = 0, closed = false;
  const document = {...jobDetail(), querySelector(selector) {
    if (selector.includes('jobs-page-main-content')) return {querySelector: () => list};
    if (selector.includes('job-detail-close-button')) return {click() { closed = true; location.href = board; }};
    if (selector.includes('index_origin')) {
      const current = location.href !== board && ++drawerReads > 1;
      return {getAttribute: () => current ? jobUrl : greenhouse};
    }
    return null;
  }};
  const {send, complete, sent} = await collectorFixture({location, document,
    fetch: async url => ({ok: true, url, text: async () => 'shell'}), parsed: {shell: jobDetail()}});
  send({type: 'offerpath-scrape-start', limit: 1});
  await complete;
  assert.equal(sent.find(item => item.type === 'offerpath-scrape-job')?.job.applyUrl, jobUrl);
  assert.equal(closed, true);
});

test('an open JobRight drawer can supply a score without losing the fetched employer link', async () => {
  const anchor = jobAnchor('j1', 'Engineer', 'Example');
  const list = {scrollTop: 0, clientHeight: 100, scrollHeight: 100, querySelectorAll: () => [anchor]};
  const drawer = jobDetail('Engineer', 'Example', '');
  const query = drawer.querySelector;
  drawer.querySelector = selector => selector.includes('percent-value') ? {textContent: '95%'} : query(selector);
  const document = {...jobDetail(), querySelector(selector) {
    if (selector.includes('jobs-page-main-content')) return {querySelector: () => list};
    if (selector.includes('jobDetailContent')) return drawer;
    return null;
  }};
  const {send, complete, sent} = await collectorFixture({location: new URL(origin + detailHref('j1')), document,
    fetch: async url => ({ok: true, url, text: async () => 'detail'}), parsed: {detail: jobDetail('', '', greenhouse)}});
  send({type: 'offerpath-scrape-start', minimumMatchScore: 75, limit: 1});
  await complete;
  assert.equal(sent.find(item => item.type === 'offerpath-scrape-job')?.job.applyUrl, greenhouse);
});

test('stop aborts an in-flight detail read and prevents later collected rows', async () => {
  const anchor = jobAnchor('j1', 'Engineer', 'Example');
  const list = {scrollTop: 0, clientHeight: 100, scrollHeight: 100, querySelectorAll: () => [anchor]};
  const document = {...jobDetail(), querySelector: selector => selector.includes('jobs-page-main-content') ? {querySelector: () => list} : null};
  const location = new URL(`${origin}/jobs/recommend`);
  let fetchStarted, aborted = false;
  const started = new Promise(resolve => { fetchStarted = resolve; });
  const fetch = async (_url, {signal}) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
    fetchStarted();
  });
  const {send, complete, sent} = await collectorFixture({location, document, fetch});
  send({type: 'offerpath-scrape-start', limit: 0, runId: 'stop-fixture'});
  await started;
  assert.equal(send({type: 'offerpath-scrape-stop', runId: 'stop-fixture'}).ok, true);
  await complete;
  assert.equal(aborted, true);
  assert.equal(sent.some(item => item.type === 'offerpath-scrape-job'), false);
  assert.match(sent.at(-1).message, /stopped/i);
});

test('JobRight spaces lookups, rests after twenty and stops on rate limits without refreshing', async () => {
  const cards = Array.from({length:22}, (_, i) => jobAnchor('j'+i, 'Engineer', 'Example'));
  const list = {scrollTop:0, clientHeight:100, scrollHeight:100, querySelectorAll:() => cards};
  let requests = 0, badge, removed = false;
  const delays = [];
  const document = {
    body:{append(node) { badge = node; }},
    createElement:() => ({style:{}, setAttribute(){}, append(dot, text){ this.status = text; },
      remove(){ removed = true; }}),
    querySelector: selector => selector.includes('jobs-page-main-content') ? {querySelector: () => list} : null,
  };
  const {send, complete, sent} = await collectorFixture({location:new URL(origin+'/jobs/recommend'), document, delays,
    parsed:{detail:jobDetail('Engineer', 'Example', greenhouse)},
    fetch:async url => ++requests === 21 ? {ok:false, status:429} : {ok:true, url, text:async () => 'detail'}});
  send({type:'offerpath-scrape-start'});
  await complete;
  assert.equal(requests, 21);
  assert.equal(delays.filter(ms => ms === 6000).length, 19);
  assert.equal(delays.filter(ms => ms === 60000).length, 1);
  assert.match(badge.status.textContent, /20 collected/);
  assert.equal(removed, true);
  assert.match(sent.at(-1).message, /access check/);
  assert.equal(sent.at(-1).completed, false);
  assert.ok(!sent.at(-1).retryable);
});

test('collection rate counts saved links and leaves empty scans blank', async()=>{
  const {captureSummary}=await import('./extension/scrape-page.mjs');
  assert.equal(captureSummary({added:0}),null);
  assert.equal(captureSummary({added:0,unresolved:2}).rate,0);
  const report=captureSummary({added:15,duplicates:2,filtered:1,unresolved:1,failed:1});
  assert.equal(report.rate,0.75);
  assert.match(report.details,/20 reviewed/);
  assert.equal(captureSummary({added:1}).rate,1);
});
