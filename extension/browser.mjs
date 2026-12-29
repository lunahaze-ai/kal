import {canEditAnswer, canRememberAnswer, canonicalPostingUrl, fillableAnswers, FormChangedError, formRevision, greenhouseEmbedUrl, isEducationPicker, isEmploymentMonthPicker, readForm, requestPreview,
  prefilledFields, reviewedResume} from './form.mjs';
import {hasPendingAutoReceipt, hasPendingManualReceipt} from './queue.mjs';
import {hostName} from './update.mjs';

const pending = new Map();
const dashboardTabs = new Map();
let dashboardNavigation = Promise.resolve();
let port;
let disconnectTimer;
let reconnectFailures = 0;
let reconnectAt = 0;
let health = {state: 'idle'};
let reportHealth = () => {};
export const nativeHealthKey = 'offerPathCompanionHealth';

export function onNativeHealth(listener) {
  reportHealth = listener;
}

function setHealth(state, reason) {
  if (health.state === state && health.reason === reason && health.retryAt === reconnectAt) return;
  health = {state, retryAt: reconnectAt, ...(reason && {reason})};
  reportHealth(health);
}

function nativeError(message, retryAfter = Math.max(0, reconnectAt - Date.now())) {
  return Object.assign(new Error(message), {transport: true, retryAfter});
}

function markDisconnected(reason, hadWork) {
  if (hadWork) {
    const delay = Math.min(30_000, 500 * 2 ** Math.min(reconnectFailures++, 6));
    reconnectAt = Date.now() + Math.round(delay * (0.8 + Math.random() * 0.4));
  }
  setHealth('offline', reason);
}

export function trackDashboardTab(tabId, url) {
  if (!port || !Number.isInteger(tabId)) return;
  dashboardTabs.set(tabId, url.origin);
  clearTimeout(disconnectTimer);
}

export function releaseDashboardTab(tabId, url) {
  const origin = dashboardTabs.get(tabId);
  if (!origin || url && url.startsWith(`${origin}/`)) return;
  dashboardTabs.delete(tabId);
  disconnectWhenIdle();
}

export function hasOpenDashboard() {
  return dashboardTabs.size > 0;
}

function localDashboardUrl(address) {
  let url;
  try { url = new URL(address); } catch { return null; }
  if (url?.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.username || url.password || !['/', '/attempt', '/open'].includes(url.pathname)) return null;
  return url;
}

function dashboardTabUrl(tab, previous) {
  const url = localDashboardUrl(tab.pendingUrl || tab.url);
  if (!url) return null;
  const tracked = dashboardTabs.get(tab.id) === url.origin || (previous?.id === tab.id && previous.origin === url.origin);
  return tracked || / · OfferPath Bid$/.test(tab.title ?? '') ? url : null;
}

export function openDashboard(windowId, {request = send, attempt} = {}) {
  const opened = dashboardNavigation.then(async () => {
    const {offerPathDashboardTab: previous} = await chrome.storage.local.get('offerPathDashboardTab').catch(() => ({}));
    const tabs = await chrome.tabs.query({url: 'http://127.0.0.1/*'});
    const candidates = tabs.filter(tab => dashboardTabUrl(tab, previous)).sort((a, b) =>
      Number(b.windowId === windowId) - Number(a.windowId === windowId)
      || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    const existing = candidates[0];
    if (existing && !attempt) {
      const origin = dashboardTabUrl(existing, previous).origin;
      const [health] = await chrome.scripting.executeScript({target: {tabId: existing.id},
        args: [origin], func: async expectedOrigin => {
          if (location.origin !== expectedOrigin) return false;
          const reply = await fetch('/api/dashboard-version', {cache: 'no-store', signal: AbortSignal.timeout(1500)});
          return reply.ok;
        }}).catch(() => []);
      if (health?.result === true) {
        const focused = await activateDashboard(existing);
        if (focused) {
          await rememberDashboardTab(existing.id, origin);
          return true;
        }
      }
    }
    const reply = await request({operation: 'dashboard-open', ...(attempt && {attempt, latest: true})});
    if (!reply.ok) throw new Error(reply.error);
    const url = localDashboardUrl(reply.url);
    if (url?.pathname !== '/open') {
      throw new Error('The companion returned an invalid dashboard location.');
    }
    if (existing) {
      const current = await chrome.tabs.get(existing.id).catch(() => null);
      if (current && dashboardTabUrl(current, previous)?.origin === dashboardTabUrl(existing, previous)?.origin) {
        if (await activateDashboard(current, url.href)) {
          trackDashboardTab(current.id, url);
          await rememberDashboardTab(current.id, url.origin);
          return true;
        }
      }
    }
    const tab = await chrome.tabs.create({url: url.href, ...(Number.isInteger(windowId) && {windowId})});
    trackDashboardTab(tab.id, url);
    await rememberDashboardTab(tab.id, url.origin);
    return true;
  });
  dashboardNavigation = opened.catch(() => {});
  return opened;
}

function rememberDashboardTab(id, origin) {
  return chrome.storage.local.set({offerPathDashboardTab: {id, origin}}).catch(() => {});
}

async function activateDashboard(tab, url) {
  const activated = await chrome.tabs.update(tab.id, {active: true, ...(url && {url})}).catch(() => null);
  if (!activated) return false;
  await chrome.windows.update(activated.windowId, {focused: true}).catch(() => {});
  return true;
}

function disconnectWhenIdle() {
  if (!port || pending.size || hasOpenDashboard()) return;
  clearTimeout(disconnectTimer);
  disconnectTimer = setTimeout(() => {
    const idle = port;
    port = undefined;
    idle?.disconnect();
  }, 20_000);
}

function connection() {
  if (port) return port;
  if (reconnectAt > Date.now()) throw nativeError(health.reason || 'Waiting for the local companion to reconnect.');
  let active;
  try {
    active = chrome.runtime.connectNative(hostName);
  } catch (error) {
    markDisconnected(error.message, true);
    throw nativeError(error.message);
  }
  active.onMessage.addListener(message => {
    if (active !== port) return;
    const call = pending.get(message?.message_id);
    if (!call) return;
    reconnectAt = 0;
    reconnectFailures = 0;
    setHealth('connected');
    if (message.event === 'preview-progress') {
      try { call.onProgress?.(message.stage); }
      catch (error) { console.warn('OfferPath Bid could not report companion progress:', error.message); }
      return;
    }
    if (message.event === 'preview-answer') {
      try { call.onAnswer?.(message); }
      catch (error) { console.warn('OfferPath Bid could not receive a companion update:', error.message); }
      return;
    }
    pending.delete(message.message_id);
    clearTimeout(call.timer);
    if (typeof message.ok === 'boolean') call.resolve(message);
    else call.reject(nativeError('The companion returned an invalid response.'));
    disconnectWhenIdle();
  });
  active.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message || 'Local companion disconnected.';
    if (port !== active) return;
    clearTimeout(disconnectTimer);
    markDisconnected(reason, pending.size > 0);
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(nativeError(reason));
    }
    pending.clear();
    dashboardTabs.clear();
    port = undefined;
  });
  port = active;
  return port;
}

export function send(message, onProgress, onAnswer) {
  const id = crypto.randomUUID();
  const request = {...message, message_id: id, ...(onProgress && {report_progress: true}),
    ...(onAnswer && {report_answers: true})};
  const limit = ['profile-extract','profile-save','pilot-sync'].includes(message.operation) ? 15 : 2;
  if (new TextEncoder().encode(JSON.stringify(request)).byteLength > limit * 1024 * 1024) {
    return Promise.reject(new Error(`The companion ${message.operation} request exceeds its ${limit} MiB size limit.`));
  }
  const localPreview = message.operation === 'preview' && message.use_codex !== true;
  const previewTimeout = localPreview ? 15_000 : 180_000;
  const timeout = message.operation === 'preview' ? previewTimeout
    : ['queue-load', 'queue-patch', 'cancel-request'].includes(message.operation) ? 12_000 : 45_000;
  return new Promise((resolve, reject) => {
    clearTimeout(disconnectTimer);
    const active = connection();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(nativeError(message.operation === 'preview'
        ? 'The companion did not finish preparing answers. Already filled values are still on the page.'
        : 'The companion timed out.'));
      if (message.operation === 'preview' && message.binding?.request_id) {
        send({operation: 'cancel-request', request_id: message.binding.request_id}).catch(error => {
          console.warn('OfferPath Bid could not cancel the expired preview:', error.message);
        });
      }
      disconnectWhenIdle();
    }, timeout);
    pending.set(id, {resolve, reject, timer, onProgress, onAnswer});
    try {
      active.postMessage(request);
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(nativeError(error.message));
      disconnectWhenIdle();
    }
  });
}

const wait = delay => new Promise(resolve => setTimeout(resolve, delay));

async function inspect(tabId) {
  const [observation] = await chrome.scripting.executeScript({target: {tabId}, func: readForm});
  return observation;
}

export async function canReadJobForm(job) {
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (!tab || tab.windowId !== job.windowId || canonicalPostingUrl(tab.url) !== job.canonical) return false;
  const observation = await inspect(job.tabId).catch(() => null);
  return observation?.frameId === 0 && canonicalPostingUrl(observation.result?.posting?.url) === job.canonical
    && !observation.result.challenge;
}

function inspectBlockedPage() {
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible'
    && !node.closest('[hidden], [inert], [aria-hidden="true"]');
  const selectors = 'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="hcaptcha.com"][title*="challenge" i], iframe[title*="security challenge" i], input[autocomplete="one-time-code"], input[name="security_code" i], input[name="verification_code" i]';
  const verification = /^(?:verify your (?:identity|email)|human verification|enter (?:the|your) (?:one[- ]time|security|verification) code)\b/i;
  if ([...document.querySelectorAll(selectors)].some(visible)
      || [...document.querySelectorAll('h1, h2, [role="dialog"], [role="alert"]')].some(node => visible(node)
        && verification.test((node.innerText || '').trim()))) return 'blocked:challenge';
  const heading = document.querySelector('main h1, h1');
  if (heading && visible(heading) && /^(?:job not found|this job is no longer (?:available|accepting applications)|this position is closed|page not found|404)\b/i.test(heading.innerText.trim())) {
    return 'ineligible:unavailable';
  }
  return null;
}

async function waitForForm(tabId) {
  let previous;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    // A newly created tab may still be loading or waiting on a redirect.
    const seen = await inspect(tabId).catch(() => null);
    if (seen?.result) {
      const revision = await formRevision(seen.result);
      if (previous?.documentId === seen.documentId && previous.revision === revision) return seen;
      previous = {documentId: seen.documentId, revision};
    } else {
      previous = undefined;
      const [blocked] = await chrome.scripting.executeScript({target: {tabId}, func: inspectBlockedPage}).catch(() => []);
      if (blocked?.result) throw new Error(blocked.result);
    }
    await wait(650);
  }
  throw Object.assign(new Error('No supported application form became visible.'), {code: 'form_not_ready'});
}

async function executeOnReviewedForm(preview, mode, answers, options = {}) {
  const {binding, observation} = preview;
  const target = {tabId: binding.tab_id, documentIds: [binding.document_id]};
  const readiness = ['required', 'manual-values', 'watch-page-edits'].includes(mode);
  const contact = readiness && applicantEmailField(preview)
    ? {applicantContact: submissionContact(preview) ?? null} : {};
  let observed;
  try {
    [observed] = await chrome.scripting.executeScript({target, func: readForm,
      args: [{mode, url: observation.posting.url, formKey: observation.formKey, answers, ...contact, ...options,
        ...(observation.posting.job_country && {jobCountry: observation.posting.job_country}),
        ...(observation.posting.job_family && {jobFamily: observation.posting.job_family})}]});
  } catch (error) {
    throw new FormChangedError('Chrome could not reach the reviewed form. Open the job tab and preview it again.', {cause: error});
  }
  if (observed?.documentId !== binding.document_id || observed?.frameId !== binding.frame_id || !observed.result) {
    throw new FormChangedError('Chrome could not confirm the original form. Preview the current tab again.');
  }
  return observed.result;
}

async function measureForm(preview, onCounts) {
  const result = await executeOnReviewedForm(preview, 'required', []).catch(() => ({changed: true}));
  if (!result.changed && Array.isArray(result.fieldStates)) {
    const counts = {required: {filled: 0, total: 0}, optional: {filled: 0, total: 0}};
    for (const field of result.fieldStates) {
      const group = field.required ? counts.required : counts.optional;
      group.total += 1;
      if (field.done) group.filled += 1;
    }
    onCounts(counts);
  }
  return result;
}

function reviewedRequiredSignatures(preview) {
  return preview.fields?.filter(field => field.required).map(field => preview.observation.signatures[field.id]);
}

function requiredFieldsChanged(preview, measured) {
  if (!Array.isArray(measured.requiredSignatures)) return undefined;
  const expected = new Set(reviewedRequiredSignatures(preview));
  return expected.size !== measured.requiredSignatures.length || measured.requiredSignatures.some(signature => !expected.has(signature));
}

// Serialize only the foreground retry. Never replay an upload, a completed field or a submit.
let focusRetry = Promise.resolve();
function retryFocusedField(preview, job, candidate, canContinue) {
  const retry = focusRetry.then(async () => {
    if (!await canContinue()) throw new Error('Preparation paused for review.');
    await requireOriginalTab(job);
    const tab = await chrome.tabs.update(job.tabId, {active: true});
    if (tab?.windowId !== job.windowId || canonicalPostingUrl(tab.url) !== job.canonical || !await canContinue()) {
      throw new FormChangedError('Check the original job tab before continuing.');
    }
    return executeOnReviewedForm(preview, 'write', [candidate]);
  });
  focusRetry = retry.catch(() => {});
  return retry;
}

async function fillPreview(preview, candidates, verifyOnly = [], pending = [], onProgress = () => {}, canContinue = () => true, job) {
  const onCounts = counts => onProgress(undefined, counts);
  if (candidates.length) onProgress('filling');
  const write = {changed: false, outcomes: []};
  for (const candidate of candidates) {
    if (!await canContinue()) break;
    let step = await executeOnReviewedForm(preview, 'write', [candidate]);
    if (job?.mode === 'auto' && !step.changed && step.outcomes[0]?.status === 'needs-focus') {
      step = await retryFocusedField(preview, job, candidate, canContinue);
    }
    write.outcomes.push(...step.outcomes);
    if (step.changed) {
      write.changed = true;
      break;
    }
    if (candidates.length > 1 && step.outcomes.some(outcome => outcome.status === 'written')) {
      await measureForm(preview, onCounts);
    }
  }
  onProgress('validating-form');
  const progressed = new Map(write.outcomes.map(item => [item.id, item.status]));
  const written = [...verifyOnly, ...candidates.filter(item => ['written', 'unchanged'].includes(progressed.get(item.id)))];
  const checked = written.length ? await executeOnReviewedForm(preview, 'verify', written).catch(() => ({changed: true, outcomes: []}))
    : {changed: false, outcomes: []};
  const verified = new Map(checked.outcomes.map(item => [item.id, item.status]));
  const outcomes = [...candidates, ...verifyOnly].map(({id}) => {
    const status = progressed.get(id);
    // A field this pass just wrote (or found already correct) was already confirmed at write time -
    // a combo write only reports 'written' after matching the live selection back against the answer,
    // and 'unchanged' means the control held the right value before any write was attempted. Trust that
    // over a same-pass reread, which can read a dynamic widget (a re-rendering combobox, a controlled
    // input) as momentarily unmatched even though the value is correct, forcing auto mode to a human
    // review it does not need. A verifyOnly field never had a write this pass, so it keeps relying on
    // the independent reread.
    if (candidates.some(candidate => candidate.id === id && candidate.policy !== 'required-single-option')
        && ['written', 'unchanged'].includes(status)) {
      return {id, status: 'retained'};
    }
    const fallback = ['written', 'unchanged'].includes(status) ? 'unverified' : status ?? 'pending';
    return {id, status: verified.get(id) ?? fallback};
  });
  outcomes.push(...pending.map(({id}) => ({id, status: 'review'})));
  const required = await measureForm(preview, onCounts);
  const current = required.signatures;
  const before = new Set(Object.values(preview.observation.signatures));
  const followUp = current && (current.length !== before.size || current.some(signature => !before.has(signature)));
  return {changed: write.changed || checked.changed || required.changed, outcomes, remaining: required.remaining ?? null,
    completed: required.completed,
    ...(Array.isArray(required.requiredSignatures) && {requiredChanged: requiredFieldsChanged(preview, required)}),
    ...(required.fieldStates && {fieldStates: required.fieldStates, signatures: required.signatures}),
    ...(typeof required.submitReady === 'boolean' ? {submitReady: required.submitReady, manual: required.manual} : {}),
    ...(followUp ? {followUp} : {})};
}

async function observeScreeningChoices(seen, tabId, prefilled = []) {
  const scoped = {binding: {tab_id: tabId, document_id: seen.documentId, frame_id: seen.frameId}, observation: seen.result};
  const {fields, signatures} = seen.result;
  const observed = {};
  for (const field of fields) {
    const question = field.question;
    const discovery = /\b(?:hear|heard|discover\w*|find|found|learn|learned|source|channel|platform)\b/i.test(question);
    const employment = /\b(?:employee|work(?:ed|ing)? (?:directly )?(?:at|for|here)|employed (?:by|at|with))\b/i.test(question);
    const consent = /\b(?:consent|privacy|data processing|biometric\w*|voiceprint\w*|facial geometry)\b/i.test(question);
    const arrangement = /\b(?:relocat\w*|on[ -]?site|in person|offices?|work locations?)\b/i.test(question);
    const voluntary = ['gender', 'hispanic_ethnicity', 'race', 'veteran_status', 'disability_status', 'optional-survey', 'demographic-survey', 'identity-survey'].includes(field.choice_key);
    const dropdown = /^https:\/\/jobs\.ashbyhq\.com\//i.test(seen.result.posting?.url || '') && field.type === 'text'
      && !['ashby-current-location', 'ashby-school'].includes(field.choice_key);
    // A field that already has a value is left closed.
    if (prefilled.includes(field.id)) continue;
    if (!field.choice_key || (!discovery && !employment && !voluntary && !consent && !arrangement && !dropdown)) continue;
    const answer = await executeOnReviewedForm(scoped, 'inspect-answer', [{signature: signatures[field.id]}]).catch(() => null);
    if (answer?.choices?.length) observed[field.id] = answer.choices;
  }
  return observed;
}

const resumeChunkSize = 320 * 1024;
const maxResumeSize = 10 * 1024 * 1024;

async function loadApprovedResume(preview, resume, sendResume) {
  const request = {operation: 'approved-resume-chunk', applicant: preview.applicant, binding: preview.binding,
    posting: {...preview.posting, url: canonicalPostingUrl(preview.posting.url)}, fields: [resume.field], filename: resume.filename};
  const chunks = [];
  let size, revision, digest, bytes;
  for (let offset = 0; offset === 0 || offset < size; offset += resumeChunkSize) {
    const part = await sendResume({...request, offset, revision});
    if (!part.ok) throw new Error(part.error);
    if (part.offset !== offset || part.filename !== resume.filename
        || !Object.entries(preview.binding).every(([key, value]) => part.binding?.[key] === value)) {
      throw new Error('The approved résumé response did not match the reviewed application.');
    }
    if (offset === 0) {
      ({size, revision, sha256: digest} = part);
      if (!Number.isSafeInteger(size) || size <= 0 || size > maxResumeSize
          || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid résumé metadata.');
      bytes = new Uint8Array(size);
    }
    if (part.revision !== revision || part.size !== size || typeof part.chunk !== 'string') {
      throw new Error('The approved résumé changed during loading.');
    }
    const chunk = Uint8Array.from(atob(part.chunk), byte => byte.charCodeAt(0));
    if (chunk.length !== Math.min(resumeChunkSize, size - offset)) throw new Error('Incomplete résumé data.');
    bytes.set(chunk, offset);
    chunks.push(part.chunk);
  }
  const checksum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  if (checksum !== digest) throw new Error('The approved résumé failed its integrity check.');
  return {size, chunks};
}

function resumeTarget(preview, resume) {
  const emailField = preview.fields.find(field => /^(?:email|email address)$/i.test(field.question.trim()));
  const email = preview.answers.find(answer => answer.id === emailField?.id && answer.status === 'confirmed')?.value;
  return {signature: resume.signature, filename: resume.filename, email,
    employer: preview.posting.employer, role: preview.posting.role};
}

async function fillApprovedResume(preview, resume, sendResume, canContinue) {
  const target = resumeTarget(preview, resume);
  if (!target.email) return {status: 'applicant-mismatch'};
  try {
    let result = await executeOnReviewedForm(preview, 'resume-check', [target]);
    if (result.status === 'empty-attachment') {
      let pdf;
      try {
        pdf = await loadApprovedResume(preview, resume, sendResume);
      } catch (error) {
        return {status: 'resume-unavailable', reason: error.message};
      }
      if (!await canContinue()) return {status: 'changed'};
      result = await executeOnReviewedForm(preview, 'resume-attach', [{...target, ...pdf}]);
    }
    if (['upload-started', 'upload-pending', 'upload-unverified'].includes(result.status)) {
      for (let attempt = 0; attempt < 24; attempt += 1) {
        await wait(250);
        if (!await canContinue()) return {status: 'upload-unverified'};
        result = await executeOnReviewedForm(preview, 'resume-check', [{...target, started: true}]);
        if (!['empty-attachment', 'upload-pending', 'upload-unverified'].includes(result.status)) return result;
      }
      return {status: 'upload-unverified'};
    }
    return result;
  } catch (error) {
    return {status: error instanceof FormChangedError ? 'changed' : 'upload-unverified'};
  }
}

// Serialize group creation per applicant and window, not tab loading or form work.
const groupTasks = new Map();
async function groupAutoTab({applicant, windowId}, tabId) {
  const key = 'offerPathAutoGroup:' + JSON.stringify([windowId, applicant]);
  const task = (groupTasks.get(key) ?? Promise.resolve()).then(async () => {
    const session = chrome.storage.session;
    const groupId = (await session.get(key))[key];
    const tabs = await chrome.tabs.query({windowId});
    const tab = tabs.find(item => item.id === tabId);
    if (!tab || tab.pinned || tab.groupId !== -1) return;
    if (Number.isInteger(groupId) && groupId >= 0 && tabs.some(item => item.groupId === groupId)) {
      try {
        await chrome.tabs.group({tabIds: [tabId], groupId});
        return;
      } catch (error) {
        // The last confirmed tab may have closed between query and group.
        const remaining = await chrome.tabs.query({windowId});
        if (remaining.some(item => item.groupId === groupId)) throw error;
        if (!remaining.some(item => item.id === tabId && item.groupId === -1 && !item.pinned)) return;
      }
    }
    const created = await chrome.tabs.group({tabIds: [tabId], createProperties: {windowId}});
    await session.set({[key]: created});
  }).catch(error => console.warn('OfferPath could not group the Auto tab:', error.message));
  groupTasks.set(key, task);
  await task;
  if (groupTasks.get(key) === task) groupTasks.delete(key);
}

export async function openJob(job) {
  const requested = new URL(job.url);
  const canonical = new URL(job.canonical);
  if (canonical.hostname !== 'job-boards.greenhouse.io') {
    canonical.search = requested.search;
  }
  const url = greenhouseEmbedUrl(job.canonical, job.url)
    ?? (requested.pathname.startsWith('/embed/') || canonical.hostname !== 'job-boards.greenhouse.io' ? canonical.href : job.url);
  const tab = await chrome.tabs.create({url, active: job.activate, windowId: job.windowId});
  if (job.mode === 'auto' && job.run === 'running' && chrome.tabs.group) await groupAutoTab(job, tab.id);
  return tab.id;
}

export async function prepareJob(job, onProgress = () => {}, canWriteDraft) {
  const unavailable = (message, code) => Object.assign(new Error(message), {code});
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (tab?.windowId !== job.windowId) {
    throw unavailable('The job tab closed or moved. Select Retry to reopen the posting.', 'form_not_ready');
  }
  const embedUrl = greenhouseEmbedUrl(job.canonical, job.url);
  if (embedUrl && tab.status === 'complete' && new URL(tab.url || 'about:blank').pathname === '/embed/job_board') {
    throw unavailable('Greenhouse no longer shows the application form for this posting.', 'ineligible:unavailable');
  }
  for (let attempt = 0; ; attempt += 1) {
    const observation = await waitForForm(job.tabId);
    if (canonicalPostingUrl(observation.result.posting.url) !== job.canonical) {
      throw unavailable('Chrome opened a different requisition.', 'ineligible:unavailable');
    }
    if (observation.result.automationRestricted) {
      throw unavailable('The employer restricts automated application assistance. Review the policy in the job tab.', 'ineligible:employer_policy');
    }
    if (observation.result.challenge) throw new Error('blocked:challenge');
    try {
      let fieldCounts;
      const reportCounts = counts => {
        fieldCounts = counts;
        onProgress(undefined, counts);
      };
      const liveForm = {binding: {tab_id: job.tabId, document_id: observation.documentId, frame_id: observation.frameId},
        observation: observation.result};
      const measured = await measureForm(liveForm, reportCounts);
      const prefilled = prefilledFields(observation.result, measured.completed, job.preview);
      onProgress('checking-choices');
      const observedChoices = await observeScreeningChoices(observation, job.tabId, prefilled);
      const traceAttempt = job.startedAt ? `${job.id}:${job.startedAt}` : undefined;
      const writeDraft = job.useCodex && canWriteDraft ? async partial => {
        const [answer] = partial.answers;
        const field = partial.fields.find(row => row.id === answer.id);
        if (/\b(?:(?:i|you) (?:agree|consent|certify|attest|acknowledge|authorize|declare|affirm)|electronic signature)\b/i
          .test(`${field.question} ${field.context}`)) return;
        const candidates = fillableAnswers(partial);
        if (!candidates.length || !await canWriteDraft()) return;
        await requireOriginalTab(job);
        const write = await executeOnReviewedForm(partial, 'write', candidates);
        if (!write.changed) await measureForm(partial, reportCounts);
      } : undefined;
      const preview = await requestPreview({requestId: job.id, applicant: job.applicant, tabId: job.tabId,
        observation, useCodex: job.useCodex, draftSettings: job.draftSettings, traceAttempt, observedChoices, prefilled,
        onAnswer: writeDraft, send: (request, callback) => send(request, onProgress, callback), reread: () => {
          onProgress('rechecking-form');
          return inspect(job.tabId).catch(() => null);
        }});
      return {...preview, applicantEmail: submissionContact(preview)?.value, ...(fieldCounts && {fieldCounts})};
    } catch (error) {
      if (!(error instanceof FormChangedError) || attempt) throw error;
      onProgress('reading-followup');
    }
  }
}

export async function history(job, historyAction, extra = {}) {
  const {employer, role} = job.preview?.posting ?? {};
  const request = {operation: 'application-history', history_action: historyAction, applicant: job.applicant,
    posting: {url: job.canonical, employer, role}, model_calls: job.modelCalls ?? job.preview?.modelCalls ?? 0,
    model_usage: job.modelUsage ?? [], ...extra};
  let reply = await send(request);
  // Older companions reject before executing the request when all their slots are full.
  for (let delay = 250; reply.ok === false && reply.code === 'host_busy'; delay = Math.min(delay * 2, 2000)) {
    await wait(delay);
    reply = await send(request);
  }
  if (!reply.ok) throw new Error(reply.error);
  return reply.history;
}

function applicantEmailField(preview) {
  return preview.fields?.find(field => field.known_field === 'email' || /^(?:email|email address|e-mail)$/i.test(field.question?.trim()));
}

function submissionContact(preview) {
  const email = applicantEmailField(preview);
  const signature = preview.observation?.signatures?.[email?.id];
  if (!signature) return;
  if (preview.applicantEmail) return {id: email.id, signature, value: preview.applicantEmail};
  if (preview.answers.some(answer => answer.id === email.id && answer.status === 'confirmed' && !answer.editor)) {
    return fillableAnswers(preview).find(answer => answer.id === email.id);
  }
}

export async function submitJob(job, validateOnly = false, canDispatch, retrySubmission = false) {
  const {preview} = job;
  const contact = submissionContact(preview);
  if (!contact && applicantEmailField(preview)) {
    return {ready: false, clicked: false, reason: 'Verify the applicant email before automatic submission.'};
  }
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (preview.binding.tab_id !== job.tabId || tab?.windowId !== job.windowId || canonicalPostingUrl(tab?.url) !== job.canonical) {
    return {ready: false, clicked: false, reason: 'The original job is no longer open in this window.'};
  }
  if (!validateOnly && !await canDispatch?.()) return {clicked: false};
  const addressIds = new Set(preview.answers.filter(row => row.profile_address).map(row => row.id));
  const eligibilityIds = new Set(preview.answers.filter(row => row.profile_eligibility || row.profile_start).map(row => row.id));
  const eligibilityChecks = eligibilityIds.size ? fillableAnswers(preview).filter(row => eligibilityIds.has(row.id)) : [];
  if (eligibilityChecks.length !== eligibilityIds.size) {
    return {ready: false, clicked: false, reason: 'Check availability, work authorization and visa sponsorship before submitting.'};
  }
  const addressChecks = addressIds.size ? fillableAnswers(preview).filter(row => addressIds.has(row.id)) : [];
  if (addressChecks.length !== addressIds.size) {
    return {ready: false, clicked: false, reason: 'Check the applicant address before automatic submission.'};
  }
  const inspectSubmit = () => executeOnReviewedForm(preview, validateOnly ? 'validate-submit' : 'submit',
    [Object.values(preview.observation.signatures), contact ? [contact] : []],
    {automaticSubmit: true, expectedRequiredSignatures: reviewedRequiredSignatures(preview), addressChecks, eligibilityChecks,
      ...(!validateOnly && job.attempt && !job.platform && {retryAttempt: job.attempt, retrySubmission})});
  let result = await inspectSubmit();
  if (validateOnly && result.submitControlPending) {
    const deadline = Date.now() + 3000;
    do {
      await wait(250);
      result = await inspectSubmit();
    } while (result.submitControlPending && Date.now() < deadline);
  }
  if (validateOnly && result.ready) {
    const receiptBaseline = await captureReceiptBaseline(job);
    if (!receiptBaseline) return {ready: false, clicked: false, reason: 'The form changed. Select Retry to reread it.'};
    return {...result, receiptBaseline};
  }
  // A scoped form read reports a change before it reaches the click. A browser exception can be ambiguous.
  return !validateOnly && result.changed && result.clicked !== true
    ? {...result, clicked: false, reason: result.reason || 'The form changed. Select Retry to reread it.'} : result;
}

// Run in Chrome's isolated world. Capture and verify evidence with the same recognizers.
export function readConfirmation(expectedUrl, reviewedUrl, waitMs = 0, receiptBaseline = [], capture = false, checkRetry = false) {
  const expected = new URL(expectedUrl);
  const reviewed = new URL(reviewedUrl);
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible'
    && !node.closest('[hidden], [inert], [aria-hidden="true"]');
  const normalize = value => value.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  const postingPath = expected.pathname.replace(/\/(?:apply|application)$/, '');
  const greenhouseHosts = ['job-boards.greenhouse.io', 'boards.greenhouse.io'];
  const greenhouse = greenhouseHosts.includes(expected.hostname);
  const ashby = expected.hostname === 'jobs.ashbyhq.com';
  const lever = ['jobs.lever.co', 'jobs.eu.lever.co'].includes(expected.hostname);
  if (!greenhouse && !ashby && !lever) return null;
  const [board, requisition] = /^\/([\w-]+)\/jobs\/(\d+)$/.exec(postingPath)?.slice(1) ?? [];
  const trustedOrigin = url => url.protocol === 'https:' && !url.port && !url.username && !url.password
    && (greenhouse ? greenhouseHosts.includes(url.hostname) : url.origin === expected.origin);
  const formPath = ashby ? '/application' : '/apply';
  const path = url => url.pathname.replace(/\/$/, '').replace(/\/[a-f0-9-]{36}(?=\/|$)/i, id => id.toLowerCase());
  const relativePath = url => path(url) === postingPath ? '' : path(url).startsWith(`${postingPath}/`)
    ? path(url).slice(postingPath.length) : null;
  const embed = '/embed/job_app';
  const embedMatches = (url, allowMissing = false) => [['for', board], ['token', requisition]]
    .every(([key, value]) => {
      const values = url.searchParams.getAll(key);
      return values.length === 1 && values[0] === value || allowMissing && !values.length;
    });
  const postingAddress = url => trustedOrigin(url) && (relativePath(url) === '' || relativePath(url) === formPath
    || greenhouse && path(url) === embed && embedMatches(url));
  if (!postingAddress(reviewed)) return null;

  const returnLink = /^(?:back|return) to (?:the )?(?:job(?: post(?:ing)?| details)?|(?:this )?position)[.!]?$/;
  const receiptPath = /^(?:\/(?:apply|application))?\/(?:confirmation|thanks|thank-you|submitted|success|application[-_](?:confirmation|submitted|success))$/;
  function isOriginalPosting(value) {
    try {
      return postingAddress(new URL(value));
    } catch {
      return false;
    }
  }
  function route(current) {
    if (!trustedOrigin(current)) return null;
    if (receiptPath.test(relativePath(current) ?? '')) return 'receipt';
    const embeddedReceipt = greenhouse && path(current) === `${embed}/confirmation`;
    const sharedLeverReceipt = lever && [`/${postingPath.split('/')[1]}/thanks`, '/thanks'].includes(path(current));
    if (embeddedReceipt || sharedLeverReceipt) {
      if (embeddedReceipt && embedMatches(current)) return 'receipt';
      if (embeddedReceipt && !embedMatches(current, true)) return null;
      const returnsToPosting = [...document.querySelectorAll('a[href]')].some(link =>
        visible(link) && returnLink.test(normalize(link.innerText || '')) && isOriginalPosting(link.href));
      return returnsToPosting || isOriginalPosting(document.referrer) ? 'receipt' : null;
    }
    return postingAddress(current) ? 'posting' : null;
  }
  const success = /^(?:(?:(?:your|the) )?application (?:(?:has been|was|is) )?(?:successfully )?(?:submitted|received)(?: successfully)?|(?:we (?:have )?|we've )(?:(?:successfully )?received|successfully processed) your application|(?:your )?submission (?:was )?successful)(?=$|[,.!?…]| (?:to|for)\b)/;
  const thanks = /^thank(?:s| you) for (?:applying|submitting your application|your application)(?=$|[.!?…]| (?:to|for|with)\b)/;
  const greenhouseCustom = /\b(?:(?:we|our team) (?:can't wait|look(?:s)? forward) to (?:look(?:ing)? over|review(?:ing)?) your application|while you wait to hear from us)\b/;
  function proofKey(message, custom) {
    const copy = message.replace(/^(?:success|thank you)[.!: –—-]* /, '');
    return (copy.match(success) ?? message.match(thanks) ?? copy.match(thanks)
      ?? (custom ? message.match(greenhouseCustom) : null))?.[0];
  }
  const baseline = new Set(receiptBaseline.flatMap(value => [normalize(value), proofKey(normalize(value), true)]));
  const messageNodes = 'h1, h2, h3, [role="status"], [role="alert"], p, #confirmation, .confirmation, '
    + '#application-confirmation, .application-confirmation, .application-success, [class*="applicationSuccess"]';
  const ashbyPanel = '#form[role="tabpanel"], #form[role="tabpanel"] > *, .ashby-application-form-success';
  const applicationControl = 'input[type="file"], [name="first_name"], [name="firstName"], #first_name, #_systemfield_email';
  const rejected = /\b(?:(?:could not|couldn't|unable to|failed to) submit (?:your |the )?application|application (?:could not be submitted|submission failed)|(?:error|problem|issue) (?:while |when )?submitting (?:your |the )?application|(?:correct|fix|resolve) the (?:following )?errors|(?:please )?(?:fill in|complete) (?:all )?(?:the )?required fields)\b/;
  const submitting = /^(?:submitting|sending) (?:your |the )?application(?:[.!… ]|$)/;
  function scan() {
    const page = route(new URL(location.href));
    if (!page) return null;
    const selectors = 'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="hcaptcha.com"][title*="challenge" i], iframe[title*="security challenge" i], input[autocomplete="one-time-code"], input[name="security_code" i], input[name="verification_code" i], input[id*="security-code" i], input[id*="verification-code" i]';
    if (!capture && (/verification code (?:was |has been )?sent to/i.test(document.body?.innerText || '')
        && [...document.querySelectorAll('input[maxlength="1"]')].filter(visible).length >= 4
        || [...document.querySelectorAll(selectors)].some(visible)
        || [...document.querySelectorAll('h1, h2, [role="dialog"], [role="alert"]')].some(node => visible(node)
          && /^(?:verify your (?:identity|email)|human verification|enter (?:the|your) (?:one[- ]time|security|verification) code)\b/i.test(normalize(node.innerText || ''))))) {
      return 'blocked:challenge';
    }
    const actions = capture ? [] : [...document.querySelectorAll('button, input[type="submit"]')].filter(node => visible(node)
      && (/^(?:submit|send) (?:my |your )?application$/.test(normalize(node.getAttribute?.('aria-label') || node.innerText || node.value || ''))
        || node.matches?.('.ashby-application-form-submit-button')
        || (node.form ?? node.closest('form'))?.querySelector(applicationControl) && node.type === 'submit'));
    if (!capture && page === 'posting') {
      const alerts = '[role="alert"], [aria-live="assertive"], .ashby-application-form-submit-error, .application-error, .error-message';
      const invalidRequired = '[required][aria-invalid="true"], [aria-required="true"][aria-invalid="true"]';
      const invalid = actions.length && [...document.querySelectorAll(invalidRequired)].find(node => visible(node)
        && (node.closest('.ashby-application-form-container') || node.form?.querySelector(applicationControl)));
      if (invalid) {
        const name = (invalid.getAttribute('aria-label') || Array.from(invalid.labels ?? [], node => node.innerText).join(' '))
          .replace(/\s+/g, ' ').trim().slice(0, 160);
        if (name) return {status: 'blocked:validation', field: name};
      }
      if (invalid || [...document.querySelectorAll(alerts)].some(node => visible(node) && rejected.test(normalize(node.innerText || '')))) {
        return 'blocked:validation';
      }
    }
    const status = '[role="status"], [aria-live], .ashby-application-form-submit-status';
    const pending = !capture && (actions.some(node => node.closest('[aria-busy="true"]')
      || /^(?:submitting|sending)(?: (?:your |the )?application)?[.!…]*$/.test(normalize(node.innerText || node.value || '')))
      || [...document.querySelectorAll(status)].some(node => visible(node) && submitting.test(normalize(node.innerText || ''))));
    if (actions.length && (!checkRetry || pending)) return pending ? 'pending:site' : null;

    const nodes = [...document.querySelectorAll(messageNodes)];
    if (ashby) nodes.push(...document.querySelectorAll(ashbyPanel));
    if (page === 'receipt') nodes.push(...document.querySelectorAll('main, [role="main"], #content, .content, div'));
    const evidence = new Set();
    for (const node of nodes) {
      if (!visible(node) || page === 'posting' && node.closest('#job-description, .job-description, .posting-description, .ashby-job-posting-description')) continue;
      const raw = node.innerText || '';
      if (raw.length > 2000) continue;
      for (const value of [raw, ...raw.split(/\n+/)]) {
        const message = normalize(value);
        const key = proofKey(message, greenhouse && (capture || page === 'receipt'));
        if (!key) continue;
        if (capture) evidence.add(key);
        else if (!baseline.has(key) && !baseline.has(message)) return actions.length ? 'pending:site' : true;
      }
    }
    if (checkRetry && page === 'posting' && actions.length === 1
        && !actions[0].matches(':disabled') && !actions[0].closest('[aria-disabled="true"]')) return 'retry:ready';
    return capture ? [...evidence] : pending ? 'pending:site' : false;
  }
  const initial = scan();
  if (!waitMs || initial && initial !== 'pending:site') return initial;
  return new Promise(resolve => {
    const done = value => {
      observer.disconnect();
      clearTimeout(timeout);
      resolve(value);
    };
    const observer = new MutationObserver(() => {
      const result = scan();
      if (result && result !== 'pending:site') done(result);
    });
    const timeout = setTimeout(() => done(scan()), waitMs);
    observer.observe(document.documentElement, {subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'inert', 'aria-hidden', 'aria-busy', 'aria-live', 'aria-invalid', 'src', 'href', 'role']});
  });
}

async function captureReceiptBaseline(job) {
  const {binding, observation} = job.preview;
  const [seen] = await chrome.scripting.executeScript({target: {tabId: binding.tab_id, documentIds: [binding.document_id]},
    func: readConfirmation, args: [job.canonical, observation.posting.url, 0, [], true]}).catch(() => []);
  if (seen?.documentId === binding.document_id && seen.frameId === binding.frame_id && Array.isArray(seen.result)) return seen.result;
}

export async function verifyJob(job, waitMs = 0, checkRetry = false) {
  if (job.tabId == null || !canonicalPostingUrl(job.canonical)) return false;
  const embedUrl = greenhouseEmbedUrl(job.canonical, job.url);
  const pendingAuto = hasPendingAutoReceipt(job);
  const pendingManual = hasPendingManualReceipt(job);
  const reviewedUrl = job.receiptUrl ?? job.preview?.observation?.posting?.url
    ?? ((pendingAuto || pendingManual) ? embedUrl ?? job.canonical : null);
  const automatedDispatch = job.mode === 'auto' && job.attempt;
  if (canonicalPostingUrl(reviewedUrl) !== job.canonical || automatedDispatch && !pendingAuto) return false;
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (tab?.windowId !== job.windowId) return false;
  const [seen] = await chrome.scripting.executeScript({target: {tabId: job.tabId}, func: readConfirmation,
    args: [job.canonical, reviewedUrl, waitMs,
      ...(checkRetry ? [job.receiptBaseline ?? [], false, true] : Array.isArray(job.receiptBaseline) ? [job.receiptBaseline] : [])]}).catch(() => []);
  if (checkRetry && seen?.frameId === 0 && seen.result === 'retry:ready'
      && seen.documentId && seen.documentId === job.preview?.binding?.document_id) return seen.result;
  if (seen?.frameId === 0 && seen.result?.status === 'blocked:validation') return seen.result;
  if (seen?.frameId === 0 && ['blocked:challenge', 'blocked:validation', 'pending:site'].includes(seen.result)) return seen.result;
  return seen?.frameId === 0 && seen.result === true;
}

function observeManualSubmit(jobId, receiptBaseline) {
  const key = '__offerPathBidManualSubmit';
  if (globalThis[key]?.jobId === jobId && !globalThis[key].controller.signal.aborted) return;
  globalThis[key]?.controller?.abort();
  const controller = new AbortController();
  globalThis[key] = {jobId, controller};
  const options = {capture: true, signal: controller.signal};
  let reporting = false;
  async function report() {
    reporting = true;
    try {
      const message = {action: 'manual-submit-observed', id: jobId, receiptBaseline};
      for (let attempt = 0; attempt < 2 && !controller.signal.aborted; ++attempt) {
        try {
          const reply = await chrome.runtime.sendMessage(message);
          if (reply?.ok) return;
        } catch {
          // A navigation can close the message channel before the worker commits the observation.
        }
      }
      if (!controller.signal.aborted) console.warn('OfferPath Bid could not report a manual submit.');
    } finally {
      reporting = false;
    }
  }
  function record(event) {
    if (reporting || !event.isTrusted) return;
    const selector = location.hostname === 'jobs.ashbyhq.com' ? '.ashby-application-form-submit-button'
      : 'button:not([type]), button[type="submit"], input[type="submit"]';
    const control = event.type === 'click' ? event.target.closest?.(selector) : event.submitter;
    if (!control || control.disabled || control.getAttribute('aria-disabled') === 'true'
        || !/^(?:submit(?: (?:my |your )?application)?|send application)$/i.test((control.innerText || control.value || '').trim())) return;
    if (event.type === 'click' && location.hostname !== 'jobs.ashbyhq.com') return;
    void report();
  }
  document.addEventListener('submit', record, options);
  document.addEventListener('click', record, options);
  window.addEventListener('pagehide', () => controller.abort(), {once: true, signal: controller.signal});
}

export async function watchManualSubmission(job) {
  const binding = job.preview.binding;
  const receiptBaseline = await captureReceiptBaseline(job);
  await chrome.scripting.executeScript({target: {tabId: binding.tab_id, documentIds: [binding.document_id]},
    func: observeManualSubmit, args: [job.id, receiptBaseline]});
  await executeOnReviewedForm(job.preview, 'watch-page-edits', pageSignatures(job.preview),
    {jobId: job.id, revision: binding.revision});
  await showPageEditActions(job);
}

function pageSignatures(preview) {
  return Object.entries(preview.observation.signatures).map(([id, signature]) => ({id, signature}));
}

async function requireOriginalTab(job) {
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (tab?.windowId !== job.windowId || canonicalPostingUrl(tab?.url) !== job.canonical) {
    throw new FormChangedError('Open the original job tab to read its answers.');
  }
}

export async function goToAnswer(job, fieldId) {
  const preview = job.preview;
  const signature = preview?.observation?.signatures?.[fieldId];
  if (!signature || job.tabId == null || preview.binding.tab_id !== job.tabId) {
    throw new FormChangedError('Refresh the application preview to locate this field.');
  }
  await requireOriginalTab(job);
  await chrome.tabs.update(job.tabId, {active: true});
  const result = await executeOnReviewedForm(preview, 'focus-field', [{signature}]);
  if (!result.found) throw new FormChangedError('This field changed. Refresh the application preview to locate it.');
}

export async function readPageEdits(job) {
  await requireOriginalTab(job);
  const old = job.preview;
  let preview = old;
  let result = await executeOnReviewedForm(preview, 'manual-values', pageSignatures(preview));
  if (result.matches === false) {
    const observation = await inspect(job.tabId);
    if (observation?.documentId !== old.binding.document_id || observation.frameId !== old.binding.frame_id
        || observation.result?.formKey !== old.observation.formKey
        || observation.result.posting.url !== old.observation.posting.url || observation.result.automationRestricted) {
      throw new FormChangedError('The form changed. Preview it again.');
    }
    preview = await requestPreview({requestId: job.id, applicant: job.applicant, tabId: job.tabId,
      observation, useCodex: false, pageEditScan: true, send,
      traceAttempt: job.startedAt ? `${job.id}:${job.startedAt}` : undefined,
      reread: () => inspect(job.tabId).catch(() => null)});
    result = await executeOnReviewedForm(preview, 'manual-values', pageSignatures(preview));
  }
  if (!result.matches || !result.validation) throw new FormChangedError('The form changed. Retry it in OfferPath Bid.');
  await executeOnReviewedForm(preview, 'watch-page-edits', pageSignatures(preview),
    {jobId: job.id, revision: preview.binding.revision});
  return {...result, preview};
}

function canRememberPageField(field) {
  if (field.choice_key === 'ashby-current-location' || field.choice_key === 'ashby-school') return true;
  if (field.choice_key === 'ashby-discovery-checkboxes') return true;
  if (field.choice_key === 'identity-survey' || field.choice_key === 'demographic-survey') return canEditAnswer(field);
  const voluntary = ['gender', 'hispanic_ethnicity', 'race', 'veteran_status', 'disability_status', 'ashby-eeo-survey',
    'optional-survey', 'demographic-survey'].includes(field.choice_key);
  if (voluntary) return !field.required && (canEditAnswer(field) || ['optional-survey', 'demographic-survey'].includes(field.choice_key));
  return canRememberAnswer(field) && canEditAnswer(field)
    && !/\b(?:gender|race|ethnic(?:ity)?|racial|hispanic|latino|latina|veteran|disability|sexual orientation|transgender)\b/i
      .test(`${field.question} ${field.context}`);
}

function pageMemoryField(field, answer) {
  const choices = answer?.choices;
  if (field.unsupported && !isEducationPicker(field) && !isEmploymentMonthPicker(field) && field.choice_key
      && Array.isArray(choices) && choices.includes(answer.value)) {
    return {...field, unsupported: false, type: 'select', choices};
  }
  return field;
}

function rememberedMessage(reply) {
  if (reply.memory_kind === 'semantic') return reply.indexed
    ? 'Saved to VectorDB for similar questions.' : 'Saved to VectorDB. Indexing is pending.';
  if (reply.scope === 'posting') return 'Saved to SQLite for this posting.';
  if (reply.scope === 'employer') return 'Saved to SQLite for this employer.';
  if (reply.memory_kind === 'structured') return 'Saved to SQLite as a reusable answer.';
  return 'Applied and remembered.';
}

function rememberTrace(job) {
  return job.startedAt ? {trace_attempt: `${job.id}:${job.startedAt}`} : {};
}

export async function showPageEditActions(job) {
  const {preview} = job;
  const answers = new Map(preview.answers.map(answer => [answer.id, answer]));
  const verified = new Set(job.result?.outcomes?.filter(row => row.status === 'retained').map(row => row.id));
  const actions = preview.fields.map(field => {
    const answer = answers.get(field.id);
    const edited = answer?.editor === 'page' && verified.has(field.id) && answer.value?.length;
    return {id: field.id, signature: preview.observation.signatures[field.id],
      remember: canRememberPageField(pageMemoryField(field, answer)),
      ...(edited ? {value: answer.value} : {}),
      ...(answer?.pageAction === 'remembered' && answer.memoryKind ? {saved: {
        value: answer.value, message: rememberedMessage({memory_kind: answer.memoryKind,
          scope: answer.memoryScope, indexed: answer.memoryIndexed})}} : {})};
  });
  return executeOnReviewedForm(preview, 'page-edit-actions', actions, {jobId: job.id, revision: preview.binding.revision});
}

export async function applyPageAnswer(job, edit) {
  await requireOriginalTab(job);
  const {preview} = job;
  const field = preview.fields.find(row => row.id === edit.fieldId);
  const signature = preview.observation.signatures[edit.fieldId];
  const prior = preview.answers.find(row => row.id === edit.fieldId);
  const rememberCurrent = edit.remember === true && edit.rememberCurrent === true;
  if (!field || !prior || !signature || signature !== edit.signature || (!rememberCurrent
      && (prior.editor !== 'page' || JSON.stringify(prior.value) !== JSON.stringify(edit.value)))) {
    throw new FormChangedError('This answer changed. Retry the application in OfferPath Bid.');
  }
  const current = await executeOnReviewedForm(preview, 'manual-values',
    rememberCurrent ? pageSignatures(preview) : [{id: field.id, signature}]);
  const live = current.edits?.find(row => row.id === field.id);
  if (!live?.verified || !live.value?.length || JSON.stringify(live.value) !== JSON.stringify(edit.value)) {
    throw new FormChangedError('This answer changed. Enter or select it again on the job form.');
  }
  const unchanged = JSON.stringify(prior.value) === JSON.stringify(live.value);
  const answer = prior.pageAction === 'remembered' && unchanged ? {...prior}
    : {id: field.id, status: 'manual-entry', editor: 'page', value: live.value, pageAction: 'applied', reason: '',
      evidence: ['Applied to this job on the application page'],
      ...(Array.isArray(prior.choices) ? {choices: prior.choices} : {})};
  let message = 'Applied to this job.';
  if (edit.remember === true) {
    let memoryField = pageMemoryField(field, {...prior, value: live.value});
    const multipleSelections = Array.isArray(live.value) && (field.choice_key === 'ashby-discovery-checkboxes'
      || (['optional-survey', 'demographic-survey'].includes(field.choice_key) && !field.required) || field.choice_key === 'identity-survey');
    if ((!multipleSelections && typeof live.value !== 'string') || !canRememberPageField(memoryField)) {
      throw new Error('This answer can only be applied to this job.');
    }
    if (!multipleSelections && memoryField.unsupported && !isEducationPicker(memoryField)
        && memoryField.choice_key !== 'ashby-current-location' && memoryField.choice_key !== 'ashby-school') {
      const seen = await executeOnReviewedForm(preview, 'inspect-answer', [{signature}]);
      if (seen.current !== live.value || !seen.choices?.includes(live.value)) {
        throw new FormChangedError('Could not verify the selected option. Open the dropdown and select the answer again.');
      }
      memoryField = pageMemoryField(field, {value: live.value, choices: seen.choices});
    }
    const reply = await send({operation: 'save-reviewed-answer', applicant: job.applicant, binding: preview.binding,
      ...rememberTrace(job), fields: [{...memoryField, unsupported: false}],
      posting: {...preview.posting, url: job.canonical}, value: live.value})
      .catch(error => ({ok: false, error: error.message}));
    if (reply.ok) {
      answer.pageAction = 'remembered';
      answer.memoryId = reply.memory_id;
      answer.memoryKind = reply.memory_kind;
      answer.memoryScope = reply.scope;
      answer.memoryIndexed = reply.indexed;
      answer.evidence = [reply.evidence];
      message = rememberedMessage(reply);
    } else {
      throw new Error(reply.error || 'Could not remember the answer.');
    }
  }
  return {answer, message, ...(rememberCurrent && current.matches && {validation: current.validation})};
}

export async function inspectAnswer(job, fieldId) {
  const {preview} = job;
  const field = preview.fields.find(row => row.id === fieldId);
  const signature = preview.observation.signatures[fieldId];
  if (!field || !signature || !canEditAnswer(field)) throw new Error('This field cannot be edited here.');
  let tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (tab?.windowId !== job.windowId || canonicalPostingUrl(tab?.url) !== job.canonical) {
    throw new FormChangedError('The original application form is no longer open. Refresh the preview.');
  }
  if (tab.active === false && field.choice_key) {
    tab = await chrome.tabs.update(job.tabId, {active: true}).catch(() => null);
    if (tab?.windowId !== job.windowId || canonicalPostingUrl(tab?.url) !== job.canonical) {
      throw new FormChangedError('The original application form could not be brought into view.');
    }
  }
  const seen = await executeOnReviewedForm(preview, 'inspect-answer', [{signature}]);
  if (seen.changed || seen.unsupported || typeof seen.current !== 'string' || !Array.isArray(seen.choices)
      || new Set(seen.choices).size !== seen.choices.length) {
    throw new FormChangedError('Could not read the live field and its choices. Refresh the preview or edit the form directly.');
  }
  return {...seen, revision: preview.binding.revision};
}

export async function correctAnswer(job, edit) {
  const seen = await inspectAnswer(job, edit.fieldId);
  if (seen.revision !== edit.revision || seen.current !== edit.current
      || JSON.stringify(seen.choices) !== JSON.stringify(edit.choices)) {
    throw new FormChangedError('The form or its answer changed. Reopen the answer editor.');
  }
  const field = job.preview.fields.find(row => row.id === edit.fieldId);
  const exactPicker = isEducationPicker(field) || isEmploymentMonthPicker(field);
  const value = typeof edit.value === 'string' ? edit.value.trim() : '';
  if (!value || value.length > (field.max_length || 2000) || (seen.choices.length && !seen.choices.includes(value))
      || (field.type === 'number' && !/^-?\d+(?:\.\d+)?$/.test(value))) {
    throw new Error('Enter a valid answer for this field.');
  }
  async function remember() {
    const reviewed = {...field, choices: seen.choices, unsupported: false,
      type: seen.choices.length && field.choice_key ? 'select' : field.type};
    return send({operation: 'save-reviewed-answer', applicant: job.applicant, binding: job.preview.binding,
      ...rememberTrace(job), fields: [reviewed], posting: {...job.preview.posting, url: job.canonical}, value});
  }
  const answer = {id: field.id, status: 'confirmed', editor: 'panel', value, evidence: ['Your correction for this job'], reason: '', choices: seen.choices,
    replaceCurrent: seen.current, ...(exactPicker && {lookup: {query: value, match: [value], exact: true}})};
  const preview = {...job.preview, answers: job.preview.answers.map(row => row.id === field.id ? answer : row)};
  const target = fillableAnswers(preview).find(row => row.id === field.id);
  let result;
  try {
    result = await fillPreview(preview, [target]);
  } catch {
    result = {changed: true, remaining: null, outcomes: [{id: field.id, status: 'unverified'}]};
  }
  const verified = result.outcomes[0]?.status === 'retained';
  if (exactPicker && !verified) throw new Error('Could not verify a matching option. Enter the exact label shown in the job form.');
  if (edit.remember && verified) {
    const reply = await remember().catch(() => null);
    if (!reply?.ok) return {preview, result, message: reply?.error || 'Applied to this job. Could not save it for future applications.'};
    answer.evidence = [reply.evidence];
    answer.pageAction = 'remembered';
    answer.memoryId = reply.memory_id;
    answer.memoryKind = reply.memory_kind;
    answer.memoryScope = reply.scope;
    return {preview, result, message: rememberedMessage(reply)};
  }
  return {preview, result, message: verified ? 'Updated the answer for this job. Verified in the form.'
    : 'Check the live field before continuing.'};
}

export async function fillJob(preview, job, {previous, previousResult, sendResume = send, canContinue = () => true, onProgress = () => {}} = {}) {
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (tab?.windowId !== job.windowId || canonicalPostingUrl(tab?.url) !== job.canonical) {
    throw new Error('The original job is no longer open in this window.');
  }
  const candidates = fillableAnswers(preview);
  const resume = reviewedResume(preview);
  if (preview.observation.automationRestricted) throw new Error('The employer restricts automated application assistance.');
  if (!await canContinue()) throw new Error('Preparation paused for review.');
  if (job.mode !== 'auto' && !previous && (candidates.length || resume) && tab.active === false) {
    const activated = await chrome.tabs.update(job.tabId, {active: true}).catch(() => null);
    if (activated?.windowId !== job.windowId || canonicalPostingUrl(activated?.url) !== job.canonical) {
      throw new Error('The original job could not be brought into view.');
    }
  }
  if (previous) {
    const retained = previousResult && new Set(previousResult.outcomes.map(answer => answer.status === 'retained' ? answer.id : null));
    const previousCandidates = new Map(fillableAnswers(previous)
      .filter(answer => !retained || retained.has(answer.id)).map(answer => [answer.signature, answer.value]));
    const answersById = new Map(preview.answers.map(answer => [answer.id, answer]));
    const writes = [], verifyOnly = [], pending = [];
    for (const answer of candidates) {
      const resolved = answersById.get(answer.id);
      const prior = previousCandidates.get(answer.signature);
      const unchanged = Array.isArray(answer.value) ? Array.isArray(prior) && prior.length === answer.value.length
        && answer.value.every(value => prior.includes(value)) : prior === answer.value;
      if (resolved?.confirmed_voluntary_selection === true && resolved.status === 'confirmed') {
        // Recheck the live widget even if an earlier refresh proposed the same selection without filling it.
        writes.push(answer);
      } else if (resolved?.status === 'draft' && resolved.fill_approved === true) {
        writes.push(answer);
      } else if (unchanged) {
        verifyOnly.push(answer);
      } else if (resolved?.status === 'confirmed' || resolved?.discretionary === true) {
        writes.push(answer);
      } else {
        pending.push(answer);
      }
    }
    return fillWithResume(preview, resume, sendResume, canContinue, writes, verifyOnly, pending, onProgress, job);
  }
  return fillWithResume(preview, resume, sendResume, canContinue, candidates, undefined, undefined, onProgress, job);
}

async function fillWithResume(preview, resume, sendResume, canContinue, candidates, verifyOnly, pending, onProgress, job) {
  const requiredResume = resume && preview.fields.find(field => field.id === resume.id)?.required;
  const first = new Set(preview.fields.filter(field => field.required || /^(?:email|email address)$/i.test(field.question?.trim())).map(field => field.id));
  const optional = requiredResume ? candidates.filter(answer => !first.has(answer.id)) : [];
  if (!await canContinue()) throw new Error('Preparation paused for review.');
  const fill = (values, verified, held) => fillPreview(preview, values, verified, held, onProgress, canContinue, job);
  let result = await fill(optional.length ? candidates.filter(answer => first.has(answer.id)) : candidates, verifyOnly, pending);
  const deferred = () => optional.map(({id}) => ({id, status: 'pending'}));
  if (!resume || result.changed || result.followUp || !await canContinue()) {
    return {...result, outcomes: [...result.outcomes, ...deferred()]};
  }
  onProgress('checking-resume');
  const attachment = await fillApprovedResume(preview, resume, sendResume, canContinue);
  const onCounts = counts => onProgress(undefined, counts);
  if (optional.length && await canContinue()) {
    // A résumé widget can change while the other controls stay on the same reviewed form.
    const rechecked = attachment.status === 'changed' ? await measureForm(preview, onCounts) : null;
    const stillBound = attachment.status !== 'changed' || rechecked.changed === false && Array.isArray(rechecked.signatures);
    if (stillBound && await canContinue()) {
      const rest = await fill(optional);
      result = {...rest, outcomes: [...result.outcomes, ...rest.outcomes]};
    } else {
      result.outcomes.push(...deferred());
    }
  } else {
    result.outcomes.push(...deferred());
  }
  const retained = new Set(result.outcomes.filter(item => item.status === 'retained').map(item => item.id));
  const verifyAgain = ['retained', 'upload-unverified', 'upload-rejected', 'existing-attachment'].includes(attachment.status)
    ? fillableAnswers(preview).filter(answer => retained.has(answer.id)) : [];
  let outcomes = result.outcomes;
  onProgress('validating-form');
  if (verifyAgain.length) {
    const check = await executeOnReviewedForm(preview, 'verify', verifyAgain).catch(() => ({outcomes: []}));
    const byId = new Map(check.outcomes.map(row => [row.id, row.status]));
    outcomes = outcomes.map(row => retained.has(row.id) ? {...row, status: byId.get(row.id) || 'unverified'} : row);
  }
  const required = await measureForm(preview, onCounts);
  const reviewed = new Set(Object.values(preview.observation.signatures));
  const live = required.signatures;
  const followUp = live && (live.length !== reviewed.size || live.some(signature => !reviewed.has(signature)));
  return {...result, changed: result.changed || Boolean(required.changed) || attachment.status === 'changed',
    remaining: required.remaining ?? null, outcomes: [...outcomes, {id: resume.id, status: attachment.status,
      ...(attachment.reason && {reason: attachment.reason})}],
    completed: required.completed,
    ...(Array.isArray(required.requiredSignatures) && {requiredChanged: requiredFieldsChanged(preview, required)}),
    ...(required.fieldStates && {fieldStates: required.fieldStates, signatures: required.signatures}),
    submitReady: required.submitReady, manual: required.manual,
    ...(followUp ? {followUp} : {})};
}
