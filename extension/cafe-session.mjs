import {isJobrightUrl} from './scrape-workflow.mjs';
import {CaptureError, destination, exclusion, isCafe, preferences, publicBoardReader} from './hiringcafe.mjs';

const sessionKey = 'offerPathCafeSessions';
const configKey = 'offerPathCafeSettings';
const maxPending = 24;
const lifetime = 5000;
const statuses = {added: 'Job collected.', applied: 'Previously applied.', duplicate: 'Already collected.'};

// Serialize short state changes. Network requests and inspection tabs never hold this lock.
export function createCafe({session, local, activeTab, binding, classify, persist, launchScan, cancelScan, refresh, readBoard = publicBoardReader}) {
  let chain = Promise.resolve();
  const workers = new Map();
  function change(fn) {
    const task = chain.then(async () => {
      const sessions = (await session.get(sessionKey))[sessionKey] ?? {};
      const result = await fn(sessions);
      if (result !== false) await session.set({[sessionKey]: sessions});
      return result;
    });
    chain = task.catch(() => {});
    return task;
  }
  const config = async () => (await local.get(configKey))[configKey] ?? {enabled: true, prefs: preferences()};
  const all = async () => (await session.get(sessionKey))[sessionKey] ?? {};
  function stopRun(state) {
    if (state.refreshAt || state.reloading) refresh?.clear(state.id);
    state.refreshAt = null;
    state.reloading = false;
    if (state.scan) cancelScan?.(state.source, state.id);
    workers.get(state.id)?.controller.abort();
    workers.delete(state.id);
    Object.assign(state, {active: false, pending: [], origins: [], intents: [], message: 'Capture stopped.'});
  }
  async function stop(windowId, id) {
    await change(sessions => {
      const state = sessions[windowId];
      if (!state?.active || state.id !== id) return false;
      stopRun(state);
    });
  }
  async function configure(input, enabled) {
    const prefs = preferences(input);
    if (typeof enabled !== 'boolean') throw new Error('Invalid capture preference.');
    await change(async sessions => {
      await local.set({[configKey]: {enabled, prefs}});
      if (!enabled) Object.values(sessions).forEach(stopRun);
    });
  }
  async function start(windowId, applicant) {
    if (typeof applicant !== 'string' || !applicant.trim()) throw new Error('Select an applicant.');
    const tab = await activeTab(windowId);
    if (!isCafe(tab?.url)) throw new Error('Open HiringCafe in this window.');
    const scope = await binding(applicant);
    const run = await change(async sessions => {
      const {enabled, prefs} = await config();
      const current = await activeTab(windowId);
      if (!enabled || sessions[windowId]?.active || current?.id !== tab.id || !isCafe(current.url))
        throw new Error('Check the active HiringCafe tab and capture settings.');
      sessions[windowId] = {id: crypto.randomUUID(), provider: 'hiringcafe', active: true, windowId,
        applicant, scope, prefs: preferences(prefs), searchUrl: tab.url, pass: 1, startedAt: Date.now(), source: tab.id, origins: [tab.id], intents: [],
        scan: prefs.autoScroll ? 'Starting scan' : '', unresolved: 0,
        pending: [], added: 0, duplicates: 0, filtered: 0, failed: 0, message: 'Waiting for an employer link.'};
      return sessions[windowId];
    });
    if (run.scan) {
      try { await launchScan(tab.id, run.id, tab.url); }
      catch {
        await stop(windowId, run.id);
        throw new Error('Could not start scanning. Refresh HiringCafe and retry.');
      }
    }
  }
  function searchKey(value) {
    const url = new URL(value);
    for (const key of ['page', 'pageNumber', 'pageIndex', 'p']) url.searchParams.delete(key);
    const state = url.searchParams.get('searchState');
    if (state) {
      try {
        const filters = JSON.parse(state);
        for (const key of ['page', 'pageNumber', 'pageIndex']) delete filters[key];
        url.searchParams.set('searchState', JSON.stringify(filters));
      } catch { /* Preserve opaque filters exactly. */ }
    }
    url.searchParams.sort();
    return url.href;
  }
  async function scan(tab, data) {
    if (data.discovery) {
      const run = (await all())[tab.windowId];
      if (!run?.active || run.scanEnded || run.source !== tab.id || run.id !== data.id ||
          !isCafe(tab.url) || data.discovery.action) return;
      if (data.discovery.retry || data.discovery.blocked) {
        const {retry, blocked, retryAfter} = data.discovery;
        const result = await persist({applicant:run.applicant, scope:run.scope, discovery:{
          statusOnly: !!retry, blocked, origin:new URL(tab.url).origin, retryAfter:retryAfter || 0,
        }});
        await change(sessions => {
          const current = sessions[tab.windowId];
          if (!current?.active || current.id !== run.id) return false;
          current.retryAt = result.retryAt || null;
          current.directMode = result.restriction || '';
        });
        return result;
      }
      const {links, updates} = data.discovery;
      const normalized = updates?.map(item => {
        if (!item.target) return item;
        const target = destination(item.target)?.canonical;
        return {...item, target:target || null, reason:target ? 'resolved' : 'render_pending'};
      });
      return persist({applicant: run.applicant, scope: run.scope, discovery: {links: links || [], updates: normalized || []}});
    }
    const limits = {challenge: 'Site verification', limited: 'Rate limited', signin: 'Sign-in required', denied: 'Access denied'};
    const restricted = Object.hasOwn(limits, data.phase);
    const labels = {reading: 'Scanning results', verification: 'Results paused', done: 'Scan finished', empty: 'No links found',
      ...limits, pagination: 'Pagination paused', changed: 'Search changed', failed: 'Scan interrupted'};
    if (!Object.hasOwn(labels, data.phase)) return;
    const run = await change(sessions => {
      const current = sessions[tab.windowId];
      if (!current?.active || !current.scan || current.scanEnded || current.id !== data.id ||
          current.source !== tab.id || !isCafe(tab.url)) return false;
      if (current.turning) {
        if (data.page === current.turning && searchKey(tab.url) === searchKey(current.searchUrl)) {
          current.searchUrl = tab.url;
        } else if (data.phase !== 'pagination' && data.phase !== 'failed') return false;
        refresh?.clear(current.id);
        current.refreshAt = null;
        current.turning = null;
      }
      if (Number.isSafeInteger(data.page) && data.page > 0) {
        current.page = data.page;
        current.pages = data.pages;
        if (data.page === 1) current.firstUrl = tab.url;
      }
      if (Number.isSafeInteger(data.next) && (data.next === current.page + 1 || data.next === 1)) {
        current.turning = data.next;
        current.refreshAt = Date.now() + 60000;
        refresh?.schedule(current.id, current.refreshAt);
      }
      current.scan = current.turning ? 'Loading page ' + current.turning : restricted ? 'Direct links only' : data.phase === 'reading' && data.background
        ? 'Scanning in background' : labels[data.phase];
      if (restricted) current.directMode = data.phase;
      current.restriction = restricted ? limits[data.phase] : '';
      current.scanEnded = !restricted && !['reading', 'verification'].includes(data.phase);
      current.unresolved = (current.priorUnresolved || 0) + (current.unsupported || 0) + (Number.isSafeInteger(data.unresolved) ? data.unresolved : 0);
      if ((data.phase === 'reading' || restricted) && data.url && current.pending.length < maxPending) {
        const job = destination(data.url);
        if (job && current.completed?.includes(job.canonical)) current.skipped = (current.skipped || 0) + 1;
        else if (job) enqueue(current, job);
        else {
          current.unsupported = (current.unsupported || 0) + 1;
          current.unresolved++;
        }
        current.accepted = data.index;
      }
      if (['done', 'empty'].includes(data.phase) && refresh && current.prefs.refreshMinutes) {
        current.waiting = true;
        current.scan = 'Finishing scan';
        scheduleNext(current);
      }
      return current;
    });
    if (!run) return;
    wake(run);
    return {space: maxPending - run.pending.length, accepted: run.accepted};
  }
  function scheduleNext(run) {
    if (!run.waiting || run.pending.length || run.refreshAt) return;
    run.scan = 'Waiting to refresh';
    run.refreshAt = Date.now() + run.prefs.refreshMinutes * 60000;
    refresh.schedule(run.id, run.refreshAt);
  }
  function endRefresh(run, message) {
    refresh.clear(run.id);
    Object.assign(run, {scan: message, scanEnded: true, waiting: false, reloading: false, refreshAt: null});
  }
  function sameSearch(run, tab) {
    return tab?.id === run.source && tab.windowId === run.windowId && tab.url === run.searchUrl &&
      (!tab.pendingUrl || tab.pendingUrl === run.searchUrl);
  }
  function refreshDue(id) {
    return change(async sessions => {
      const run = Object.values(sessions).find(s => s.active && s.id === id);
      if (!run?.refreshAt) return false;
      if (Date.now() < run.refreshAt) {
        refresh.schedule(id, run.refreshAt);
        return false;
      }
      try {
        if (run.turning) {
          run.turning = null;
          return endRefresh(run, 'Pagination paused');
        }
        const tab = await refresh.tab(run.source);
        if (!sameSearch(run, tab)) return endRefresh(run, 'Search changed');
        if (run.reloading) {
          if (tab.status === 'complete') return resumePage(run, tab);
          return endRefresh(run, 'Scan interrupted');
        }
        run.refreshAt = null;
        if (run.pending.length) return;
        run.waiting = false;
        run.reloading = true;
        run.scan = 'Refreshing HiringCafe';
        run.refreshAt = Date.now() + 60000;
        refresh.schedule(id, run.refreshAt);
        const first = run.firstUrl && run.firstUrl !== run.searchUrl ? run.firstUrl : undefined;
        if (first) run.searchUrl = first;
        await refresh.reload(run.source, first);
      } catch {
        endRefresh(run, 'Scan interrupted');
      }
    });
  }
  async function resumePage(run, tab) {
    if (!sameSearch(run, tab)) return endRefresh(run, 'Search changed');
    refresh.clear(run.id);
    Object.assign(run, {reloading: false, refreshAt: null, scanEnded: false, scan: 'Starting scan',
      page: null, pages: null, priorUnresolved: 0, skipped: 0, accepted: 0, unresolved: 0, unsupported: 0, pass: run.pass + 1});
    try {
      await launchScan(run.source, run.id, run.searchUrl, run.directMode);
    } catch {
      endRefresh(run, 'Scan interrupted');
    }
  }
  function pageLoaded(tabId, url) {
    return change(async sessions => {
      const run = Object.values(sessions).find(s => s.active && s.turning && s.source === tabId);
      if (!run) return false;
      if (!isCafe(url) || searchKey(url) !== searchKey(run.searchUrl)) {
        run.turning = null;
        return endRefresh(run, 'Search changed');
      }
      try {
        run.accepted = 0;
        run.priorUnresolved = run.unresolved - (run.unsupported || 0);
        await launchScan(tabId, run.id, url, run.directMode, run.turning);
      } catch {
        run.turning = null;
        endRefresh(run, 'Pagination paused');
      }
    });
  }
  function loaded(tab) {
    return change(sessions => {
      const run = sessions[tab?.windowId];
      if (!run?.active || !run.reloading || run.source !== tab.id) return false;
      return resumePage(run, tab);
    });
  }
  function interrupted(tabId) {
    return change(sessions => {
      const run = Object.values(sessions).find(s => s.active && s.source === tabId && s.scan && !s.turning && !s.reloading && (!s.scanEnded || s.waiting));
      if (!run) return false;
      if (run.refreshAt) refresh.clear(run.id);
      run.waiting = false;
      run.refreshAt = null;
      run.scan = 'Search changed';
      run.scanEnded = true;
      cancelScan?.(tabId, run.id);
    });
  }
  async function state(windowId) {
    const [settings, sessions, tab] = await Promise.all([config(), all(), activeTab(windowId)]);
    const run = sessions[windowId];
    if (settings.enabled && run?.active && run.pending.length) wake(run);
    const {pending, intents, origins, searchUrl, firstUrl, completed, ...summary} = run ?? {};
    return {...settings, run: run ? {...summary, pending: pending.length} : null,
      onSource: isCafe(tab?.url), onJobright: isJobrightUrl(tab?.url)};
  }
  async function intent(tabId, at) {
    if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > 3000) return;
    await change(sessions => {
      const run = Object.values(sessions).find(s => s.active && s.origins.includes(tabId));
      if (!run || at < run.startedAt) return false;
      run.intents = [...run.intents.filter(i => Date.now() - i.at < lifetime), {tabId, at}].slice(-32);
    });
  }
  async function navigation({tabId, sourceTabId, url, timeStamp, transitionType}) {
    const target = destination(url);
    const related = isCafe(url);
    if (!target && !related && sourceTabId == null) return;
    const run = await change(sessions => {
      const from = sourceTabId ?? tabId;
      const state = Object.values(sessions).find(s => s.active && s.origins.includes(from));
      if (!state || timeStamp < state.startedAt) return false;
      const click = state.intents.find(i => i.tabId === from && (timeStamp == null || timeStamp >= i.at - 100) && Date.now() - i.at < lifetime);
      if (!click || transitionType && !['link', 'form_submit', 'auto_toplevel'].includes(transitionType)) return false;
      state.intents = state.intents.filter(i => i !== click);
      if (!target && !related) {
        state.message = 'Unsupported posting. Open a Greenhouse, Ashby or Lever job.';
        return;
      }
      if (!target) {
        if (!state.origins.includes(tabId) && state.origins.length < 64) state.origins.push(tabId);
        return;
      }
      return enqueue(state, target);
    });
    if (run) wake(run);
  }
  function enqueue(run, target) {
    if (run.pending.some(item => item.canonical.toLowerCase() === target.canonical.toLowerCase())) {
      run.message = 'Already checking this posting.';
    } else if (run.pending.length >= maxPending) {
      run.message = 'Capture busy. Retry this page after pending jobs finish.';
    } else {
      run.pending.push(target);
      run.message = 'Checking employer posting…';
    }
    return run;
  }
  async function manual(windowId, id) {
    const tab = await activeTab(windowId);
    const target = destination(tab?.url);
    if (!target) throw new Error('Open a Greenhouse, Ashby or Lever posting.');
    const run = await change(sessions => {
      const state = sessions[windowId];
      if (!state?.active || state.id !== id) throw new Error('Start capture on HiringCafe first.');
      return enqueue(state, target);
    });
    wake(run);
  }
  async function closed(tabId, windowId, wholeWindow = false) {
    await change(sessions => {
      if (wholeWindow) {
        if (!sessions[windowId]) return false;
        stopRun(sessions[windowId]);
        delete sessions[windowId];
        return;
      }
      const run = Object.values(sessions).find(s => s.active && s.origins.includes(tabId));
      if (!run) return false;
      if (run.source === tabId) stopRun(run);
      else run.origins = run.origins.filter(id => id !== tabId);
    });
  }
  function wake(run) {
    if (!run.active || !run.pending.length) return;
    let worker = workers.get(run.id);
    if (!worker) {
      worker = {controller: new AbortController(), read: readBoard(), busy: new Set()};
      workers.set(run.id, worker);
    }
    for (const target of run.pending) {
      if (worker.busy.size >= 2) break;
      if (worker.busy.has(target.canonical)) continue;
      worker.busy.add(target.canonical);
      processTarget(run, worker, target).then(async () => {
        worker.busy.delete(target.canonical);
        const latest = (await all())[run.windowId];
        if (latest?.active && latest.id === run.id && latest.pending.length) wake(latest);
      }).catch(() => worker.busy.delete(target.canonical));
    }
  }
  async function processTarget(run, worker, target, independent = false) {
    const {signal} = worker.controller;
    const {prefs, applicant, scope, windowId} = run;
    const save = ({retryLink, ...job}, checkOnly) => persist({applicant, scope, job, checkOnly, skipApplied: prefs.skipApplied});
    async function process() {
      const current = (await all())[windowId];
      if (!independent && (!current?.active || current.id !== run.id || !current.pending.some(item => item.canonical === target.canonical))) {
        throw new CaptureError('Capture stopped.');
      }
      signal.throwIfAborted();
      if (prefs.ats !== 'all' && target.atsProvider !== prefs.ats) return {filtered: 'Filtered by ATS.'};
      const prior = await save(target, true);
      if (prior.status !== 'eligible') return prior;
      signal.throwIfAborted();
      const job = await worker.read(target, signal);
      signal.throwIfAborted();
      if (!job.title) throw new CaptureError('Employer title unavailable. Retry this page later.');
      const filtered = exclusion(job, prefs);
      if (filtered) return {filtered};
      const result = await classify(job.applyUrl, {windowId, signal});
      signal.throwIfAborted();
      if (result.reason === 'The job or application page is unavailable.' ||
          result.reason === 'Greenhouse no longer shows the application form for this posting.')
        throw new CaptureError('Posting closed or not listed.');
      if (result.reason === 'linkedin-excluded' || result.canonical && result.canonical !== target.canonical)
        throw new CaptureError('Posting destination changed.');
      if (prefs.onePage && result.category !== 'one-page') return {filtered: 'Not a verified one-page application.'};
      if (await binding(applicant) !== scope) throw new CaptureError('Workspace changed. Restart capture.');
      const latest = (await all())[windowId];
      if (!independent && (!latest?.active || latest.id !== run.id)) throw new CaptureError('Capture stopped.');
      signal.throwIfAborted();
      return save({...job, category: result.category, reason: result.reason}, false);
    }
    let result;
    try {
      result = await process();
    } catch (error) {
      result = {error: error instanceof CaptureError ? error.message : error.name === 'TimeoutError'
        ? 'Employer request timed out.' : 'Could not load or save this posting. Retry the page.'};
    }
    if (signal.aborted) return;
    if (target.retryLink && (result.filtered || ['added','duplicate','applied'].includes(result.status))) {
      try {
        await persist({applicant, scope, discovery:{updates:[
          {link:target.retryLink, target:target.canonical, reason:'resolved'},
        ]}});
        result.recovered = true;
      } catch { /* Keep the saved link eligible without losing the actual collection result. */ }
    }
    if (independent) return result;
    await change(sessions => {
      const current = sessions[windowId];
      if (!current?.active || run.id !== current.id) return false;
      current.pending = current.pending.filter(item => item.canonical !== target.canonical);
      current.message = statuses[result.status] || result.filtered || result.error || 'Capture not confirmed.';
      const counter = result.status === 'added' ? 'added' : result.status === 'duplicate' ? 'duplicates'
        : result.filtered || result.status === 'applied' ? 'filtered' : 'failed';
      current[counter]++;
      if (result.recovered) current.recovered = (current.recovered || 0) + 1;
      if (counter !== 'failed' && current.scan) {
        current.completed ??= [];
        current.completed.push(target.canonical);
        if (current.completed.length > 3000) current.completed.shift();
      }
      scheduleNext(current);
    });
  }
  async function retryTarget(run, worker, link, url) {
    const target = destination(url);
    if (!target) return {unsupported:true};
    return processTarget(run, worker, {...target, retryLink:link}, true);
  }
  async function resume() {
    if (!(await config()).enabled) return;
    await change(sessions => {
      for (const run of Object.values(sessions)) {
        if (!run.active) continue;
        if (run.pending.length) wake(run);
        if (run.refreshAt && refresh) refresh.schedule(run.id, Math.max(Date.now(), run.refreshAt));
      }
      return false;
    });
  }
  return {retryTarget, state, start, scan, refreshDue, loaded, pageLoaded, interrupted, stop, configure, manual, closed, intent, navigation, resume, config,
    running: async windowId => !!(await all())[windowId]?.active};
}
