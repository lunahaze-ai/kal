import {localInbox} from './scrape-settings.mjs';
import {scanCafeResults} from './cafe-scroll.mjs';
import {renderPosting} from './cafe-render.mjs';
import {createRetryScheduler, retryAlarm} from './cafe-retry.mjs';
import {createCafe} from './cafe-session.mjs';
import {cafeHosts, isCafe, destination as cafeDestination} from './hiringcafe.mjs';
import {importReporter} from './queue-import.mjs';
import {applyWorkspaceUpdate, hostName, startDownload} from './update.mjs';
import {loadClaudeUsage} from './drafting-usage.mjs';
import {createSheetBridge} from './sheet-bridge.mjs';
import * as pilot from './offerpath.mjs';
import {applyPageAnswer, canReadJobForm, correctAnswer, fillJob, goToAnswer, hasOpenDashboard, history, inspectAnswer, nativeHealthKey, onNativeHealth,
  openDashboard, openJob, prepareJob, readPageEdits, releaseDashboardTab, send, showPageEditActions, submitJob, verifyJob,
  watchManualSubmission} from './browser.mjs';
import {canonicalPostingUrl, greenhouseEmbedUrl} from './form.mjs';
import {inspectEmbeddedApplication} from './embedded-application.mjs';
import {forgetInspectionTab, reapInspectionTabs} from './inspection-tabs.mjs';
import {autoCapacity, createJobQueue, hasPendingAutoReceipt, hasPendingManualReceipt, preparationProgressKey} from './queue.mjs';
import {bytePages, createQueueStorage} from './queue-storage.mjs';
import {classifyScrapedLink} from './scrape-classifier.mjs';
import {defaultScrapeSettings, validScrapeSettings} from './scrape-settings.mjs';
import {createScrapeWorkflow, isJobrightUrl, needsScrapeClassification} from './scrape-workflow.mjs';

const updateAlarm = 'autobid-workspace-update';
const scrapeRefreshAlarm = 'autobid-jobright-refresh';
const scrapeSettingsKey = 'offerPathScrapeSettings';
const minute = 60_000;
const collectorLease = 75_000;
const submissionKey = windowId => `offerPathSubmitPermission:${windowId}`;
async function submissionPermission(windowId, applicant) {
  const key = submissionKey(windowId);
  const permission = (await chrome.storage.session.get(key))[key];
  if (!permission || permission.applicant !== applicant || !permission.scope) return null;
  const binding = 'pilot:'+applicant;
  const sync = (await chrome.storage.session.get(binding))[binding];
  return sync?.[0] === permission.scope && sync?.[1] === permission.stamp ? permission : null;
}
const roleKey = 'offerPathBrowserRole';
const collectorKey = 'offerPathCollector';
const jobrightPatterns = ['https://jobright.ai/*', 'https://*.jobright.ai/*'];
let progressWrite = Promise.resolve();
onNativeHealth(health => {
  chrome.storage.session.set({[nativeHealthKey]: health}).catch(error =>
    console.warn('OfferPath Bid could not publish companion health:', error.message));
});
const previewUrl = chrome.runtime.getURL('preview.html');
const scrapeUrl = chrome.runtime.getURL('scrape.html');
const panelUrl = sender => sender.url?.split(/[?#]/, 1)[0];
const isPreviewSender = sender => panelUrl(sender) === previewUrl;

// Each Chrome profile running OfferPath Bid keeps its own queue in the shared companion database.
const browserKey = 'offerPathBrowserId';
const browserScoped = new Set(['queue-load', 'queue-patch', 'queue-clear-applicant', 'queue-dispatch-pending', 'queue-elsewhere', 'shared-sync', 'shared-claim',
  'scrape-handoff-list', 'scrape-handoff-ack', 'platform-sync', 'platform-ack', 'platform-claim', 'platform-dispatch', 'platform-outcome']);
let browserIdentity;

function browserId() {
  browserIdentity ??= (async () => {
    const saved = (await chrome.storage.local.get(browserKey))[browserKey];
    if (typeof saved === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(saved)) return saved;
    const created = crypto.randomUUID();
    await chrome.storage.local.set({[browserKey]: created});
    return created;
  })().catch(error => {
    browserIdentity = undefined;
    throw error;
  });
  return browserIdentity;
}

let clearRevision = 0;
pilot.useCompanion(queueRequest);
const sheetBridge = createSheetBridge(queueRequest, syncSharedQueue);
const sharedSyncs = new Map();
function syncSharedQueue(windowId, applicant) {
  const key = JSON.stringify([windowId, applicant]);
  if (sharedSyncs.has(key)) return sharedSyncs.get(key);
  const started = clearRevision;
  const current = () => started === clearRevision;
  const task = (async () => {
    const waiting = await queue.sharedWaiting(windowId, applicant);
    const [first, ...rest] = bytePages(waiting);
    for (const page of rest) {
      if (!current()) return;
      const {taken = []} = await queueRequest('shared-sync', {applicant, paged: true, includePull: false,
        publish: [], waiting: page});
      if (current() && taken.length) await queue.dropTaken(windowId, applicant, taken);
    }
    let after = 0;
    do {
      if (!current()) return;
      const {pull = [], taken = [], nextAfter, queueRevision} = await queueRequest('shared-sync', {applicant, paged: true, after,
        publish: [], waiting: after === 0 ? first : []});
      await queue.refreshQueue(queueRevision);
      if (nextAfter != null && (!Number.isSafeInteger(nextAfter) || nextAfter <= after)) {
        throw new Error('The shared queue returned an invalid page.');
      }
      if (taken.length && current()) await queue.dropTaken(windowId, applicant, taken);
      if (pull.length && current() && !roleChanges.has(windowId) && await role(windowId) === 'apply') {
        await queue.importShared(windowId, pull, applicant, current);
      }
      after = nextAfter;
    } while (after != null);
  })().finally(() => sharedSyncs.delete(key));
  sharedSyncs.set(key, task);
  return task;
}

async function queueRequest(operation, payload = {}) {
  const scoped = browserScoped.has(operation) ? {browser: await browserId()} : {};
  const reply = await send({operation, ...payload, ...scoped});
  if (!reply.ok) throw Object.assign(new Error(reply.error), {code: reply.code});
  return reply;
}

async function platformStatus(applicant, category = 'one-page') {
  if (applicant === localInbox) return {bound: false, state: 'unbound'};
  const status = await queueRequest('platform-status', {applicant, category});
  if (status.bound === false && status.state === 'unbound' || status.bound === true && status.scope) return status;
  throw new Error('The companion could not confirm this applicant’s queue binding.');
}

function platformIdentity(job) {
  const {scope, queueItemId, attemptId} = job.platform;
  return {applicant: job.applicant, scope, queueItemId, ...(attemptId && {attemptId})};
}

const synchronizing = new Map();
function syncPlatform(applicant, scope, windowId) {
  if (synchronizing.has(scope)) {
    const existing = synchronizing.get(scope);
    if (Number.isInteger(windowId)) existing.windows.add(windowId);
    return existing.task;
  }
  const entry = {windows: new Set(Number.isInteger(windowId) ? [windowId] : [])};
  entry.task = (async () => {
    let result;
    for (let page = 0; page < 3; ++page) {
      result = await queueRequest('platform-sync', {applicant, scope, limit: 50});
      let applied = false;
      if (result.jobs?.length) {
        for (const id of entry.windows) {
          if (roleChanges.has(id) || await role(id) !== 'apply') continue;
          const items = await queue.mergePlatform(id, applicant, scope, result.jobs, {importWaiting: false});
          if (items.length) await queueRequest('platform-ack', {applicant, scope, items});
          applied = true;
          break;
        }
      }
      if (!result.hasMore || result.state !== 'ready' || result.jobs?.length && !applied) break;
    }
    return result;
  })().finally(() => synchronizing.delete(scope));
  synchronizing.set(scope, entry);
  return entry.task;
}

const queueStorage = createQueueStorage({
  request: queueRequest,
  session: chrome.storage.session,
  restore: async (job, cached, browserSession) => {
    const sameWindowSession = job.windowId == null || job.windowSession === browserSession || !job.windowSession && cached;
    if (cached && sameWindowSession) return {job: {...job, preview: cached.preview, result: cached.result}};
    const pendingAuto = hasPendingAutoReceipt(job);
    const pendingManual = hasPendingManualReceipt(job);
    const restart = ['ready', 'filled', 'reading', 'filling', 'opening'].includes(job.status) && !cached;
    const keepTab = sameWindowSession && job.tabId != null && (pendingAuto || pendingManual || job.waitingForForm || restart);
    const tab = keepTab ? await chrome.tabs.get(job.tabId).catch(() => null) : null;
    const boundTab = tab?.windowId === job.windowId && (pendingAuto || pendingManual || canonicalPostingUrl(tab?.url) === job.canonical);
    if (boundTab && !restart) return {job};
    const lostManualTab = job.status === 'manual-submitting';
    if (sameWindowSession && !restart && !lostManualTab && job.tabId == null) return {job};
    return {write: true, job: {...job, tabId: boundTab ? job.tabId : null, ...(!sameWindowSession && {windowId: null, windowSession: null}),
      ...(!sameWindowSession && job.mode === 'auto' && {run: 'stopped', runId: null}),
      ...(lostManualTab && {status: 'uncertain', manualReceiptPending: true,
        message: 'The original tab is unavailable. Check the employer’s confirmation.'}),
      ...(restart && {status: 'attention', result: null, message: 'Chrome interrupted this job. Select Retry to read the form again.'})}};
  },
});
const queue = createJobQueue({
  ...queueStorage,
  open: async job => { await pilot.authorize(job,queueRequest); return openJob(job); },
  prepare: async (job,...rest) => { await pilot.authorize(job,queueRequest); return prepareJob(job,...rest); },
  fill: async (preview,job,...rest) => { await pilot.authorize(job,queueRequest); return fillJob(preview,job,...rest); }, inspectAnswer, correctAnswer, readPageEdits, showPageEditActions, applyPageAnswer,
  history: async (job, action, extra) => {
    if (job.platform?.attemptId && ['Resolve', 'Reconcile', 'RecordReceipt'].includes(action)) {
      const evidence = action === 'RecordReceipt' || extra?.outcome === 'submitted' ? 'browser_confirmation' : 'ambiguous_dispatch';
      return history(job, action, {...extra, platform: {...platformIdentity(job), browser: await browserId(), evidence}});
    }
    return history(job, action, extra);
  }, submit: async (job,...rest) => { await pilot.authorize(job,queueRequest); return submitJob(job,...rest); },
  checkScope: async job => {
    await pilot.authorize(job,queueRequest);
    if (job.platform && (await platformStatus(job.applicant)).scope !== job.platform.scope) {
      throw new Error('Use this applicant’s admitted parent queue item before opening the application.');
    }
  },
  platformClaim: (job, action, operationId) => queueRequest('platform-claim',
    {...platformIdentity(job), action, operationId, mode: job.mode}),
  platformDispatch: async job => (await queueRequest('platform-dispatch', platformIdentity(job))).granted === true,
  platformOutcome: (job, outcome, evidence) => queueRequest('platform-outcome', {...platformIdentity(job), outcome, evidence}),
  elsewhere: async job => (await queueRequest('queue-elsewhere', {applicant: job.applicant, canonical: job.canonical})).active,
  cancel: id => queueRequest('cancel-request', {request_id: id}),
  claim: async job => (await queueRequest('shared-claim', {applicant: job.applicant, canonical: job.canonical, url: job.url})).claimed,
  verify: async (job,...rest) => {
    const result = await verifyJob(job,...rest);
    await pilot.receipt(job,result).catch(() => console.warn('Check verification manually.'));
    return result;
  }, formAvailable: canReadJobForm, watchManual: watchManualSubmission,
  canAutoSubmit: async job => Boolean(job.runId) && !roleChanges.has(job.windowId) && await role(job.windowId) === 'apply'
    && (await submissionPermission(job.windowId, job.applicant))?.id === job.runId,
  onPreparationProgress: progress => {
    progressWrite = progressWrite.then(() => chrome.storage.session.set({[preparationProgressKey]: progress})).catch(error =>
      console.warn('OfferPath Bid could not publish preparation progress:', error.message));
  },
});
function createInbox(binding = {}) {
  return createScrapeWorkflow({
  retryStorage: chrome.storage.session,
  retryKey: `offerPathScrapeRetries:${JSON.stringify([binding.applicant ?? '', binding.scope ?? ''])}`,
  request: (operation, payload) => queueRequest(operation, {...payload, ...binding}),
  classify: async (url, options) => {
    if (await role(options?.windowId) !== 'scrape') throw new Error('Classification continues in the Scrape window.');
    return classifyScrapedLink(url, options);
  },
  onLinkedInExcluded: async (windowId, id) => {
    const state = await collectorState(windowId);
    if (!['collecting', 'waiting'].includes(state.phase) || state.applicant !== binding.applicant
        || (state.scope ?? null) !== (binding.scope ?? null) || !Number.isInteger(state.tabId)
        || await role(windowId) !== 'scrape') return;
    const target = state.documentId ? {documentId: state.documentId} : {frameId: 0};
    await chrome.tabs.sendMessage(state.tabId, {type: 'offerpath-scrape-excluded', runId: state.runId, id}, target).catch(() => {});
  },
  lookupHistory: async job => (await history(job, 'Lookup')).record,
  importJobs: async (windowId, ...args) => {
    await requireApply(windowId);
    return queue.importScraped(windowId, ...args);
  },
  });
}
const scrape = createInbox();
const scopedInboxes = new Map();
function inboxFor({applicant, scope} = {}) {
  if (!scope && !applicant) return scrape;
  const key = scope || `local:${applicant}`;
  if (!scopedInboxes.has(key)) scopedInboxes.set(key, createInbox({applicant, ...(scope && {scope})}));
  return scopedInboxes.get(key);
}
let collectorWrites = Promise.resolve();
const roleChanges = new Set();
const permissionWrites = new Map();
let checking;

const windowRoleKey = id => roleKey + ':' + id;
const normalWindows = () => chrome.windows.getAll({windowTypes: ['normal']});

async function profileRole() {
  return (await chrome.storage.local.get(roleKey))[roleKey];
}

async function role(windowId) {
  const key = windowRoleKey(windowId);
  return (await chrome.storage.session.get(key))[key];
}

async function panelRole(windowId) {
  const key = windowRoleKey(windowId);
  const assigned = (await chrome.storage.session.get(key))[key];
  if (assigned) return assigned;
  const preferred = await profileRole();
  const [activeTab] = await chrome.tabs.query({windowId, active: true});
  const cafePage = isCafe(activeTab?.url) && (await cafe.config()).enabled;
  if (!preferred && !cafePage) return preferred;
  const confirmed = await role(windowId);
  if (confirmed) return confirmed;
  const initial = cafePage || isJobrightUrl(activeTab?.url) ? 'scrape' : canonicalPostingUrl(activeTab?.url) ? 'apply' : preferred;
  await chrome.storage.session.set({[key]: initial});
  return initial;
}

async function requireApply(windowId) {
  if (roleChanges.has(windowId) || await role(windowId) !== 'apply') {
    throw new Error('Switch this Chrome window to Apply to use the application queue.');
  }
}

async function allCollectors() {
  return (await chrome.storage.session.get(collectorKey))[collectorKey] ?? {};
}
async function collectorState(windowId) {
  const all = await allCollectors();
  if (windowId !== undefined) return all[windowId] ?? {running: false, message: ''};
  return Object.values(all).find(s => s.running) ?? {running: false, message: ''};
}

async function readScrapeSettings() {
  const saved = (await chrome.storage.local.get(scrapeSettingsKey))[scrapeSettingsKey];
  const settings = saved?.refreshMinutes === 15 ? {...saved, refreshMinutes: 10} : saved;
  return validScrapeSettings(settings) ? settings : defaultScrapeSettings;
}

function isJobrightJobsPage(url) {
  if (!isJobrightUrl(url)) return false;
  const {pathname, hash} = new URL(url);
  return /^\/jobs(?:\/|$)/.test(pathname) || /^#!?\/jobs\/info\/[\w-]{1,128}(?:[/?]|$)/.test(hash);
}

function isJobrightBoard(url) {
  if (!isJobrightUrl(url)) return false;
  const {pathname, hash} = new URL(url);
  return /^\/jobs(?:\/|$)/.test(pathname) && !/^\/jobs\/info(?:\/|$)/.test(pathname)
    && !/^#!?\/jobs\/info(?:\/|$)/.test(hash);
}
const boardAddress = url => isJobrightBoard(url) ? url.split('#')[0] : '';
const refreshTime = state => state.running ? state.refreshAt : undefined;
let shortRefreshTimer;

async function setRefreshAlarms(all) {
  clearTimeout(shortRefreshTimer);
  const earliest = Object.values(all).filter(s => s.running && s.refreshAt)
    .reduce((min, s) => Math.min(min, s.refreshAt), Infinity);
  const shortRefreshAt = Object.values(all)
    .filter(s => s.running && s.phase === 'waiting' && s.refreshAt && s.refreshInterval < minute)
    .reduce((min, s) => Math.min(min, s.refreshAt), Infinity);
  // Keep a Chrome alarm as a fallback if the worker or its timer is suspended.
  if (shortRefreshAt < Infinity) {
    shortRefreshTimer = setTimeout(() => refreshCollector({scheduledTime: shortRefreshAt}).catch(console.error),
      Math.max(0, shortRefreshAt - Date.now()));
  }
  try {
    if (earliest < Infinity) await chrome.alarms.create(scrapeRefreshAlarm, {when: earliest});
    else await chrome.alarms.clear(scrapeRefreshAlarm);
  } catch (error) {
    console.warn('OfferPath Bid could not update the JobRight refresh alarm:', error.message);
  }
}

function updateCollector(action, windowId) {
  const task = collectorWrites.then(async () => {
    const all = await allCollectors();
    const current = windowId !== undefined ? (all[windowId] ?? {running: false, message: ''}) : (Object.values(all).find(s => s.running) ?? {running: false, message: ''});
    const next = await action(current);
    if (next !== current) {
      const wid = windowId ?? next.windowId ?? current.windowId;
      const updated = {...all};
      if (wid !== undefined) {
        if (!next.running && !next.message) delete updated[wid];
        else updated[wid] = next;
      }
      await chrome.storage.session.set({[collectorKey]: updated});
      if (refreshTime(current) !== refreshTime(next)) await setRefreshAlarms(updated);
    }
    return next;
  });
  collectorWrites = task.catch(() => {});
  return task;
}

function ownsCollector(state, sender, runId) {
  return state.running && state.phase === 'collecting' && state.runId === runId && state.tabId === sender.tab?.id && state.windowId === sender.tab?.windowId
    && (!state.documentId || state.documentId === sender.documentId);
}

function classifyPending(windowId, binding) {
  inboxFor(binding).classifyPending(windowId).catch(error => console.warn('OfferPath Bid could not check collected links:', error.message));
}

async function startCollector(windowId, limit, applicant) {
  if (typeof applicant !== 'string' || !applicant.trim()) throw new Error('Select an applicant before collecting.');
  const binding = await platformStatus(applicant);
  const tabs = await chrome.tabs.query({windowId, url: jobrightPatterns});
  const eligible = tabs.filter(candidate => Number.isInteger(candidate.id) && isJobrightJobsPage(candidate.url));
  const tab = eligible.find(candidate => candidate.active) ?? eligible[0];
  if (!tab) {
    throw new Error('Open a JobRight jobs page in this Chrome window first.');
  }
  const settings = await readScrapeSettings();
  const runId = crypto.randomUUID();
  const active = await updateCollector(state => {
    if (roleChanges.has(windowId) || state.running) throw new Error('JobRight collection is already running in this window or the browser role is changing.');
    return {running: true, phase: 'collecting', leaseUntil: Date.now() + collectorLease, applicant, scope: binding.scope ?? null,
      tabId: tab.id, windowId, runId, contentRunId: runId, limit, boardUrl: tab.url,
      refreshInterval: !limit && isJobrightBoard(tab.url) ? settings.refreshMinutes * minute : null, refreshAt: null,
      message: 'Starting JobRight collection…'};
  }, windowId);
  await dispatchCollector(active, settings);
}

function retryRefresh(state, message) {
  const failures = Math.min((state.refreshFailures ?? 0) + 1, 4);
  if (failures === 4) return {...state, running: false, message: message + ' Start collection again to retry.'};
  const delay = Math.min(2 ** (failures - 1), 5);
  return {...state, phase: 'retrying', refreshFailures: failures, refreshAt: Date.now() + delay * minute,
    message: message + ' Retrying in ' + delay + (delay === 1 ? ' minute.' : ' minutes.')};
}

async function dispatchCollector({tabId, windowId, runId, limit, applicant, scope}, {minimumMatchScore}, afterRefresh = false) {
  try {
    const savedJobIds = (await inboxFor({applicant, scope}).listJobs()).filter(job => job.applyUrl && job.category !== 'checking').map(job => job.id);
    const current = await collectorState(windowId);
    if (!current.running || current.runId !== runId) return;
    const frame = await chrome.webNavigation?.getFrame?.({tabId, frameId: 0}).catch(() => null);
    const documentId = frame?.documentId;
    const target = documentId ? {documentId} : {frameId: 0};
    if (documentId) {
      const bound = await updateCollector(state => state.running && state.runId === runId ? {...state, documentId} : state, windowId);
      if (!bound.running || bound.runId !== runId) return;
    }
    const command = {type: 'offerpath-scrape-start', runId, limit, savedJobIds, minimumMatchScore};
    let reply;
    try {
      reply = await chrome.tabs.sendMessage(tabId, command, target);
    } catch {
      const latest = await collectorState(windowId);
      if (!latest.running || latest.runId !== runId) return;
      await chrome.scripting.executeScript({target: {tabId, ...(documentId && {documentIds: [documentId]})}, files: ['scrape-collector.js']});
      const injected = await collectorState(windowId);
      if (!injected.running || injected.runId !== runId) return;
      reply = await chrome.tabs.sendMessage(tabId, command, target);
    }
    if (!reply?.ok) throw new Error(reply?.error || 'Open the JobRight jobs board or a job detail page.');
    const started = await collectorState(windowId);
    if (!started.running || started.runId !== runId) {
      await chrome.tabs.sendMessage(tabId, {type: 'offerpath-scrape-stop', runId}, target).catch(error =>
        console.warn('OfferPath Bid could not cancel a stale collector:', error.message));
      return;
    }
    classifyPending(windowId, {applicant, scope});
  } catch (error) {
    await updateCollector(state => !state.running || state.runId !== runId ? state
      : afterRefresh ? retryRefresh(state, 'Could not resume collection after refreshing JobRight.')
        : {...state, running: false, message: error.message}, windowId);
    if (!afterRefresh) throw error;
  }
}

async function resumeRefreshedCollector(tabId, tab) {
  await collectorWrites;
  const all = await allCollectors();
  const before = Object.values(all).find(s => s.running && s.phase === 'refreshing' && s.tabId === tabId);
  if (!before) return;
  const validTab = tab?.windowId === before.windowId && isJobrightBoard(tab.url) && await role(before.windowId) === 'scrape'
    && boardAddress(tab.url) === boardAddress(before.boardUrl);
  const settings = await readScrapeSettings();
  const resumedId = crypto.randomUUID();
  const next = await updateCollector(state => {
    if (!state.running || state.runId !== before.runId || state.phase !== 'refreshing') return state;
    if (!validTab) return {...state, running: false, message: 'Open the JobRight jobs board to resume collection.'};
    return {...state, runId: resumedId, contentRunId: resumedId, previousMetrics:state.metrics, documentId: null, phase: 'collecting',
      leaseUntil: Date.now() + collectorLease, boardUrl: tab.url,
      refreshInterval: settings.refreshMinutes * minute, refreshAt: null,
      message: 'Checking the refreshed JobRight jobs board…'};
  }, before.windowId);
  if (next.runId === resumedId) await dispatchCollector(next, settings, true);
}

async function refreshCollector({scheduledTime}) {
  const due = Math.max(Date.now(), scheduledTime);
  const active = Object.values(await allCollectors()).filter(state => state.running && state.refreshAt && due >= state.refreshAt);
  await Promise.all(active.map(state => refreshWindow(state).catch(error =>
    console.warn('OfferPath Bid could not refresh a JobRight window:', error.message))));
}

async function refreshWindow(active) {
  const tab = await chrome.tabs.get(active.tabId).catch(() => null);
  const validTab = tab?.windowId === active.windowId && isJobrightUrl(tab.url) && await role(active.windowId) === 'scrape';
  if (validTab && active.phase === 'refreshing' && tab.status === 'complete') {
    return resumeRefreshedCollector(active.tabId, tab);
  }
  const refreshId = crypto.randomUUID();
  const next = await updateCollector(state => {
    if (!state.running || state.runId !== active.runId || state.refreshAt !== active.refreshAt) return state;
    if (!validTab) return {...state, running: false, message: 'The JobRight tab is no longer available.'};
    if (state.phase === 'refreshing') return retryRefresh(state, 'JobRight is taking longer than expected to load.');
    if (!isJobrightBoard(tab.url)) {
      return {...state, refreshAt: Date.now() + minute, message: 'Waiting for the JobRight jobs board to become available.'};
    }
    if (boardAddress(tab.url) !== boardAddress(state.boardUrl)) {
      return {...state, running: false, message: 'The JobRight board changed. Start collecting on this board to continue.'};
    }
    return {...state, runId: refreshId, phase: 'refreshing', refreshAt: Date.now() + minute,
      message: 'Refreshing the JobRight jobs board…'};
  }, active.windowId);
  if (next.runId !== refreshId) return;
  await collectorWrites;
  const latest = await collectorState(active.windowId);
  if (!latest.running || latest.runId !== refreshId) return;
  try {
    await chrome.tabs.reload(next.tabId, {bypassCache: true});
  } catch {
    await updateCollector(state => state.running && state.runId === refreshId
      ? retryRefresh(state, 'JobRight could not be refreshed.') : state, active.windowId);
  }
}

async function stopCollector(windowId, message = 'Collection stopped.') {
  let stopped;
  await updateCollector(state => {
    if (!state.running || state.windowId !== windowId) return state;
    stopped = state;
    return {...state, running: false, message};
  }, windowId);
  if (stopped) {
    const runId = stopped.contentRunId ?? stopped.runId;
    const target = stopped.documentId ? {documentId: stopped.documentId} : {frameId: 0};
    try {
      const reply = await chrome.tabs.sendMessage(stopped.tabId, {type: 'offerpath-scrape-stop', runId}, target);
      if (!reply?.ok) throw new Error('The collector did not acknowledge Stop.');
    } catch (error) {
      console.warn('OfferPath Bid fenced a collector without a Stop acknowledgement:', error.message);
    }
  }
}

async function recoverCollectors() {
  for (const state of Object.values(await allCollectors())) {
    if (!state.running || state.phase !== 'collecting' || state.leaseUntil > Date.now()
      || state.refreshAt && state.refreshAt <= Date.now()) continue;
    try {
      const target = state.documentId ? {documentId: state.documentId} : {frameId: 0};
      const status = await chrome.tabs.sendMessage(state.tabId, {type: 'offerpath-scrape-status', runId: state.runId}, target);
      if (status?.ok && (status.running || status.final)) {
        await updateCollector(current => current.runId === state.runId && current.running
          ? applyCollectorProgress(current, status.final ?? {running: true, heartbeat: true}) : current, state.windowId);
        continue;
      }
    } catch (error) {
      console.warn('OfferPath Bid lost contact with a collector:', error.message);
    }
    await updateCollector(current => current.runId === state.runId && current.running && !(current.leaseUntil > Date.now())
      ? {...current, running: false, message: 'JobRight collection was interrupted. Start collection again.'} : current, state.windowId);
  }
}

function applyCollectorProgress(state, update) {
  const keys=['added','duplicates','filtered','failed','unresolved'];
  if (update.metrics && keys.every(k=>Number.isSafeInteger(update.metrics[k]) && update.metrics[k]>=0)) {
    state={...state,metrics:Object.fromEntries(keys.map(k=>[k,(state.previousMetrics?.[k]||0)+update.metrics[k]]))};
  }
  if (update.heartbeat) return state.phase === 'collecting' ? {...state, leaseUntil: Date.now() + collectorLease} : state;
  const detail = typeof update.message === 'string' ? update.message.slice(0, 220) : '';
  if (!update.running && state.refreshInterval && update.retryable === true) return retryRefresh(state, detail);
  const waiting = Boolean(state.refreshInterval && update.completed === true);
  return {...state, running: waiting || update.running === true, phase: waiting ? 'waiting' : state.phase,
    refreshAt: waiting ? Date.now() + state.refreshInterval : state.refreshAt,
    leaseUntil: Date.now() + collectorLease, refreshFailures: waiting ? 0 : state.refreshFailures,
    message: waiting ? [detail, 'Waiting for the next JobRight refresh.'].filter(Boolean).join(' ') : detail};
}

async function receiveCollector(message, sender) {
  const {runId} = message;
  const senderWindowId = sender.tab.windowId;
  if (await role(senderWindowId) !== 'scrape') throw new Error('This browser window uses Apply.');
  if (message.type === 'offerpath-scrape-job') {
    const state = await collectorState(senderWindowId);
    if (!ownsCollector(state, sender, runId)) throw new Error('This collection was stopped.');
    const {job} = await queueRequest('scrape-upsert', {job: message.job, applicant: state.applicant, ...(state.scope && {scope: state.scope})});
    if (!job || job.reason === 'linkedin-excluded') return {excluded: 'linkedin', stored: Boolean(job)};
    inboxFor(state).noteInboxChange();
    if (needsScrapeClassification(job)) classifyPending(state.windowId, state);
    // The classifier can still discover an opaque redirect to LinkedIn.
    return {savedApplyUrl: job.applyUrl};
  } else {
    let accepted = false;
    await updateCollector(state => {
      if (!ownsCollector(state, sender, runId)) return state;
      accepted = true;
      return applyCollectorProgress(state, message);
    }, senderWindowId);
    return {accepted};
  }
}

async function switchBrowserRole(windowId, next) {
  if (!['apply', 'scrape'].includes(next)) throw new Error('Choose Apply or Scrape.');
  if (roleChanges.has(windowId)) throw new Error('The browser role is already changing.');
  roleChanges.add(windowId);
  try {
    const current = await role(windowId);
    if (current === 'apply' && current !== next && await queue.busy(windowId)) {
      throw new Error('Finish the current application or switch to Single before switching to Scrape.');
    }
    const collector = await collectorState(windowId);
    if (next === 'apply' && (collector.running || await cafe.running(windowId))) {
      throw new Error('Stop collecting before switching to Apply.');
    }
    if (!await profileRole() || (await normalWindows()).length === 1) {
      await chrome.storage.local.set({[roleKey]: next});
    }
    if (next === 'scrape') await chrome.storage.session.remove(submissionKey(windowId));
    await chrome.storage.session.set({[windowRoleKey(windowId)]: next});
  } finally {
    roleChanges.delete(windowId);
  }
}

async function handleScrape(message) {
  const {windowId} = message;
  if (!Number.isInteger(windowId)) throw new Error('OfferPath Bid could not identify the browser window.');
  if (message.action === 'browser-role') return panelRole(windowId);
  if (message.action === 'scrape-switch-role') return switchBrowserRole(windowId, message.role);
  if (await role(windowId) !== 'scrape' || roleChanges.has(windowId)) throw new Error('Switch this Chrome window to Scrape first.');
  if (message.action === 'scrape-sheets') return sheetBridge.run(message.applicant,message.command,message.params);
  if (message.action === 'scrape-cafe') {
    const {command, applicant, id} = message;
    if (command === 'review') {
      const scope = (await platformStatus(applicant)).scope ?? null;
      return queueRequest('scrape-cafe', {applicant, scope, discovery: {action: 'review', offset: message.offset}});
    }
    if (command === 'configure') {
      await cafe.configure(message.prefs, message.enabled);
      await retries.stop(!message.enabled || message.prefs.retrySaved === false);
      if (message.enabled && message.prefs.retrySaved !== false) retries.tick().catch(cafeFailure);
    }
    else if (command === 'start') {
      if ((await collectorState(windowId)).running) throw new Error('Stop JobRight collection first.');
      if (applicant !== localInbox && !(await queueRequest('applicants')).applicants.some(p => p.name === applicant)
          && !(await pilot.directory()).some(p => p.alias === applicant))
        throw new Error('Select an existing applicant.');
      await sheetBridge.run(applicant).catch(()=>{});
      await cafe.start(windowId, applicant);
    } else if (command === 'stop') await cafe.stop(windowId, id);
    else if (command === 'manual') await cafe.manual(windowId, id);
    else throw new Error('Unknown capture action.');
    return cafe.state(windowId);
  }
  if (message.action === 'scrape-settings') {
    if (message.settings === undefined) return readScrapeSettings();
    if (!validScrapeSettings(message.settings)) throw new Error('Enter a match score from 0 to 100 and choose a supported refresh interval.');
    const {minimumMatchScore, refreshMinutes} = message.settings;
    const settings = {minimumMatchScore, refreshMinutes};
    await chrome.storage.local.set({[scrapeSettingsKey]: settings});
    return settings;
  }
  if (message.action === 'scrape-state') {
    const state = await collectorState(windowId);
    const here = state.windowId === windowId;
    const discovery = await cafe.state(windowId).catch(() => null);
    const applicant = state.running ? state.applicant : discovery?.run?.active ? discovery.run.applicant : message.applicant;
    const unavailable = error => ({state: 'unavailable', error: error.message});
    const [binding, complexBinding] = applicant ? await Promise.all([
      platformStatus(applicant).catch(unavailable), platformStatus(applicant, 'complex').catch(unavailable),
    ]) : [{}, {bound: false}];
    if (discovery && applicant && (binding.bound || binding.state === 'unbound')) {
      discovery.retry = await retries.status(applicant, binding.scope ?? null).catch(() => null);
    }
    const scope = here && state.running ? state.scope : binding.scope;
    const identity = {applicant, scope};
    const workflow = inboxFor(identity);
    const inbox = binding.state === 'unavailable' ? {jobsError: binding.error}
      : await workflow.panelInbox(message.revision).catch(error => ({jobsError: error.message}));
    if (!workflow.busy() && inbox.jobs?.some(needsScrapeClassification)) classifyPending(windowId, identity);
    return {...inbox, discovery, applicant, metrics:here && applicant===state.applicant ? state.metrics??null : null, platform: binding, complexPlatform: complexBinding, running: here && state.running,
      phase: here && state.running ? state.phase : '', message: here ? state.message : '',
      refreshAt: here && state.running ? state.refreshAt : null};
  }
  if (message.action === 'scrape-start') {
    if (await cafe.running(windowId)) throw new Error('Stop HiringCafe capture first.');
    const limit = Number.isInteger(message.limit) && message.limit > 0 ? message.limit : 0;
    await sheetBridge.run(message.applicant).catch(()=>{});
    return startCollector(windowId, limit, message.applicant);
  }
  if (message.action === 'scrape-stop') return stopCollector(windowId);
  if (message.action === 'scrape-applicants') {
    const local = (await queueRequest('applicants')).applicants;
    const managed = await pilot.sync(queueRequest).catch(() => []);
    return [...local,...managed];
  }
  if (message.action === 'scrape-clear') {
    const binding = message.applicant && await platformStatus(message.applicant);
    if (!message.applicant || binding?.state === 'unavailable') throw new Error(binding?.error || 'Choose an applicant.');
    const identity = binding?.bound ? {applicant: message.applicant, scope: binding.scope} : {applicant: message.applicant};
    const result = await queueRequest('scrape-clear', {category: message.category, belowScore: message.belowScore, ...identity});
    inboxFor(identity).noteInboxChange({immediate: true});
    return result;
  }
  if (message.action === 'scrape-send') {
    if (message.applicant === localInbox) throw new Error('Use Copy links for the local inbox.');
    const category = message.category ?? 'one-page';
    if (!['one-page', 'complex'].includes(category)) throw new Error('Choose a job category to send.');
    const categoryBinding = await platformStatus(message.applicant, category);
    if (!categoryBinding.bound) {
      if (category === 'one-page') {
        return queueRequest('scrape-handoff-add', {applicant: message.applicant, jobIds: message.jobIds});
      }
      throw new Error("No queue is paired for this applicant's complex jobs yet.");
    }
    const result = await queueRequest('platform-retry', {applicant: message.applicant, scope: categoryBinding.scope,
      jobIds: message.jobIds, category});
    // Staging is durable. A network problem here should leave the staged jobs for scheduled sync.
    syncPlatform(message.applicant, categoryBinding.scope).catch(error =>
      console.warn(`OfferPath Bid could not sync ${category} jobs:`, error.message));
    return {...result, platform: true};
  }
  throw new Error('Unknown Scrape action.');
}

async function companionBusy() {
  if (roleChanges.size || scrape.busy() || [...scopedInboxes.values()].some(inbox => inbox.busy())
      || synchronizing.size || Object.values(await allCollectors()).some(s => s.running) || hasOpenDashboard()) return true;
  for (const {id} of await normalWindows()) {
    if (await cafe.running(id) || await role(id) === 'apply' && await queue.busy(id)) return true;
  }
  return false;
}

function checkForUpdate() {
  if (!checking) {
    checking = companionBusy().then(busy => {
      return busy ? 'in-use' : applyWorkspaceUpdate(chrome.runtime, companionBusy);
    }).then(result => {
      if (result === 'in-use') {
        // Let other Chrome profiles on this Windows account defer a staged upgrade.
        const id = crypto.randomUUID();
        return chrome.runtime.sendNativeMessage(hostName, {operation:'extension-version', busy:true, message_id:id})
          .then(reply=>startDownload(chrome.runtime,reply,id));
      }
    }).catch(error => console.warn('OfferPath Bid could not check for an update:', error.message))
      .finally(() => { checking = undefined; });
  }
  return checking;
}

let waking;
function wake() {
  waking ??= runWake().finally(() => { waking = undefined; });
  return waking;
}

async function runWake() {
  sheetBridge.retry().catch(()=>{});
  await reapInspectionTabs().catch(error => console.warn('OfferPath Bid could not clean up inspection tabs:', error.message));
  await recoverCollectors().catch(error => console.warn('OfferPath Bid could not recover JobRight collection:', error.message));
  const collectors = await allCollectors();
  let applyWindow;
  let scrapeWindow;
  for (const {id} of await normalWindows()) {
    if (roleChanges.has(id)) continue;
    const assigned = await role(id);
    if (assigned === 'scrape') {
      scrapeWindow ??= id;
      const collector = collectors[id];
      if (collector?.applicant && !inboxFor(collector).busy()) classifyPending(id, collector);
    } else if (assigned === 'apply') {
      applyWindow ??= id;
    }
  }
  await queue.checkReceipts().catch(error =>
    console.warn('OfferPath Bid could not reconcile pending receipts:', error.message));
  if (applyWindow != null) await queue.list(applyWindow).catch(error =>
    console.warn('OfferPath Bid could not resume the application queue:', error.message));
  if (scrapeWindow != null && !scrape.busy() && !Object.values(collectors).some(state => state.running)) {
    classifyPending(scrapeWindow, {});
  }
  const {applicants} = await queueRequest('applicants');
  if (applicants.length) {
    const key = 'offerPathSyncApplicant';
    const last = (await chrome.storage.local.get(key))[key];
    const applicant = applicants[(applicants.findIndex(person => person.name === last) + 1) % applicants.length].name;
    await chrome.storage.local.set({[key]: applicant});
    const syncShared = applyWindow != null ? syncSharedQueue(applyWindow, applicant).catch(error =>
      console.warn('OfferPath Bid could not sync the shared queue:', error.message)) : undefined;
    await Promise.all([syncShared, ...['one-page', 'complex'].map(async category => {
      try {
        const binding = await platformStatus(applicant, category);
        if (category === 'one-page') {
          const identity = {applicant, scope: binding.scope};
          if (scrapeWindow != null && !inboxFor(identity).busy()) classifyPending(scrapeWindow, identity);
          if (binding.bound) await syncPlatform(applicant, binding.scope, applyWindow);
          else if (applyWindow != null) await scrape.importHandoffs(applyWindow, applicant);
        } else if (binding.bound && binding.stats?.pending > 0) {
          await syncPlatform(applicant, binding.scope);
        }
      } catch (error) {
        console.warn(`OfferPath Bid could not sync ${category} jobs:`, error.message);
      }
    })]);
  }
}


async function ensureAlarm() {
  if (!await chrome.alarms.get(updateAlarm)) {
    await chrome.alarms.create(updateAlarm, {periodInMinutes: 1});
  }
  await reconcileRefreshAlarm();
}

async function reconcileRefreshAlarm() {
  const task = collectorWrites.then(async () => setRefreshAlarms(await allCollectors()));
  collectorWrites = task.catch(() => {});
  await task;
  await refreshCollector({scheduledTime: Date.now()});
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === retryAlarm) retries.tick().catch(cafeFailure);
  if (alarm.name === updateAlarm) {
    checkForUpdate();
    retries.ensure().catch(cafeFailure);
    reconcileRefreshAlarm().catch(console.error);
    wake().catch(console.error);
  }
  if (alarm.name.startsWith('cafe-refresh:')) cafe.refreshDue(alarm.name.slice('cafe-refresh:'.length)).catch(cafeFailure);
  if (alarm.name === scrapeRefreshAlarm) refreshCollector(alarm).catch(console.error);
});
function initialize() {
  checkForUpdate();
  chrome.sidePanel.setOptions({path: 'preview.html', enabled: true}).then(wake).catch(console.error);
}
chrome.runtime.onStartup.addListener(initialize);
chrome.runtime.onInstalled.addListener(details => {
  if (details?.reason === 'install') {
    chrome.storage.local.set({offerPathDrafting: {enabled: false}}).catch(console.error);
    chrome.runtime.openOptionsPage().catch(console.error);
  }
  // Discard the pairing token saved by version 0.5.267.
  chrome.storage.local.remove('offerPathRemoteCompanion').catch(console.error);
  initialize();
});
async function checkTabReceipt(tabId, windowId, watch) {
  if (windowId == null || roleChanges.has(windowId) || await role(windowId) !== 'apply' || roleChanges.has(windowId)) return;
  await queue.checkReceipts(tabId, windowId, watch);
}
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === 'loading') cafe.interrupted(tabId).catch(cafeFailure);
  if (change.status === 'complete') cafe.loaded(tab).catch(cafeFailure);
  if (change.url) releaseDashboardTab(tabId, change.url);
  if (change.status === 'loading' || change.url) {
    updateCollector(state => {
      const leftJobright = change.url && !isJobrightUrl(change.url);
      const manualReload = change.status === 'loading' && state.phase !== 'refreshing';
      if (!state.running || state.tabId !== tabId || state.windowId !== tab.windowId || !(leftJobright || manualReload)) return state;
      const address = boardAddress(change.url ?? tab.pendingUrl ?? tab.url);
      if (!leftJobright && state.refreshInterval && address && address === boardAddress(state.boardUrl)) {
        return {...state, runId: crypto.randomUUID(), phase: 'refreshing', refreshAt: Date.now() + minute,
          message: 'Waiting for the refreshed JobRight jobs board…'};
      }
      return {...state, running: false, message: 'The JobRight tab navigated. Start collecting again to continue.'};
    }, tab.windowId).catch(console.error);
  }
  if (change.status === 'complete') resumeRefreshedCollector(tabId, tab).catch(console.error);
  if (change.status === 'complete' || change.url) {
    checkTabReceipt(tabId, tab.windowId, change.status === 'complete').catch(console.error);
  }
});
function collectorRouteChanged({tabId, frameId, url}) {
  if (frameId !== 0 || isJobrightJobsPage(url)) return;
  allCollectors().then(states => Promise.all(Object.values(states)
    .filter(state => state.running && state.tabId === tabId)
    .map(state => stopCollector(state.windowId, 'The JobRight tab left the jobs page. Start collection again to continue.'))))
    .catch(error => console.warn('OfferPath Bid could not stop collection after navigation:', error.message));
}
const jobrightNavigation = {url: [{schemes: ['https'], hostEquals: 'jobright.ai'}, {schemes: ['https'], hostSuffix: '.jobright.ai'}]};
chrome.webNavigation?.onHistoryStateUpdated?.addListener(collectorRouteChanged, jobrightNavigation);
chrome.webNavigation?.onReferenceFragmentUpdated?.addListener(collectorRouteChanged, jobrightNavigation);
function applicationRouteChanged({tabId, frameId, url}) {
  if (frameId !== 0 || !applicationReceiptHosts.includes(new URL(url).hostname)) return;
  chrome.tabs.get(tabId).catch(() => null).then(tab => checkTabReceipt(tabId, tab?.windowId, true)).catch(console.error);
}
const applicationReceiptHosts = ['job-boards.greenhouse.io', 'boards.greenhouse.io', 'jobs.ashbyhq.com', 'jobs.lever.co', 'jobs.eu.lever.co'];
const applicationNavigation = {url: applicationReceiptHosts.map(hostEquals => ({schemes: ['https'], hostEquals}))};
chrome.webNavigation?.onHistoryStateUpdated?.addListener(applicationRouteChanged, applicationNavigation);
chrome.webNavigation?.onReferenceFragmentUpdated?.addListener(applicationRouteChanged, applicationNavigation);
const cafe = createCafe({
  refresh: {
    schedule: (id, when) => chrome.alarms.create('cafe-refresh:' + id, {when}),
    clear: id => chrome.alarms.clear('cafe-refresh:' + id).catch(cafeFailure),
    tab: id => chrome.tabs.get(id),
    reload: (id, url) => url ? chrome.tabs.update(id, {url}) : chrome.tabs.reload(id, {bypassCache: true}),
  },
  launchScan: (tabId, id, url, restriction, page) => chrome.scripting.executeScript({
    target: {tabId}, func: scanCafeResults, args: [id, url, restriction || '', page || 0],
  }),
  cancelScan: (tabId, id) => chrome.tabs.sendMessage(tabId, {type: 'cafe-cancel', id}).catch(() => {}),
  session: chrome.storage.session, local: chrome.storage.local,
  activeTab: async windowId => (await chrome.tabs.query({windowId, active: true}))[0],
  binding: async applicant => (await platformStatus(applicant)).scope ?? null,
  classify: classifyScrapedLink,
  persist: async payload => {
    const result = await queueRequest('scrape-cafe', payload);
    if (result.status === 'added') inboxFor(payload).noteInboxChange({immediate: true});
    return result;
  },
});
const cafeFailure = () => console.warn('HiringCafe session unavailable.');
const retries = createRetryScheduler({
  alarms: chrome.alarms,
  storage: chrome.storage.local,
  config: cafe.config,
  tabs: () => chrome.tabs.query({url:cafeHosts.map(host => 'https://' + host + '/*')}),
  request: payload => queueRequest('scrape-cafe',payload),
  binding: async applicant => (await platformStatus(applicant)).scope ?? null,
  process: cafe.retryTarget,
  resolve: async (tab, link, signal) => {
    const [response] = await chrome.scripting.executeScript({
      target:{tabId:tab.id}, func:scanCafeResults, args:[retryAlarm,tab.url,'',0,link],
    });
    if (!response?.result) throw new Error('Posting check interrupted.');
    const info = response.result;
    if (info.blocked || info.unavailable || info.reason || cafeDestination(info.target)) return info;
    return renderPosting(tab, link, signal);
  },
  cancel: tabId => chrome.tabs.sendMessage(tabId,{type:'cafe-cancel',id:retryAlarm}).catch(()=>{}),
});
retries.ensure().catch(cafeFailure);
const cafeRoutes = {url: [...applicationReceiptHosts, ...cafeHosts,
  'klaviyo.com', 'www.klaviyo.com', 'tower-research.com', 'www.tower-research.com'].map(hostEquals => ({schemes: ['https'], hostEquals}))};
chrome.webNavigation?.onCreatedNavigationTarget?.addListener(event => {
  if (event.sourceFrameId === 0) cafe.navigation(event).catch(cafeFailure);
}, cafeRoutes);
chrome.webNavigation?.onCommitted?.addListener(event => {
  if (event.frameId === 0) cafe.navigation(event).catch(cafeFailure);
}, cafeRoutes);
chrome.webNavigation?.onCompleted?.addListener(event => {
  if (event.frameId === 0) cafe.pageLoaded(event.tabId, event.url).catch(cafeFailure);
}, {url: cafeHosts.map(hostEquals => ({schemes: ['https'], hostEquals}))});
cafe.resume().catch(cafeFailure);
chrome.tabs.onRemoved.addListener((tabId, {windowId}) => {
  cafe.closed(tabId, windowId).catch(cafeFailure);
  releaseDashboardTab(tabId);
  forgetInspectionTab(tabId);
  updateCollector(state => state.running && state.tabId === tabId && state.windowId === windowId
    ? {...state, running: false, message: 'The JobRight tab closed.'} : state, windowId).catch(console.error);
  role(windowId).then(browserRole => browserRole === 'apply' && !roleChanges.has(windowId)
    && queue.tabClosed(tabId)).catch(console.error);
});
chrome.windows.onRemoved?.addListener(windowId => {
  cafe.closed(null, windowId, true).catch(cafeFailure);
  role(windowId).then(async browserRole => {
    await chrome.storage.session.remove([windowRoleKey(windowId), submissionKey(windowId)]);
    if (browserRole === 'apply') await queue.windowClosed(windowId);
  }).catch(console.error);
  updateCollector(state => state.windowId === windowId ? {running: false, message: ''} : state, windowId).catch(console.error);
});
chrome.sidePanel.onClosed?.addListener(checkForUpdate);
ensureAlarm().catch(console.error);
chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true}).catch(console.error);

async function handle(message) {
  if (message.action === 'drafting-usage') {
    if (message.provider === 'codex') return queueRequest('drafting-usage');
    if (message.provider === 'claude') return loadClaudeUsage(chrome, {
      refresh: message.refresh === true, windowId: message.windowId,
    });
    throw new Error('Unknown usage provider.');
  }
  await requireApply(message.windowId);
  if (message.action === 'ollama-test') return queueRequest('ollama-test', {server: message.server});
  if (message.action === 'pilot-device') return pilot.device(message.command,message.expected);
  if (message.action === 'pilot-sheets') return sheetBridge.apply(message);
  if (message.action === 'pilot-verifications') return pilot.verificationStatuses(await queue.list(message.windowId));
  if (message.action === 'pilot-dashboard') return pilot.dashboard(queueRequest,message.refresh === true);
  if (message.action === 'applicants') {
    return pilot.sync(queueRequest);
  }
  if (message.action === 'open-dashboard') {
    await pilot.directory();
    const {windowId, id} = message;
    if (id == null) return openDashboard(windowId);
    if (!Number.isInteger(windowId)) throw new Error('The application is not bound to a browser window.');
    const job = (await queue.list(windowId)).find(item => item.id === id);
    if (!job?.startedAt) throw new Error('This application has no recorded attempt yet.');
    return openDashboard(windowId, {attempt: `${job.id}:${job.startedAt}`});
  }
  if (message.action === 'open-panel-window') {
    const {windowId} = message;
    if (!Number.isInteger(windowId)) throw new Error('OfferPath Bid could not identify the browser window.');
    // A side panel is pinned to its own browser window and Chrome enforces a minimum resize width on
    // it; a detached popup has neither constraint, so it carries the target window's id in its URL
    // instead (read back in preview.mjs) and otherwise behaves exactly as if it were that window's panel.
    const target = await chrome.windows.get(windowId);
    await chrome.windows.create({url: chrome.runtime.getURL(`preview.html?target=${windowId}`), type: 'popup',
      width: 340, height: target.height ?? 800, left: (target.left ?? 0) + (target.width ?? 1200) + 8, top: target.top ?? 0});
    return true;
  }
  const {action, windowId, id, applicant} = message;
  const directory = await pilot.directory();
  const allowed = new Set(directory.map(a => a.alias));
  if (applicant && !allowed.has(applicant)) throw Error('Select an OfferPath applicant.');
  if (id && !(await queue.list(windowId)).some(j => j.id === id && allowed.has(j.applicant))) throw Error('Application unavailable.');
  if (!Number.isInteger(windowId)) throw new Error('OfferPath Bid could not identify the browser window.');
  if (action === 'list') {
    await queue.claimUnboundJobs(windowId, new Set((await normalWindows()).map(window => window.id)));
    if (message.syncWaiting === true && typeof applicant === 'string' && applicant.trim()) {
      await syncSharedQueue(windowId, applicant);
    }
    return (await queue.list(windowId)).filter(j => allowed.has(j.applicant));
  }
  if (action === 'sync-scraped-jobs' && typeof applicant === 'string' && applicant.trim()) {
    const windows = await normalWindows();
    const assigned = await Promise.all(windows.map(async ({id}) => await role(id) === 'apply' ? id : null));
    await requireApply(windowId);
    await queue.rebindScrapedWaitingJobs(windowId, new Set(assigned.filter(id => id !== null)));
    const handoffs = platformStatus(applicant).then(binding => binding.bound
      ? syncPlatform(applicant, binding.scope, windowId) : scrape.importHandoffs(windowId, applicant));
    const [result] = await Promise.all([handoffs, syncSharedQueue(windowId, applicant)]);
    return result;
  }
  if (action === 'next') {
    const advance = id == null && message.advance === true
      ? {previousId: message.previousId, pauseConfirmation: message.pauseConfirmation === true} : null;
    if (id == null && !advance) await queue.checkReceipts(undefined, windowId);
    const {offerPathDrafting} = await chrome.storage.local.get('offerPathDrafting');
    return queue.openNext(windowId, applicant, 'single', id, advance, offerPathDrafting ?? {}, await submissionPermission(windowId, applicant));
  }
  if (action === 'check-receipts') return queue.checkReceipts(undefined, windowId);
  if (action === 'defer') return queue.defer(windowId, id);
  if (action === 'review-later') return queue.reviewLater(windowId, id);
  if (action === 'submission-permission') return Boolean(await submissionPermission(windowId, applicant));
  if (action === 'set-submission-permission') {
    const task = (permissionWrites.get(windowId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      let permission;
      const key = submissionKey(windowId);
      if (message.authorized === true) {
        if (typeof applicant !== 'string' || !applicant.trim()) throw new Error('Choose the applicant before enabling Auto.');
        const profile = directory.find(a => a.alias === applicant);
        const binding = 'pilot:'+applicant;
        const sync = (await chrome.storage.session.get(binding))[binding];
        if (!profile || sync?.[0] !== profile.scope || sync?.[1] !== profile.stamp)
          throw Error('Refresh the applicant in OfferPath before enabling Auto.');
        permission = {applicant, scope:profile.scope, stamp:profile.stamp, id: crypto.randomUUID(),
          parallel: autoCapacity(message.parallel)};
        await requireApply(windowId);
        await chrome.storage.session.set({[key]: permission});
      } else {
        await chrome.storage.session.remove(key);
      }
      try {
        await queue.setSubmissionPermission(windowId, applicant, permission, message.id);
      } catch (error) {
        if (permission) await chrome.storage.session.remove(key);
        throw error;
      }
      return Boolean(permission);
    });
    permissionWrites.set(windowId, task);
    try { return await task; } finally {
      if (permissionWrites.get(windowId) === task) permissionWrites.delete(windowId);
    }
  }
  if (action === 'clear') {
    const rows = await queue.list(windowId);
    return queue.clear(windowId, rows.filter(j => allowed.has(j.applicant) && message.ids?.includes(j.id)).map(j => j.id));
  }
  if (action === 'clear-applicant-queue') {
    ++clearRevision;
    try {
      return await queue.clearApplicant(applicant);
    } finally {
      ++clearRevision;
    }
  }
  if (action === 'retry') {
    const job = (await queue.list(windowId)).find(row => row.id === id);
    if (!job) throw new Error('This job is no longer in the queue.');
    const tab = job.tabId == null ? null : await chrome.tabs.get(job.tabId).catch(() => null);
    const canonical = new URL(job.canonical);
    const tabId = tab?.windowId === windowId && canonicalPostingUrl(tab.url) === job.canonical
      && (canonical.hostname === 'job-boards.greenhouse.io' || new URL(tab.url).pathname.replace(/\/$/, '') === canonical.pathname)
      ? tab.id : null;
    const {offerPathDrafting} = await chrome.storage.local.get('offerPathDrafting');
    return queue.retry(windowId, id, message.useCodex === true, tabId, offerPathDrafting, await submissionPermission(windowId, job.applicant));
  }
  if (action === 'fill') return queue.fill(windowId, id);
  if (action === 'go-to-answer') {
    const job = (await queue.list(windowId)).find(row => row.id === id);
    if (!job) throw new Error('This job is no longer in the queue.');
    return goToAnswer(job, message.fieldId);
  }
  if (action === 'inspect-answer') return queue.inspectAnswer(windowId, id, message.fieldId);
  if (action === 'correct-answer') return queue.correctAnswer(windowId, id, {...message, remember: message.remember === true});
  if (action === 'show') {
    const job = (await queue.list(windowId)).find(row => row.id === id);
    if (job?.tabId == null) throw new Error('This job has no open tab.');
    const tab = await chrome.tabs.get(job.tabId);
    const raw = new URL(tab.url || 'about:blank');
    const expected = new URL(job.canonical);
    const confirmationPath = expected.pathname.replace(/\/(?:application|apply)$/, '');
    const embedReceipt = greenhouseEmbedUrl(job.canonical, job.url)?.replace('/embed/job_app?', '/embed/job_app/confirmation?');
    const confirmation = ['submitted', 'uncertain', 'checking'].includes(job.status) && raw.origin === expected.origin
      && (raw.href === embedReceipt || raw.pathname === confirmationPath || raw.pathname.startsWith(`${confirmationPath}/`));
    if (tab.windowId !== windowId || canonicalPostingUrl(tab.url) !== job.canonical && !confirmation) {
      throw new Error('The original job tab is no longer open in this window.');
    }
    return chrome.tabs.update(job.tabId, {active: true});
  }
  if (action !== 'enqueue' || typeof message.applicant !== 'string' || !message.applicant.trim()) {
    throw new Error('Select an applicant before adding jobs.');
  }
  const report = importReporter(message.batchId, event => chrome.runtime.sendMessage(event));
  let targets;
  if (message.current) {
    const [tab] = await chrome.tabs.query({windowId, active: true});
    const embedded = tab?.id != null && !canonicalPostingUrl(tab.url) ? await inspectEmbeddedApplication(tab.id, tab.url) : {};
    const url = tab?.url ?? embedded.pageUrl;
    if (!url) throw new Error('OfferPath cannot read the active tab’s address. Paste the job link into Queue.');
    if (!canonicalPostingUrl(url) && !embedded.formUrl) {
      throw new Error('No matching Greenhouse form was found. Open the application form on the job page and try again.');
    }
    targets = [embedded.formUrl ? {url: embedded.formUrl} : {url, tabId: tab.id}];
  } else {
    targets = [];

    for (const line of (Array.isArray(message.links) ? message.links : [])) {
      if (typeof line !== 'string') continue;
      const cells = line.split('\t').map(cell => cell.trim()).filter(cell => cell);
      const urlCell = cells.find(cell => /^https?:\/\//.test(cell));
      const nonUrlCells = cells.filter(cell => cell !== urlCell);
      const [company, title] = nonUrlCells.length >= 2 ? nonUrlCells : nonUrlCells.length === 1 ? [nonUrlCells[0], ''] : ['', ''];
      const url = urlCell || cells[cells.length - 1] || line.trim();
      const target = {url, ...(company && {company: company.slice(0, 160)}), ...(title && {title: title.slice(0, 240)})};
      if (canonicalPostingUrl(url)) targets.push(target);
      else {
        report('checking', targets.length);
        const result = await classifyScrapedLink(url, {windowId});
        targets.push({...target, url: result.category === 'one-page' ? result.formUrl : url});
      }
    }
  }
  const approved = targets.flatMap(target => {
    const canonical = canonicalPostingUrl(target.url);
    if (!canonical) return [];
    const current = new URL(target.url);
    const expected = new URL(canonical);
    const onEmployerPage = greenhouseEmbedUrl(canonical) && !['job-boards.greenhouse.io', 'boards.greenhouse.io'].includes(current.hostname);
    const tabId = onEmployerPage || expected.hostname !== 'job-boards.greenhouse.io' && current.pathname.replace(/\/$/, '') !== expected.pathname
      ? null : target.tabId;
    return [{...target, tabId, canonical}];
  });
  if (!approved.length) throw new Error('Open or paste a Greenhouse, Ashby, or Lever job.');
  report('saving', targets.length);
  const {offerPathDrafting} = await chrome.storage.local.get('offerPathDrafting');
  const permission = await submissionPermission(windowId, applicant);
  if (message.speed === true) {
    if (!message.current || message.start !== true) throw new Error('Use Speed-apply on the current tab.');
    return queue.speedApply(windowId, approved[0], applicant, message.useCodex === true, message.previousId, offerPathDrafting, permission);
  }
  if (message.start === true) await queue.checkReceipts(undefined, windowId);
  const result = await queue.enqueue(windowId, approved, applicant, message.useCodex === true, message.start === true,
    'single', offerPathDrafting, false, undefined, permission);
  return {...result, skipped: targets.length - approved.length};
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === 'cafe-scan' && sender.id === chrome.runtime.id && sender.frameId === 0 &&
      sender.tab && isCafe(sender.url)) {
    cafe.scan(sender.tab, message).then(result => respond(result ?? null), () => respond(null));
    return true;
  }
  if (message?.type === 'cafe-intent' && sender.id === chrome.runtime.id && sender.frameId === 0 &&
      sender.tab && isCafe(sender.url)) {
    cafe.intent(sender.tab.id, message.at).then(() => respond(true), () => respond(false));
    return true;
  }
  if (['offerpath-scrape-job', 'offerpath-scrape-progress'].includes(message?.type)
      && sender.id === chrome.runtime.id && sender.frameId === 0 && sender.tab && isJobrightUrl(sender.url)) {
    receiveCollector(message, sender).then(result => respond({ok: true, ...result}),
      error => respond({ok: false, error: error.message, ...(error.transport && {retryable: true})}));
    return true;
  }
  if ((panelUrl(sender) === scrapeUrl && typeof message?.action === 'string' && message.action.startsWith('scrape-'))
      || (isPreviewSender(sender) && ['browser-role', 'scrape-switch-role'].includes(message?.action))) {
    handleScrape(message).then(result => respond({ok: true, result}), error => respond({ok: false, error: error.message}));
    return true;
  }
  if (message?.action === 'page-edits-observed' && sender.id === chrome.runtime.id && sender.tab && sender.frameId === 0) {
    requireApply(sender.tab.windowId).then(() => queue.pageEditsObserved(message, sender))
      .then(captured => respond({ok: true, captured}), error => respond({ok: false, error: error.message}));
    return true;
  }
  if (message?.action === 'page-answer-action' && sender.id === chrome.runtime.id && sender.tab && sender.frameId === 0) {
    requireApply(sender.tab.windowId).then(() => queue.applyPageAnswer(message, sender)).then(result => respond({ok: true, result}),
      error => {
        console.warn('OfferPath Bid could not save a page answer:', error.message);
        respond({ok: false, error: error.message});
      });
    return true;
  }
  if (message?.action === 'manual-submit-observed' && sender.id === chrome.runtime.id && sender.tab && sender.frameId === 0) {
    requireApply(sender.tab.windowId).then(() => queue.manualStarted(message.id, sender, message.receiptBaseline)).then(started => {
      respond({ok: true, started});
      if (started) queue.checkReceipts(sender.tab.id, sender.tab.windowId, true).catch(error =>
        console.warn('OfferPath Bid could not verify a manual receipt:', error.message));
    }, error => respond({ok: false, error: error.message}));
    return true;
  }
  if (!isPreviewSender(sender) || !message?.action) return false;
  handle(message).then(result => respond({ok: true, result}),
    error => respond({ok: false, error: error.message, transport: error.transport === true, retryAfter: error.retryAfter}));
  return true;
});
