import {createImportStatus} from './queue-import.mjs';
import {formFieldProgress} from './form.mjs';
import {createSyncView} from './sync-view.mjs';
import {showVersionBadge} from './update.mjs';
import {applicationBlocker, canParkAside, canReviewLater, preparationProgressKey} from './queue.mjs';
import {queueRevisionKey} from './queue-storage.mjs';
import {nativeHealthKey} from './browser.mjs';
import {detachedWindowId, panelPage} from './panel-window.mjs';
import {activeJob, finalStates, needsAttention, runPreparation, selectRunApplication} from './run-display.mjs';
import {claudeUsagePermission} from './drafting-usage.mjs';

const element = id => document.getElementById(id);
const applicant = element('applicant');
const importStatus = createImportStatus(element);
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === chrome.runtime.id && message?.type === 'queue-import-progress') importStatus.progress(message);
});
const speedApply = element('speed-apply');
const addToQueue = element('queue');
const prepare = element('run');
const connection = element('connection');
const tabs = [...document.querySelectorAll('[role=tab]')];
// Opened as a standalone popup (see "Open as a separate window" in Settings), this page controls a
// different browser window than the one it is drawn in - that window's id travels in the URL, since
// Chrome's side panel enforces a minimum resize width this detached window does not have to.
let windowId = detachedWindowId();
const detached = windowId != null;
const statusNames = {waiting: 'Waiting to open', queued: 'Queued', opening: 'Opening job tab',
  reading: 'Reading form and preparing answers', ready: 'Answers ready', filling: 'Filling reviewed answers',
  filled: 'Ready', attention: 'Needs review', submitting: 'Submitting', checking: 'Checking result', 'manual-submitting': 'Checking result',
  submitted: 'Submitted', uncertain: 'Verify submission', skipped: 'Skipped', deferred: 'Deferred'};
const preparationLabels = {
  starting: 'Starting…', 'checking-history': 'Checking application history…', opening: 'Opening job tab…',
  'reading-form': 'Reading the application form…', 'reading-followup': 'Reading updated questions…',
  'checking-choices': 'Checking form options…', 'loading-context': 'Loading applicant context…',
  classifying: 'Classifying questions…', 'matching-answers': 'Matching saved answers…',
  'searching-evidence': 'Searching work history…', 'waiting-for-codex': 'Waiting for Codex…',
  'waiting-for-ollama': 'Waiting for local Ollama…', 'drafting-ollama': 'Drafting with Ollama…',
  'waiting-for-claude': 'Waiting for Claude Code…', 'drafting-claude': 'Drafting with Claude Code…',
  drafting: 'Drafting with Codex…', 'validating-drafts': 'Checking drafted answers…',
  'rechecking-form': 'Checking for form changes…', filling: 'Filling the form…',
  'filling-and-validating': 'Filling and validating fields…', 'checking-resume': 'Checking the résumé attachment…',
  'validating-form': 'Validating answers on the form…',
};
let mode = 'single';
let view = 'run';
let currentJobs = [];
let verificationRows = [];
function drawVerification(parent, job) {
  const row = verificationRows.find(v => v.id === job.id && v.startedAt === job.startedAt && v.tabId === job.tabId);
  if (!row || finalStates.includes(job.status)) return false;
  const block = append(parent, 'section', '');
  block.className = 'verification-mail';
  append(block, 'strong', 'Email verification required');
  append(block, 'span', row.email);
  if (row.url) {
    const link = append(block, 'a', 'Open matching email ↗');
    link.href = row.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  } else append(block, 'span', row.status === 'waiting' ? 'Waiting for verification email…' : 'No unique match. Check the inbox manually.');
  append(block, 'small', 'Check the sender and enter the code in this job’s tab.');
  return true;
}
let connected = false;
let applicantReadiness = new Map();
let attentionFocus;
let runFocus;
let queuePending = false;
let advancing = false;
let lastRequest = 0;
let preparationProgress;
let displayedApplication;
let clearing = false;
let permissionPending = false;
let roleReady = false;
let connectTask;
let reconnectTimer;
let reconnectFailures = 0;
let maintenance;
const pendingActions = new Set();

element('version').textContent = `Version ${chrome.runtime.getManifest().version}`;
showVersionBadge(element('version-badge'));
const syncView = createSyncView(element,request);

async function request(action, payload = {}) {
  let reply;
  try {
    windowId ??= (await chrome.windows.getCurrent()).id;
    reply = await chrome.runtime.sendMessage({action, windowId, ...payload});
  } catch (error) {
    connectionLost(error.message);
    throw error;
  }
  if (!reply || reply.transport) connectionLost(reply?.error, reply?.retryAfter);
  if (!reply?.ok && reply?.error?.includes('app.offerpath.bid')) {
    syncView.paint({state:'offline'});
    clearSessionView(Error(reply.error));
  }
  if (!reply?.ok) throw new Error(reply?.error || 'OfferPath Bid’s background worker did not respond.');
  return reply.result;
}

function append(parent, tag, text) {
  const item = document.createElement(tag);
  item.textContent = text;
  parent.append(item);
  return item;
}

function addButton(parent, label, action, payload, after) {
  const button = append(parent, 'button', label);
  button.dataset.focusKey = action;
  button.type = 'button';
  const keyFor = details => JSON.stringify([action, details?.id, details?.fieldId]);
  button.disabled = !connected || pendingActions.has(keyFor(payload()));
  button.addEventListener('click', async () => {
    const details = payload();
    const key = keyFor(details);
    if (pendingActions.has(key)) return;
    pendingActions.add(key);
    button.disabled = true;
    notice('');
    try {
      const result = await request(action, details);
      await refresh();
      after?.(result);
    } catch (error) {
      notice(error.message);
    } finally {
      pendingActions.delete(key);
      render(currentJobs);
    }
  });
  return button;
}

function addRetryButton(parent, job) {
  // Retry also stops a job that is opening, reading, preparing answers or filling, and starts it over.
  if (!['ready', 'attention', 'filled', 'queued', 'opening', 'reading', 'filling', 'checking'].includes(job?.status)) return;
  return addButton(parent, 'Retry', 'retry', () => ({id: job.id, useCodex: element('use-codex').checked}));
}

function addGoButton(entry, job, field) {
  const button = addButton(entry, 'Go', 'go-to-answer', () => ({id: job.id, fieldId: field.id}));
  button.dataset.focusKey = `go:${field.id}`;
  button.setAttribute('aria-label', `Go to ${field.question} in the application`);
}

function reviewExpansion(container) {
  return new Map([...container.querySelectorAll('details[data-review]')].map(section => [section.dataset.review, section.open]));
}

function jobMessage(job) {
  if (job.preview && /^\d+ required fields? still open\.$/.test(job.message)) return '';
  return job.message;
}

function reviewSection(parent, title, key, expanded, open = false) {
  const section = append(parent, 'details', '');
  section.dataset.review = key;
  section.open = expanded?.get(key) ?? open;
  const summary = append(section, 'summary', title);
  return {section, summary};
}

function renderAnswers(card, job, expanded, reviewDraftsOnly = false) {
  const {preview, result} = job;
  const byId = new Map(preview.answers.map(answer => [answer.id, answer]));
  const outcomes = new Map((result?.outcomes ?? []).map(item => [item.id, item]));
  const {rows: progress, requiredMeasured, optionalMeasured} = formFieldProgress(preview, result);
  const rows = progress.map(row => ({...row, answer: byId.get(row.field.id), outcome: outcomes.get(row.field.id)}))
    .filter(row => !reviewDraftsOnly || row.answer?.review_required || row.answer?.confirmed_answer_lookup?.found === 'yes');
  const required = rows.filter(row => row.field.required && !row.done);
  const optional = rows.filter(row => !row.field.required && !row.done);
  const savedCount = rows.filter(({answer}) => answer?.memoryId && answer.memoryKind).length;
  const editable = ['ready', 'attention', 'filled'].includes(job.status);
  if (savedCount) {
    const status = append(card, 'p', `${savedCount} ${savedCount === 1 ? 'answer' : 'answers'} saved to memory`);
    status.className = 'remembered-summary';
    status.setAttribute('role', 'status');
  }
  if (result?.remaining === null) append(card, 'p', 'Required fields could not be rechecked.');
  if (result?.manual?.length) append(card, 'p', result.manual.join(' · '));
  if (result?.submitReady === false && !result.manual?.length && !result.remaining?.length) {
    append(card, 'p', 'Check the application’s Submit button and any form messages.');
  }
  const labels = {existing: 'Existing value kept', changed: 'Field changed',
    unsupported: 'Fill unavailable', unverified: 'Value needs review', pending: 'Needs a fresh preview',
    'no-matching-option': 'No matching option on the form', 'ambiguous-options': 'Multiple options matched',
    'selection-not-retained': 'The form did not retain the selection',
    cleared: 'Cleared on the application page',
    review: 'Draft for review', 'upload-rejected': 'The form reported a résumé error',
    'upload-unverified': 'Check whether the application accepted the résumé', 'existing-attachment': 'Existing attachment kept. Check the file shown in the application.',
    'applicant-mismatch': 'The form email must match the selected applicant before résumé upload',
    'resume-unavailable': 'Could not load the approved PDF. Check the linked file and refresh the preview.'};
  function renderRows(list, group) {
    for (const {field, answer, outcome: fill} of group) {
      const outcome = fill?.status;
      const entry = append(list, 'li', '');
      const main = append(entry, 'div', '');
      main.className = 'answer-main';
      append(main, 'strong', field.question);
      const recordedValue = answer?.value ?? answer?.saved_value;
      const value = Array.isArray(recordedValue) ? recordedValue.join(' · ') : recordedValue;
      const saved = answer?.memoryKind === 'structured' ? 'Saved to SQLite'
        : answer?.memoryKind === 'semantic' ? 'Saved to VectorDB' : '';
      const reviewLabel = outcome === 'review' && answer?.status === 'confirmed' ? 'Confirmed answer held for review' : labels[outcome];
      const note = saved || (answer?.draft_value !== undefined ? answer.reason
        : outcome === 'retained' && answer?.editor === 'page' ? 'Captured from the application page' : fill?.reason || reviewLabel)
        || answer?.reason
        || (answer?.status === 'draft' ? 'Draft for review' : '');
      if (value) append(main, 'p', value);
      if (note && note !== value) append(main, 'small', note);
      const lookup = answer?.confirmed_answer_lookup;
      if (lookup?.found === 'yes') {
        const {section: details} = reviewSection(main, 'Saved answer lookup', `lookup-${field.id}`, expanded);
        details.className = 'answer-source';
        append(details, 'small', [lookup.field_key, lookup.param, lookup.method, lookup.confidence,
          lookup.alias, lookup.store, lookup.scope, lookup.answer_id, lookup.applicable, lookup.adapted,
          outcome ?? lookup.filled ?? 'Fill pending'].filter(value => value != null && value !== '').join(' · '));
      }
      const choices = answer?.choices ?? field.choices ?? [];
      if (choices.length || answer?.evidence?.length) {
        const title = choices.length && answer?.evidence?.length ? 'Details' : choices.length ? 'Choices' : 'Sources';
        const {section: source} = reviewSection(main, title, `field-${field.id}`, expanded);
        source.className = 'answer-source';
        if (answer?.evidence?.length) append(source, 'small', answer.evidence.join(' · '));
        if (choices.length) append(source, 'small', choices.join(' · '));
      }
      if (!reviewDraftsOnly && editable && job.tabId != null && preview.observation?.signatures?.[field.id]) addGoButton(entry, job, field);
    }
  }
  for (const [label, key, group, measured, requiredGroup] of [
    ['Required fields', 'open-fields', required, requiredMeasured, true],
    ['Optional fields', 'open-optional-fields', optional, optionalMeasured, false],
  ]) {
    if (!group.length) continue;
    const title = measured ? `${label} still open` : label;
    const {section, summary} = reviewSection(card, title, key, expanded, requiredGroup);
    section.className = 'answer-review answer-group';
    append(summary, 'span', group.length).className = requiredGroup && measured ? 'answer-count amber-text' : 'answer-count';
    renderRows(append(section, 'ul', ''), group);
  }
}


const strokes = {
  settings: '<path d="m9 3-.5 2.5-1.8 1L4.3 6 2.6 9l1.8 1.8v2.3L2.6 15l1.7 3 2.4-.6 1.8 1L9 21h3.5l.6-2.6 1.8-1 2.4.6 1.7-3-1.8-1.9v-2.3L19 9l-1.7-3-2.4.5-1.8-1-.6-2.5z"/><circle cx="10.8" cy="12" r="3"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  bolt: '<path d="m13 2-9 12h7l-1 8 10-12h-7z"/>',
  cursor: '<path d="M5 3v16l4-4 4 6 3-2-4-6 6-1z"/>',
  person: '<circle cx="12" cy="7" r="3.5"/><path d="M5 20v-1a7 7 0 0 1 14 0v1"/>',
  warning: '<path d="M10.5 3.5 2 19a1 1 0 0 0 1 1.5h18a1 1 0 0 0 1-1.5L13.5 3.5a1.7 1.7 0 0 0-3 0ZM12 9v4m0 3v.1"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  refresh: '<path d="M20 8a8 8 0 0 0-14-3L3 8m0-5v5h5m-4 8a8 8 0 0 0 14 3l3-3m-5 0h5v5"/>',
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  check: '<path d="m5 12 4 4 9-9"/>', stop: '<rect x="5" y="5" width="14" height="14" rx="1"/>',
  pause: '<path d="M8 4v16m8-16v16"/>', arrow: '<path d="M3 12h17m-7-7 7 7-7 7"/>',
  external: '<path d="M13 3h8v8m0-8-11 11m0-9H4v15h15v-6"/>',
  leaf: '<path d="M4 20c4-5 7-8 12-11M5 16C2 7 11 5 20 4c-1 9-4 16-13 14"/>',
  file: '<path d="M6 2h8l5 5v14H6zM14 2v6h5"/>',
};
function icon(name) {
  const container = document.createElement('span');
  container.dataset.icon = name;
  container.setAttribute('aria-hidden', 'true');
  return container;
}

function decorate(root) {
  for (const target of root.querySelectorAll('[data-icon]:empty')) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = strokes[target.dataset.icon] ?? '';
    target.append(svg);
  }
}

const applicable = job => !applicant.value || job.applicant === applicant.value;
function description(job) {
  const {hostname, pathname, searchParams} = new URL(job.canonical);
  const [, first, second] = pathname.split('/');
  const tenant = first === 'embed' ? (searchParams.get('for') || second) : first;
  const employer = job.preview?.posting?.employer?.trim() || job.preview?.job?.employer?.trim() || job.priorSubmission?.employer?.trim()
    || job.company || tenant?.replace(/[-_]+/g, ' ').replace(/^./, letter => letter.toUpperCase()) || '';
  return {employer,
    role: job.preview?.posting?.role?.trim() || job.preview?.job?.role?.trim() || job.priorSubmission?.role?.trim() || job.title || 'Job application',
    provider: hostname.includes('ashby') ? 'Ashby' : hostname.includes('lever') ? 'Lever' : 'Greenhouse'};
}

function notice(message) {
  connection.textContent = message;
  connection.hidden = !message;
}

function showPreparedJob(id) {
  runFocus = id;
  render(currentJobs);
  switchView('run');
}

function showPreparationResult(result, id) {
  if (result.started) {
    showPreparedJob(id);
    return;
  }
  if (!result.blockedId) return;
  const blocker = currentJobs.find(job => job.id === result.blockedId);
  const title = blocker ? description(blocker).role : result.blockedBy;
  notice(`Waiting for ${title} to finish before preparing another application.`);
  if (!blocker) return;
  const button = append(connection, 'button', 'View blocking application');
  button.type = 'button';
  button.addEventListener('click', () => {
    const job = currentJobs.find(row => row.id === blocker.id);
    if (!job) return;
    applicant.value = job.applicant;
    attentionFocus = job.id;
    runFocus = job.id;
    updateMode();
    render(currentJobs);
    const showAttention = needsAttention(job) && job.status !== 'uncertain';
    switchView(showAttention ? 'queue' : 'run');
    const target = showAttention ? element('attention-results').querySelector('[data-focused]') : element('current-title');
    if (target) {
      target.tabIndex = -1;
      target.focus();
    }
  });
}

function switchView(next) {
  if (view !== next) element('workspace-content').scrollTop = 0;
  view = next;
  for (const tab of tabs) {
    const selected = tab.id === `tab-${view}`;
    element(tab.getAttribute('aria-controls')).hidden = !selected;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
}

function updateMode() {
  if (speedApply.getAttribute('aria-busy') !== 'true') setSpeedApplyStarting(false);
  element('auto').setAttribute('aria-pressed', String(mode === 'auto'));
  element('single').setAttribute('aria-pressed', String(mode === 'single'));
}

function updateQueueActivity() {
  const importing = element('import-status').dataset.state === 'busy';
  const loading = !element('queue-sync').hidden && element('sync-retry').hidden;
  element('queue-busy').hidden = !(importing || loading);
  element('queue-results').setAttribute('aria-busy', String(importing || loading));
}

function updateQueueActions() {
  updateQueueActivity();
  const input = element('links');
  const hasLinks = Boolean(input.value.trim());
  input.readOnly = queuePending;
  applicant.disabled = !connected || permissionPending || queuePending || clearing;
  element('clear-waiting').disabled = !applicant.value || !connected || clearing || queuePending;
  const unavailable = !connected || clearing || queuePending || permissionPending || !applicant.value;
  speedApply.disabled = unavailable;
  addToQueue.disabled = unavailable || !hasLinks;
  prepare.disabled = unavailable || !hasLinks && !currentJobs.some(job => applicable(job) && job.status === 'waiting');
}

function count(id, value) {
  element(id).textContent = value;
  element(id).hidden = !value;
}

function fieldProgress(id, total, filled) {
  const progress = element(`${id}-progress`);
  const count = element(`${id}-count`);
  const label = filled == null ? '—' : `${filled} / ${total}`;
  if (count.textContent !== label) {
    count.textContent = label;
    if (id === 'required' && total && filled === total) {
      const check = icon('check');
      check.className = 'field-check';
      count.append(check);
    }
  }
  progress.max = total || 1;
  progress.value = total ? filled ?? 0 : filled == null ? 0 : 1;
  progress.hidden = filled == null;
}

function drawFieldProgress(job, liveCounts) {
  const counts = liveCounts ?? (!job?.result && job?.preview?.fieldCounts);
  if (counts) {
    element('current-fields').hidden = false;
    fieldProgress('required', counts.required.total, counts.required.filled);
    fieldProgress('optional', counts.optional.total, counts.optional.filled);
    return;
  }
  const {rows, requiredMeasured, optionalMeasured} = formFieldProgress(job?.preview, job?.result);
  const required = rows.filter(row => row.field.required);
  const optional = rows.filter(row => !row.field.required);
  element('current-fields').hidden = !job || !rows.length && !requiredMeasured && !optionalMeasured;
  fieldProgress('required', required.length, requiredMeasured ? required.filter(row => row.done).length : null);
  fieldProgress('optional', optional.length, optionalMeasured ? optional.filter(row => row.done).length : null);
}

function drawCurrent(job, waiting) {
  const box = element('current-job');
  const details = element('run-details');
  const priorDetails = details.dataset.jobId === job?.id ? reviewExpansion(details) : undefined;
  details.dataset.jobId = job?.id ?? '';
  box.dataset.jobId = job?.id ?? '';
  element('field-actions').dataset.jobId = job?.id ?? '';
  box.replaceChildren();
  const card = append(box, 'div', '');
  card.className = job ? 'job' : 'job empty-job';
  const identity = job ? description(job) : null;
  const title = append(card, 'div', '');
  append(title, 'h3', identity?.role ?? (waiting ? 'Ready for the next job' : applicant.value ? 'No application open' : 'Choose an applicant'));
  const meta = append(title, 'div', '');
  meta.className = 'job-meta';
  append(meta, 'p', identity?.employer ?? (waiting ? 'Your queue has jobs ready to prepare.' : 'Open a job in this tab or add links in Queue.'));
  if (job?.tabId != null) {
    const button = addButton(meta, identity.provider, 'show', () => ({id: job.id}));
    button.className = 'provider';
    button.setAttribute('aria-label', `Open ${identity.provider} job tab`);
    if (identity.provider === 'Greenhouse') {
      const leaf = icon('leaf');
      leaf.className = 'green';
      button.prepend(leaf);
    }
    button.append(icon('external'));
  }
  const status = job?.status === 'checking' ? job.previousStatus : job?.status;
  const ready = element('readiness');
  const attention = job && needsAttention(job);
  ready.hidden = !attention && !['filled', 'submitting', 'submitted', 'skipped'].includes(status);
  ready.dataset.attention = String(Boolean(attention));
  element('readiness-text').textContent = attention ? status === 'uncertain'
    ? job.submissionValidationBlocked ? 'Site blocked Submit' : 'Verify submission' : 'Needs review'
    : ['submitted', 'submitting', 'skipped'].includes(status) ? statusNames[status] : 'Ready';
  ready.replaceChild(icon(attention ? 'warning' : 'check-circle'), ready.firstElementChild);
  const retry = element('retry-current');
  retry.replaceChildren();
  const retryButton = addRetryButton(retry, job);
  retry.hidden = !retryButton;
  retryButton?.prepend(icon('refresh'));
  const trace = element('trace-current');
  trace.replaceChildren();
  trace.hidden = !job?.startedAt;
  if (!trace.hidden) {
    const button = addButton(trace, 'Answer trace', 'open-dashboard', () => ({id: job.id}));
    button.setAttribute('aria-label', 'View latest answer trace for this application');
    button.prepend(icon('file'));
  }
  const defer = element('defer-current');
  defer.replaceChildren();
  defer.hidden = !canReviewLater(job) || job.deferred;
  if (!defer.hidden) {
    addButton(defer, 'Review later', 'review-later', () => ({id: job.id}), () => notice('Saved in Attention for later.'));
  }
  element('field-actions').hidden = retry.hidden && trace.hidden && defer.hidden;
  const jobNotice = element('job-notice');
  const noticeText = element('job-notice-text');
  const message = job && !finalStates.includes(job.status) && jobMessage(job) ? job.message : '';
  const warning = attention || status === 'submitting' && job.submissionProgress ? message : '';
  jobNotice.hidden = !warning;
  if (noticeText.textContent !== warning) noticeText.textContent = warning;
  const retryRecommended = Boolean(retryButton && /timed out|select retry/i.test(warning));
  retryButton?.classList.toggle('primary', retryRecommended);
  const help = element('job-notice-help');
  help.hidden = !retryRecommended;
  if (!help.hidden) help.textContent = 'Retry to read the job form again.';
  const steps = element('steps');
  steps.replaceChildren();
  const {rows, requiredMeasured} = formFieldProgress(job?.preview, job?.result);
  const hasMissingRequired = requiredMeasured && rows.some(row => row.field.required && !row.done);
  const stage = attention ? (job?.result ? hasMissingRequired ? 1 : status === 'uncertain' ? 4 : 3 : 0)
    : ({queued: 0, opening: 0, reading: 1, ready: 1, filling: 1, filled: 4, submitting: 4, 'manual-submitting': 4, submitted: 5})[status] ?? -1;
  const stages = ['Open', 'Required', 'Optional', 'Validate', 'Submit', 'Next'];
  element('stage-progress').hidden = stage < 0 || Boolean(attention && stage === 0 && !rows.length);
  element('current-stage').textContent = stages[stage] ?? '';
  for (const [index, name] of stages.entries()) {
    const step = append(steps, 'li', '');
    step.className = index < stage ? 'done' : index === stage ? 'active' : '';
    if (index === stage) step.setAttribute('aria-current', 'step');
    const dot = append(step, 'span', '');
    dot.className = 'step-dot';
    if (index < stage) dot.append(icon('check'));
    append(step, 'span', name).className = 'step-name';
  }
  details.replaceChildren();
  if (status === 'skipped') {
    append(details, 'p', job.message || 'The application was already recorded in history.');
  } else if (job && !finalStates.includes(job.status)) {
    if (!drawVerification(details,job) && status === 'filled' && job.run !== 'running') append(details, 'p', 'Review and submit in the job tab.');
    if (message && jobNotice.hidden) append(details, 'p', message);
    if (job.preview?.fields) renderAnswers(details, job, priorDetails);
  }
}

function drawList(id, jobs, empty) {
  const box = element(id);
  const queueList = id === 'queue-results';
  const attentionList = id === 'attention-results';
  const canShowActions = queueList || attentionList;
  const expanded = queueList || attentionList
    ? new Map([...box.querySelectorAll('article')].map(card => [card.dataset.jobId, reviewExpansion(card)])) : new Map();
  box.replaceChildren();
  if (!jobs.length) append(box, 'p', empty).className = 'empty';
  for (const job of jobs) {
    const card = append(box, 'article', '');
    card.className = 'detail-card';
    card.dataset.jobId = job.id;
    if (job.id === attentionFocus) {
      card.dataset.focused = '';
      card.tabIndex = -1;
    }
    const {employer, role} = description(job);
    const heading = append(card, 'div', '');
    heading.className = 'detail-heading';
    const identity = append(heading, 'div', '');
    append(identity, 'h2', employer);
    append(identity, 'p', role);
    drawVerification(card,job);
    if (queueList && job.source === 'jobright') append(identity, 'p', 'JobRight');
    if (queueList && job.source === 'shared') append(identity, 'p', 'Shared');
    const status = job.deferred && job.status === 'attention' ? 'Review later'
      : job.status === 'skipped' && job.priorSubmission ? 'Already submitted' : statusNames[job.status] || job.status;
    const badge = append(heading, 'span', status);
    badge.className = needsAttention(job) ? 'badge amber' : job.status === 'submitted' ? 'badge green' : 'badge';
    const message = jobMessage(job);
    if (message && message !== status) append(card, 'p', message);
    if (job.status === 'submitted' && job.updatedAt) append(card, 'small', new Date(job.updatedAt).toLocaleString());
    if (attentionList && job.preview?.answers?.some(answer => answer.review_required || answer.confirmed_answer_lookup?.found === 'yes')) {
      renderAnswers(card, job, expanded.get(job.id), true);
    }
    if (!canShowActions) continue;
    const controls = append(card, 'div', '');
    controls.className = 'actions';
    if (queueList && job.status === 'waiting') {
      addButton(controls, 'Prepare this job', 'next', () => ({id: job.id, applicant: job.applicant}), result => {
        if (result.started || result.blockedId) showPreparationResult(result, job.id);
        else notice('This application is no longer waiting. Check Run or Queue for its status.');
      });
    } else if (job.tabId != null && (queueList || job.deferred)) {
      addButton(controls, 'Show job tab', 'show', () => ({id: job.id}));
    }
    addRetryButton(controls, job);
    controls.hidden = !controls.childElementCount;
    if (queueList && job.preview && !finalStates.includes(job.status)) renderAnswers(card, job, expanded.get(job.id));
  }
}

function renderPreparation() {
  const {stage, fieldCounts} = runPreparation(displayedApplication, preparationProgress);
  const detail = stage ? preparationLabels[stage] ?? preparationLabels.starting : '';
  const status = element('run-loading');
  const text = element('run-loading-text');
  status.hidden = !detail;
  if (text.textContent !== detail) text.textContent = detail;
  drawFieldProgress(displayedApplication, fieldCounts);
}

function render(jobs) {
  const focused = document.activeElement;
  const focusKey = focused?.dataset.focusKey;
  const focusedJob = focused?.closest('[data-job-id]')?.dataset.jobId;
  currentJobs = jobs;
  const rows = jobs.filter(applicable);
  const attention = rows.filter(needsAttention);
  const completed = rows.filter(job => finalStates.includes(job.status));
  const queued = rows.filter(job => !needsAttention(job) && !finalStates.includes(job.status));
  const {current} = selectRunApplication(rows, runFocus);
  displayedApplication = current;
  renderPreparation();
  applicant.title = applicant.selectedOptions[0]?.textContent ?? '';
  count('queue-count', queued.length);
  element('queue-count').setAttribute('aria-label', `${queued.length} in queue`);
  count('attention-count', attention.length);
  element('attention-section').hidden = !attention.length;
  // Another browser may have pending jobs even when this window is empty.

  element('clear-waiting').title = applicant.value
    ? `Clear all jobs for ${applicant.title} across browsers, including submitted, skipped, Review later and Verify submission. Duplicate protection stays on.`
    : 'Select an applicant first.';
  drawCurrent(current, queued.length);
  drawList('queue-results', queued, 'The queue is empty.');
  drawList('attention-results', attention, 'No applications need attention.');
  drawList('history-results', [...completed].reverse(), 'No finished applications in this session.');
  const next = element('next');
  const waiting = queued.some(job => job.status === 'waiting');
  // Go next must not stall on the pilot's own, slower read of whether the current job is done - a human
  // watching the tab already knows. A non-final job can be set aside (its background task, if
  // still running, keeps going and settles on its own) rather than blocking the next application.
  const pauseConfirmation = waiting && canParkAside(current);
  const blocker = applicationBlocker(waiting
    ? jobs.filter(job => !canReviewLater(job) && !(pauseConfirmation && job.id === current.id)) : jobs);
  const addLinks = !waiting;
  const nextText = addLinks ? 'Add job links' : pauseConfirmation ? 'Pause & go next' : 'Go next';
  element('next-text').textContent = nextText;
  next.disabled = advancing || permissionPending || !connected || !addLinks && (!applicant.value || Boolean(blocker));
  next.dataset.pauseConfirmation = String(pauseConfirmation);
  next.title = pauseConfirmation && !next.disabled ? 'Move to the next job while this confirmation is pending.' : '';
  next.hidden = next.disabled && !waiting;
  element('current-actions').hidden = next.hidden && element('field-actions').hidden;
  element('auto').disabled = !connected || permissionPending || !applicant.value;
  element('single').disabled = !connected || permissionPending;

  element('clear').disabled = !completed.length || !connected;
  element('history-actions').hidden = !completed.length;
  updateQueueActions();
  const updatedAt = rows.reduce((latest, job) => Math.max(latest, job.updatedAt ?? 0), 0);
  const lastUpdate = element('last-update');
  lastUpdate.textContent = updatedAt ? new Date(updatedAt).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'}) : '';
  if (updatedAt) lastUpdate.dateTime = new Date(updatedAt).toISOString();
  else lastUpdate.removeAttribute('datetime');
  decorate(document);
  if (focusKey && !focused.isConnected && document.activeElement === document.body) {
    const replacement = [...element(`view-${view}`).querySelectorAll('[data-focus-key]')].find(button =>
      button.dataset.focusKey === focusKey && button.closest('[data-job-id]')?.dataset.jobId === focusedJob
      && button.getClientRects().length);
    (replacement || element(`tab-${view}`)).focus({preventScroll: true});
  }
  return jobs;
}

async function refresh({syncWaiting = false} = {}) {
  const sequence = ++lastRequest;
  const jobs = await request('list', syncWaiting && applicant.value ? {applicant: applicant.value, syncWaiting} : {});
  if (sequence === lastRequest) render(jobs);
  return jobs;
}

async function execute(action, payload) {
  if (pendingActions.has(action)) return;
  pendingActions.add(action);
  notice('');
  try {
    const result = await request(action, payload);
    await refresh();
    return result;
  } catch (error) {
    notice(error.message);
  } finally {
    pendingActions.delete(action);
  }
}

async function selectMode(name) {
  if (permissionPending || !connected || name === mode) return;
  const selected = applicant.value;
  if (name === 'auto' && !selected) return;
  permissionPending = true;
  render(currentJobs);
  try {
    if (name === 'auto') {
      const dialog = element('authorize');
      element('authorization-summary').textContent = `Allow OfferPath Bid to click Submit for ${selected} in this window when an application is ready.`;
      dialog.returnValue = '';
      const approved = new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'start'), {once: true}));
      dialog.showModal();
      if (!await approved || applicant.value !== selected) return;
    }
    const id = displayedApplication?.applicant === selected ? displayedApplication.id : undefined;
    const authorized = await request('set-submission-permission', {applicant: selected, id, authorized: name === 'auto',
      parallel: Number(element('auto-parallel').value)});
    mode = authorized ? 'auto' : 'single';
    updateMode();
    await refresh();
  } catch (error) {
    notice(error.message);
  } finally {
    permissionPending = false;
    render(currentJobs);
  }
}

async function refreshSubmissionMode() {
  const selected = applicant.value;
  const allowed = selected && await request('submission-permission', {applicant: selected});
  if (applicant.value !== selected) return;
  mode = allowed ? 'auto' : 'single';
  updateMode();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  if (changes[preparationProgressKey]) {
    preparationProgress = changes[preparationProgressKey].newValue ?? {};
    if (connected) renderPreparation();
  }
  if (changes[nativeHealthKey]?.newValue?.state === 'offline') {
    const {reason, retryAt} = changes[nativeHealthKey].newValue;
    connectionLost(reason, Math.max(0, retryAt - Date.now()));
  }
  if (windowId != null && changes[`offerPathBrowserRole:${windowId}`]?.newValue === 'scrape') {
    location.replace(panelPage('scrape.html'));
    return;
  }
  if (connected && changes[queueRevisionKey]) refresh().catch(error => notice(error.message));
  if (connected && changes[`offerPathSubmitPermission:${windowId}`]) refreshSubmissionMode().catch(error => notice(error.message));
});
async function prepareQueuedApplication(advance = false, pauseConfirmation = false) {
  const result = await execute('next', {applicant: applicant.value,
    ...(advance && {advance: true, previousId: element('current-job').dataset.jobId, pauseConfirmation})});
  if (!result) return;
  if (result.started || result.blockedId) showPreparationResult(result, result.id);
  else {
    switchView('queue');
    element('links').focus();
    notice('Paste a Greenhouse, Ashby, or Lever job link to prepare an application.');
  }
}
element('next').addEventListener('click', async () => {
  if (queuePending || advancing) return;
  if (currentJobs.some(job => applicable(job) && job.status === 'waiting')) {
    const next = element('next');
    advancing = true;
    next.disabled = true;
    try {
      await prepareQueuedApplication(true, next.dataset.pauseConfirmation === 'true');
    } finally {
      advancing = false;
      render(currentJobs);
    }
    return;
  }
  switchView('queue');
  element('links').focus();
});
element('clear').addEventListener('click', async () => {
  const button = element('clear');
  button.disabled = true;
  await execute('clear', {ids: currentJobs.filter(job => applicable(job) && finalStates.includes(job.status)).map(job => job.id)});
  if (element('history-actions').hidden) element('tab-queue').focus();
  button.disabled = !connected || element('history-actions').hidden;
});
element('clear-waiting').addEventListener('click', async () => {
  if (clearing || !applicant.value) return;
  clearing = true;
  importStatus.reset();
  updateQueueActions();
  element('clear-waiting').disabled = true;
  try {
    const selected = applicant.value;
    const result = await execute('clear-applicant-queue', {applicant: selected});
    if (result) notice(`Cleared ${result.removed} queue entries for ${selected} across browsers, including completed jobs. Duplicate protection stays on.`);
  } finally {
    clearing = false;
    render(currentJobs);
  }
});
const draftProvider = element('draft-provider');
const ollamaModel = element('ollama-model');
const ollamaServer = element('ollama-server');
const ollamaStatus = element('ollama-status');
const testOllama = element('test-ollama');
const inferenceInputs = {temperature: element('ollama-temperature'), num_ctx: element('ollama-context'),
  num_predict: element('ollama-output')};
const draftingEnabled = element('use-codex');
const claudeModel = element('claude-model');
const defaultOllamaServer = 'http://127.0.0.1:11434';

function showDraftSettings(settings) {
  draftingEnabled.checked = settings.enabled !== false;
  draftProvider.value = ['ollama', 'claude'].includes(settings.provider) ? settings.provider : 'codex';
  claudeModel.value = settings.claudeModel || 'sonnet';
  ollamaServer.value = settings.server ?? defaultOllamaServer;
  for (const [key, input] of Object.entries(inferenceInputs)) input.value = settings.options?.[key] ?? '';
  resetOllamaStatus();
  showModelChoices([], settings.model ?? '');
  toggleOllamaModel();
  if (draftProvider.value === 'ollama') listOllamaModels();
}
// A select lists every installed model; a saved model the server no longer reports stays listed and marked.
function showModelChoices(models, selected = ollamaModel.value) {
  const options = models.map(model => new Option(model, model));
  if (selected && !models.includes(selected)) {
    options.unshift(new Option(models.length ? `${selected} (not installed)` : selected, selected));
  }
  if (!options.length) options.push(new Option('Test the connection to list models', ''));
  ollamaModel.replaceChildren(...options);
  ollamaModel.value = selected && options.some(option => option.value === selected) ? selected : options[0].value;
}
let connectionCheck = 0;
function resetOllamaStatus() {
  connectionCheck += 1;
  ollamaStatus.textContent = '';
  testOllama.disabled = false;
}

function getOllamaServer() {
  const value = ollamaServer.value.trim() || defaultOllamaServer;
  const match = /^https?:\/\/(localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::([0-9]{1,5}))?\/?$/i.exec(value);
  const address = match?.[1].toLowerCase();
  const [first, second] = address?.split('.').map(Number) ?? [];
  const privateIp = address === 'localhost' || address === '[::1]' || /^\[f[cd]/.test(address ?? '')
    || first === 127 || first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31;
  if (!match || !privateIp || (match[2] && (+match[2] < 1 || +match[2] > 65535)) || !URL.canParse(value)) {
    ollamaServer.setCustomValidity('Enter a server root at localhost or a private IP address.');
    ollamaServer.reportValidity();
    return null;
  }
  return value.replace(/\/$/, '');
}

function toggleOllamaModel() {
  const ollama = draftProvider.value === 'ollama';
  element('ollama-model-setting').hidden = !ollama;
  element('claude-model-setting').hidden = draftProvider.value !== 'claude';
  ollamaModel.required = ollama && draftingEnabled.checked;
  ollamaModel.setCustomValidity('');
  ollamaServer.setCustomValidity('');
}
const readDraftSettings = async () => (await chrome.storage.local.get('offerPathDrafting')).offerPathDrafting ?? {};

const usageButton = element('refresh-drafting-usage');
const usagePercent = new Intl.NumberFormat(undefined, {maximumFractionDigits: 1});
let usageRefresh = 0;

function showDraftingUsage(target, {windows = [], status}) {
  target.replaceChildren();
  for (const {label, usedPercent, resetsAt, resetText} of windows) {
    const row = append(target, 'div');
    row.className = 'usage-window';
    const title = append(row, 'div');
    title.className = 'usage-window-label';
    append(title, 'span', label);
    append(title, 'strong', `${usagePercent.format(usedPercent)}% used`);
    const progress = append(row, 'progress');
    progress.max = 100;
    progress.value = usedPercent;
    progress.setAttribute('aria-label', `${label} used`);
    if (resetText) {
      append(row, 'small', resetText);
    } else if (Number.isFinite(resetsAt) && resetsAt > 0) {
      const resets = new Date(resetsAt * 1000);
      append(row, 'small', `Resets ${resets.toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})}`);
    }
  }
  if (status) append(target, 'p', status);
}

async function refreshDraftingUsage(refresh = false, permission = Promise.resolve()) {
  const generation = ++usageRefresh;
  usageButton.disabled = refresh;
  await Promise.all(['codex', 'claude'].map(async provider => {
    const target = element(`${provider}-usage`);
    showDraftingUsage(target, {status: 'Loading usage…'});
    let result;
    try {
      if (provider === 'claude') await permission;
      result = await request('drafting-usage', {provider, refresh});
    } catch {
      result = {status: 'Usage unavailable. Try refreshing.'};
    }
    if (generation === usageRefresh) showDraftingUsage(target, result);
  }));
  if (generation === usageRefresh) usageButton.disabled = false;
}

usageButton.addEventListener('click', () => {
  const permission = chrome.permissions.request(claudeUsagePermission).catch(() => false);
  void refreshDraftingUsage(true, permission);
});
element('dismiss-settings').addEventListener('click',()=>element('settings-dialog').close());
element('settings').addEventListener('click', async () => {
  await readDraftSettings().then(showDraftSettings)
    .catch(error => notice(error.message));
  element('settings-dialog').showModal();
  void refreshDraftingUsage();
});
draftProvider.addEventListener('change', () => {
  toggleOllamaModel();
  if (draftProvider.value === 'ollama') listOllamaModels();
});
draftingEnabled.addEventListener('change', toggleOllamaModel);
element('settings-dialog').addEventListener('close', () =>
  readDraftSettings().then(showDraftSettings).catch(error => notice(error.message)));
element('save-settings').addEventListener('click', async event => {
  event.preventDefault();
  const model = ollamaModel.value.trim();
  if (ollamaModel.required && !/^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model)) {
    ollamaModel.setCustomValidity('Enter the installed Ollama model name and tag.');
    ollamaModel.reportValidity();
    return;
  }
  const settings = {provider: draftProvider.value, model, enabled: draftingEnabled.checked, claudeModel: claudeModel.value};
  if (settings.provider === 'ollama') {
    settings.server = getOllamaServer();
    if (!settings.server) return;
    settings.options = {};
    for (const [key, input] of Object.entries(inferenceInputs)) {
      if (!input.checkValidity()) {
        input.closest('details').open = true;
        input.reportValidity();
        return;
      }
      if (input.value !== '') settings.options[key] = input.valueAsNumber;
    }
  } else {
    settings.server = ollamaServer.value;
    settings.options = Object.fromEntries(Object.entries(inferenceInputs)
      .filter(([, input]) => input.value !== '' && input.checkValidity()).map(([key, input]) => [key, input.valueAsNumber]));
  }
  try {
    await chrome.storage.local.set({offerPathDrafting: settings});
    element('settings-dialog').close();
  } catch (error) {
    notice(error.message);
  }
});
ollamaModel.addEventListener('change', () => ollamaModel.setCustomValidity(''));
ollamaServer.addEventListener('input', () => {
  ollamaServer.setCustomValidity('');
  resetOllamaStatus();
});
testOllama.addEventListener('click', () => listOllamaModels());
async function listOllamaModels() {
  const server = getOllamaServer();
  if (!server) return;
  const check = ++connectionCheck;
  testOllama.disabled = true;
  ollamaStatus.textContent = 'Testing connection…';
  try {
    const {models} = await request('ollama-test', {server});
    if (check !== connectionCheck) return;
    const saved = ollamaModel.value;
    const selected = !saved.includes(':') && models.includes(saved + ':latest') ? saved + ':latest' : saved;
    showModelChoices(models, selected || models[0] || '');
    ollamaStatus.textContent = !models.length ? 'Connected. No local models are installed.'
      : selected && !models.includes(selected) ? 'Connected. The saved model is not installed on this server; choose another.'
        : `Connected. ${models.length} installed model${models.length === 1 ? '' : 's'} listed.`;
  } catch (error) {
    if (check === connectionCheck) ollamaStatus.textContent = error.message;
  } finally {
    if (check === connectionCheck) testOllama.disabled = false;
  }
}
for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => switchView(tab.id.slice(4)));
  tab.addEventListener('keydown', event => {
    const target = {Home: 0, End: tabs.length - 1, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length}[event.key];
    if (target === undefined) return;
    event.preventDefault();
    tabs[target].click();
    tabs[target].focus();
  });
}
for (const name of ['auto', 'single']) {
  element(name).addEventListener('click', () => selectMode(name));
}
let syncing;
function syncQueue(includeHandoffs = false) {
  const selected = applicant.value;
  if (!connected || !selected) return;
  if (syncing?.selected === selected && (!includeHandoffs || syncing.includeHandoffs)) return syncing.task;
  const run = syncing = {selected, includeHandoffs};
  const box = element('queue-sync');
  const retry = element('sync-retry');
  const current = () => syncing === run && applicant.value === selected;
  function show(error) {
    if (!current()) return;
    box.hidden = false;
    retry.hidden = !error;
    updateQueueActivity();
    box.querySelector('.run-spinner').hidden = Boolean(error);
    element('sync-label').textContent = error ? `Queue sync failed. ${error.message}` : `Loading jobs for ${selected}…`;
  }
  // Routine five-second polls stay quiet unless a request is slow or fails.
  const timer = includeHandoffs ? null : setTimeout(() => show(), 1500);
  if (includeHandoffs) show();
  run.task = (async () => {
    if (includeHandoffs) await request('sync-scraped-jobs', {applicant: selected});
    if (!current()) return;
    await refresh({syncWaiting: !includeHandoffs});
    if (current()) {
      box.hidden = true;
      updateQueueActivity();
    }
  })().catch(show).finally(() => {
    clearTimeout(timer);
    if (syncing === run) syncing = undefined;
  });
  return run.task;
}
element('sync-retry').addEventListener('click', () => syncQueue(true));

applicant.addEventListener('change', () => {
  syncing = undefined;
  element('queue-sync').hidden = true;
  importStatus.reset();
  render(currentJobs);
  if (mode === 'auto') selectMode('single');
  else refreshSubmissionMode().catch(error => notice(error.message));
  syncQueue(true);
});
const inputRows = () => element('links').value.split(/\r?\n/).filter(line => line.trim());
element('links').addEventListener('input', () => {
  importStatus.reset();
  const count = inputRows().length;
  element('input-count').textContent = count ? `${count} ${count === 1 ? 'row' : 'rows'}` : '';
  updateQueueActions();
});
async function enqueueApplications(button, {current = false, links = []} = {}) {
  if (queuePending || clearing) return;
  if (!applicant.value) {
    applicant.focus();
    return notice('Select an applicant.');
  }
  const selectedApplicant = applicant.value;
  queuePending = true;
  const batchId = links.length ? importStatus.start(links.length, selectedApplicant) : undefined;
  let saved = false;
  if (batchId) {
    button.setAttribute('aria-busy', 'true');
    button.textContent = 'Importing…';
  }
  if (current) setSpeedApplyStarting(true);
  updateQueueActions();
  notice('');
  try {
    const start = button.id !== 'queue';
    if (start && !current && !links.length) {
      return await prepareQueuedApplication();
    }
    const {id, skipped = 0, duplicates = 0, started, blockedId, blockedBy} = await request('enqueue', {
      applicant: selectedApplicant, useCodex: element('use-codex').checked, current, start, links, batchId,
      ...(current && {speed: true, previousId: element('run-details').dataset.jobId})});
    if (current) {
      runFocus = id;
      switchView('run');
      await refresh();
      return;
    }
    saved = true;
    importStatus.finish({skipped, duplicates});
    element('links').value = '';
    element('input-count').textContent = '';
    await refresh();
    if (applicant.value !== selectedApplicant) return;
    if (start && blockedId) showPreparationResult({blockedId, blockedBy});
    else if (start) showPreparedJob();
  } catch (error) {
    if (batchId && !saved) importStatus.finish(null, error.message);
    else notice(error.message);
  } finally {
    if (batchId) {
      button.removeAttribute('aria-busy');
      button.textContent = button === addToQueue ? 'Add to queue' : 'Prepare application';
    }
    queuePending = false;
    if (current) setSpeedApplyStarting(false);
    updateQueueActions();
  }
}

function setSpeedApplyStarting(starting) {
  speedApply.setAttribute('aria-busy', String(starting));
  speedApply.querySelector('[data-icon]').hidden = starting;
  speedApply.querySelector('.run-spinner').hidden = !starting;
  element('speed-apply-label').textContent = starting ? 'Starting…' : mode === 'auto' ? 'Auto apply to current tab' : 'Prepare current tab';
}

speedApply.addEventListener('click', () => enqueueApplications(speedApply, {current: true}));
element('batch').addEventListener('submit', event => {
  event.preventDefault();
  const links = inputRows();
  return enqueueApplications(event.submitter || element('run'), {links});
});

const layoutButton = element('panel-settings');
layoutButton.addEventListener('click', () =>
  chrome.tabs.create({url: 'chrome://settings/appearance', windowId}).catch(error => notice(error.message)));
element('open-dashboard').addEventListener('click', () => execute('open-dashboard'));
const openPanelWindow = element('open-panel-window');
// Chrome will not let a docked side panel resize narrower than its own enforced floor. A detached
// popup window has no such floor, so this is the real way to get this applicant's queue onto a
// genuinely narrow window - useful for running several applicants side by side on one screen.
openPanelWindow.hidden = detached;
openPanelWindow.addEventListener('click', () => execute('open-panel-window'));
const switchToScrape = element('switch-to-scrape');
switchToScrape.addEventListener('click', async () => {
  switchToScrape.disabled = true;
  try {
    await request('scrape-switch-role', {role: 'scrape'});
    location.replace(panelPage('scrape.html'));
  } catch (error) {
    element('settings-dialog').close();
    notice(error.message);
  } finally {
    switchToScrape.disabled = false;
  }
});

async function refreshApplicants() {
  const selected = applicant.value;
  let applicants;
  try {
    applicants = await syncView.read(true);
  } catch (error) {
    clearSessionView(error);
    throw error;
  }
  if (element('first-applicant')) element('first-applicant').hidden = applicants.length > 0;
  const issues = element('profile-issues');
  if (issues) {
    const failed = applicants.filter(a => a.readiness === 'needs_setup');
    issues.hidden = !failed.length;
    issues.textContent = failed.map(a => (a.display || a.name)+' — '+a.setup_issues.join(' ')).join(' · ');
  }
  applicantReadiness = new Map(applicants.map(person => [person.name, person]));
  applicant.replaceChildren(new Option('Select applicant', ''), ...applicants.map(person =>
    new Option((person.display || person.name) + (person.readiness === 'ready' ? '' : ' (needs setup)'), person.name)));
  if (applicantReadiness.has(selected)) applicant.value = selected;
  return applicants;
}

async function reloadApplicants() {
  if (element('refresh-profiles').disabled) return;
  try {
    await refreshApplicants();
    await refreshSubmissionMode();
    await refresh({syncWaiting: Boolean(applicant.value)});
  } catch (error) {
    notice(error.message);
  } finally {
    syncView.updateStatus();
  }
}
function clearSessionView(error) {
  applicant.replaceChildren(new Option('Sign in to OfferPath', ''));
  applicantReadiness.clear();
  element('profile-issues').hidden=true;
  element('profile-issues').textContent='';
  mode='single';
  render([]);
  connectionLost(error.message);
}
element('refresh-profiles').addEventListener('click',()=>connected ? reloadApplicants() : connect());
const syncTimer = setInterval(()=>{
  if (document.hidden) return;
  if (connected) syncView.read(false).catch(clearSessionView);
  if (element('pilot-sync').open) syncView.updateStatus();
},60000);
window.addEventListener('unload',()=>clearInterval(syncTimer),{once:true});
window.addEventListener('focus', () => {
  if (connected) reloadApplicants();
  else connect();
});
updateMode();
readDraftSettings().then(showDraftSettings).catch(error => notice(error.message));
decorate(document);
function connectionLost(reason, retryAfter = 0) {
  verificationRows = [];
  connected = false;
  const chip = element('connection-chip');
  chip.textContent = reason?.includes('app.offerpath.bid') ? 'OfferPath unavailable' : 'Companion unavailable';
  chip.dataset.state = 'offline';
  element('offline-message').textContent = reason || 'The local companion did not respond.';
  element('connection-recovery').hidden = false;
  render(currentJobs);
  if (!reconnectTimer) {
    const delay = Math.max(retryAfter, Math.min(30_000, 1000 * 2 ** Math.min(reconnectFailures++, 5)));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (!connected && !document.hidden) connect();
    }, delay);
  }
}

function connect() {
  if (connectTask) return connectTask;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  connectTask = connectPanel().finally(() => { connectTask = undefined; });
  return connectTask;
}

async function connectPanel() {
  const chip = element('connection-chip');
  const reconnect = element('reconnect');
  const recovery = element('connection-recovery');
  const message = element('offline-message');
  reconnect.disabled = true;
  if (!recovery.hidden) message.textContent = 'Reconnecting…';
  try {
    if (!roleReady) {
      roleReady = await chooseBrowserRole();
      if (!roleReady) return;
    }
    const applicants = await refreshApplicants();
    const jobs = await request('list');
    const lastJob = [...jobs].reverse().find(activeJob) ?? jobs.at(-1);
    if (!applicant.value) {
      if (applicantReadiness.has(lastJob?.applicant)) applicant.value = lastJob.applicant;
      else if (applicants.length === 1) applicant.value = applicants[0].name;
    }
    await refreshSubmissionMode();
    connected = true;
    reconnectFailures = 0;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    chip.textContent = 'Companion connected';
    chip.dataset.state = 'connected';
    const recovering = !recovery.hidden;
    recovery.hidden = true;
    updateMode();
    render(jobs);
    syncQueue(true);
    if (recovering && document.activeElement === document.body) element(`tab-${view}`).focus();
  } catch (error) {
    connectionLost(error.message);
  } finally {
    reconnect.disabled = false;
  }
}
element('reconnect').addEventListener('click', connect);
const browserRoleDialog = element('browser-role-dialog');
async function chooseBrowserRole() {
  const offerPathBrowserRole = await request('browser-role');
  if (offerPathBrowserRole === 'apply') return true;
  if (offerPathBrowserRole === 'scrape') {
    location.replace(panelPage('scrape.html'));
    return false;
  }
  const choices = [element('choose-scrape'), element('choose-apply')];
  browserRoleDialog.addEventListener('cancel', event => event.preventDefault());
  browserRoleDialog.showModal();
  return new Promise(resolve => {
    for (const choice of choices) {
      choice.addEventListener('click', async () => {
        for (const button of choices) button.disabled = true;
        try {
          const role = choice.id === 'choose-apply' ? 'apply' : 'scrape';
          await request('scrape-switch-role', {role});
          if (role === 'scrape') location.replace(panelPage('scrape.html'));
          else browserRoleDialog.close();
          resolve(role === 'apply');
        } catch (error) {
          element('browser-role-error').textContent = error.message;
          for (const button of choices) button.disabled = false;
        }
      });
    }
  });
}

chrome.storage.session.get(preparationProgressKey).then(savedPreparation => {
  preparationProgress ??= savedPreparation[preparationProgressKey] ?? {};
}).catch(error => console.warn('OfferPath Bid could not restore preparation progress:', error.message));
connect();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !connected && !reconnectTimer) connect();
});
let lastMaintenance = 0;
const maintenanceTimer = setInterval(() => {
  if (!connected || document.hidden || maintenance) return;
  const periodic = Date.now() - lastMaintenance >= 5000;
  const awaitingReceipt = currentJobs.some(job => job.status === 'manual-submitting');
  if (!periodic && !awaitingReceipt) return;
  if (periodic) lastMaintenance = Date.now();
  maintenance = (async () => {
    if (periodic) await (applicant.value ? syncQueue() : refresh());
    if (awaitingReceipt || currentJobs.some(job => ['filled', 'attention', 'uncertain'].includes(job.status))) {
      await request('check-receipts');
      if (periodic) {
        const next = await request('pilot-verifications').catch(() => []);
        if (connected && Array.isArray(next) && JSON.stringify(next) !== JSON.stringify(verificationRows)) {
          verificationRows = next;
          render(currentJobs);
        }
      }
    }
  })().catch(error => notice(error.message)).finally(() => { maintenance = undefined; });
}, 500);
window.addEventListener('unload', () => {
  clearTimeout(reconnectTimer);
  clearInterval(maintenanceTimer);
}, {once: true});
