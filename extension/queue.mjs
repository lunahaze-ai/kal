import {canonicalPostingUrl, greenhouseEmbedUrl} from './form.mjs';

const processing = ['queued', 'opening', 'reading', 'filling', 'submitting', 'checking'];
// Steps Retry may stop and start over. Submitting is excluded so a restart never races a submission.
export const RESTARTABLE = ['queued', 'opening', 'reading', 'filling', 'checking'];
export const preparationProgressKey = 'autoBidPreparationV1';
const applicationPending = [...processing, 'ready', 'filled', 'attention', 'uncertain', 'manual-submitting'];
const isProcessing = job => processing.includes(job.status);
const terminal = new Set(['submitted', 'skipped', 'deferred']);
const maySubmit = job => job.mode === 'auto' && job.run === 'running' && !job.deferred;
export const autoCapacity = value => [2, 3, 4, 5].includes(value) ? value : 1;
const capacity = permission => autoCapacity(permission?.parallel);
const submissionMode = permission => permission
  ? {mode: 'auto', run: 'running', runId: permission.id, parallel: capacity(permission)}
  : {mode: 'single', run: null, runId: null, parallel: 1};
const permissionFrom = job => maySubmit(job) ? {id: job.runId, parallel: job.parallel} : null;
const verificationNeeded = 'Complete the site’s verification in the job tab. For email codes, check OfferPath Settings → Bid Pilot.';
const confirmationNeeded = 'Check the original tab for a submission confirmation.';
const submissionRejected = 'The site rejected the submission. Check the application for validation errors.';
const siteSubmitting = 'The site showed that it was submitting. Waiting for confirmation.';
const clickUnconfirmed = 'Submit clicked. No submission response was detected.';
const dispatchUnconfirmed = 'Chrome could not confirm the Submit click. Still watching the original tab for a receipt.';
const legacyBusyMessage = 'The companion is busy. Try again shortly.';
function receiptPendingMessage(job) {
  if (job.submissionProgress === 'site-pending') return siteSubmitting;
  if (job.submissionRetried) return 'Submit was clicked twice. No submission response was detected.';
  if (job.submissionProgress === 'clicked') return clickUnconfirmed;
  if (job.submissionProgress === 'checking') return dispatchUnconfirmed;
  return confirmationNeeded;
}
function validationMessage(receipt) {
  if (receipt?.status === 'blocked:validation' && receipt.field) return `The site marked ${receipt.field} invalid. Check that field in the job tab.`;
  if (receipt === 'blocked:validation') return submissionRejected;
}
const needsInput = (message, status = 'attention') => ({status, message});
const canRecheckAttention = job => job.message !== reviewMessage && !job.result?.submitCheckFailed
  && job.result?.submitReady === true && job.result.remaining?.length === 0
  && !(job.result.requiredChanged ?? job.result.followUp);
function needsReview(preview, result) {
  if ((result.requiredChanged ?? result.followUp) || result.remaining === null || result.remaining?.length || result.submitReady === false) return true;
  const required = new Set(preview.fields?.filter(field => field.required).map(field => field.id));
  if (Array.isArray(result.completed)) {
    const complete = new Set(result.completed);
    if ([...required].some(id => !complete.has(id))) return true;
  }
  if (result.submitReady === true && Array.isArray(result.remaining)) return false;
  if (result.changed) return true;
  return result.submitReady !== true && result.outcomes?.some(item => required.has(item.id) && item.status !== 'retained');
}
const unavailableCodes = new Set(['ineligible:unavailable', 'ineligible:employer_policy']);
const reviewMessage = 'Paused by Speed-apply. Review this application or select Retry.';
const unverifiedManualReceipt = 'A manual submit was observed. Check the original tab for the result.';
const pausedManualReceipt = 'Moved to Attention while the employer’s confirmation is pending.';

// Closing the job's tab is cleanup, never a reason to undo a status already recorded as submitted:
// a synchronous throw here (e.g. no chrome.tabs in this environment) must not escape to the caller.
function closeTab(tabId) {
  try {
    globalThis.chrome?.tabs?.remove(tabId)?.catch?.(error =>
      console.warn('OfferPath Bid could not close a job tab:', error.message));
  } catch (error) {
    console.warn('OfferPath Bid could not close a job tab:', error.message);
  }
}

function recoverJob(job) {
  if (terminal.has(job.status) && job.run === 'running') {
    return {...job, run: null, runId: null};
  }
  if (job.reviewRequested) return {...job, status: 'attention', reviewRequested: false, message: reviewMessage};
  if (job.status === 'checking') return {...job, status: job.previousStatus ?? 'filled'};
  if (job.status === 'submitting') return {...job, status: 'uncertain', message: 'Checking an interrupted submission.'};
  if (job.status === 'reading' && job.tabId != null) return {...job, status: 'queued'};
  if (!['opening', 'reading', 'filling'].includes(job.status)) return job;
  return {...job, status: 'attention', message: 'Chrome interrupted this job. Review its tab before retrying.'};
}

export function hasPendingManualReceipt(job) {
  return Boolean(job.mode) && (job.status === 'manual-submitting'
    || job.status === 'uncertain' && (job.manualReceiptPending === true || job.message === unverifiedManualReceipt));
}

export function hasPendingAutoReceipt(job) {
  return job.mode === 'auto' && ['submitting', 'uncertain'].includes(job.status)
    && Boolean(job.attempt) && Array.isArray(job.receiptBaseline);
}

export function applicationBlocker(jobs) {
  return jobs.find(job => !job.deferred && (Boolean(job.mode) && applicationPending.includes(job.status) || isProcessing(job)));
}

function individualBlocker(jobs) {
  return applicationBlocker(jobs.filter(job => !canReviewLater(job)));
}

export const canReviewLater = job => Boolean(job?.mode) && ['filled', 'attention', 'uncertain'].includes(job.status);

// Any other non-terminal application can be set aside so Go next never has to wait on the pilot's own
// detection of something the human watching the tab can already see for themselves (a submit click,
// a confirmation banner). Its background task, if one is still running, keeps going and lands on
// whatever status it reaches; being deferred just keeps that from blocking the next application.
export const canParkAside = job => Boolean(job?.mode) && !['waiting', 'submitted', 'skipped', 'deferred'].includes(job.status)
  && !canReviewLater(job);

// Jobs kept by one browser profile across all of its windows.
export const MAX_JOBS = 1000;

// SQLite keeps queue metadata and browser trace details. Chrome keeps the live form.
export function queueSavePayload(jobs) {
  return jobs.map(({preview, result, ...job}) => {
    const {employer, role} = preview?.posting ?? {};
    const revision = preview?.binding?.revision;
    const outcomes = revision ? (result?.outcomes ?? []).map(({id, status, elapsedMs, reason}) => ({
      id, status, ...(elapsedMs !== undefined && {elapsedMs}), ...(reason !== undefined && {reason}),
    })) : [];
    const verifiedIds = new Set(outcomes.map(outcome => outcome.id));
    const answers = (preview?.answers ?? []).filter(answer =>
      verifiedIds.has(answer.id) && ['page', 'panel'].includes(answer.editor)).map(({
      id, editor, value, reason, pageAction, memoryKind, memoryScope, memoryId,
    }) => ({id, editor, value, ...(reason !== undefined && {reason}), ...(pageAction !== undefined && {pageAction}),
      ...(memoryKind !== undefined && {memoryKind}), ...(memoryScope !== undefined && {memoryScope}),
      ...(memoryId !== undefined && {memoryId})}));
    if (employer || role || revision) job.preview = {
      ...(employer || role ? {posting: {employer, role}} : {}), ...(revision && {binding: {revision}}),
      ...(answers.length && {answers}),
    };
    if (outcomes.length) job.result = {outcomes};
    return job;
  });
}

// A copy in another window with one of these statuses does not hold the posting.
const UNCLAIMED = ['waiting', 'skipped', 'deferred'];

export function createJobQueue({load, save, clearApplicant, currentRevision, dispatchPending, open, prepare, fill, inspectAnswer, correctAnswer, readPageEdits, showPageEditActions, applyPageAnswer,
  history, submit, verify, formAvailable, watchManual, onPreparationProgress = () => {}, elsewhere = async () => false, claim = async () => true,
  platformClaim, platformDispatch, platformOutcome, checkScope = async () => {},
  canAutoSubmit = async () => true, cancel = async () => {}, limit = 2}) {
  let jobs;
  let transaction = Promise.resolve();
  const active = new Set();
  const checking = new Set();
  const receiptRechecks = new Map();
  const reporting = new Set();
  const interrupted = new Set();
  const activeJobs = new Map();
  const editing = new Set();
  const preparation = new Map();

  function publishPreparation() {
    onPreparationProgress(Object.fromEntries(preparation));
  }

  async function persist(next, previous, options) {
    try {
      await save(next, previous, options);
      jobs = next;
    } catch (error) {
      if (error.reloadQueue) jobs = undefined;
      throw error;
    }
  }

  // A companion clear can change any profile. Serialize reloads with queue mutations.
  function refreshQueue(revision, applicant) {
    const result = transaction.then(async () => {
      if (!applicant && (!jobs || !Number.isSafeInteger(revision) || revision <= currentRevision())) return;
      const cleared = applicant ? await clearApplicant(applicant) : null;
      const previous = jobs ?? [];
      jobs = undefined;
      jobs = await load(previous);
      return cleared;
    });
    transaction = result.catch(() => {});
    return result;
  }

  function update(action, options) {
    const result = transaction.then(async () => {
      if (!jobs) {
        const saved = await load() ?? [];
        const recovered = saved.map(job => activeJobs.has(job.id) ? job : recoverJob(job));
        if (recovered.some((job, index) => job !== saved[index])) await persist(recovered, saved);
        else jobs = saved;
      }
      if (interrupted.size) {
        const recovered = jobs.map(job => interrupted.has(job.id)
          ? recoverJob(job.status === 'reading' ? {...job, tabId: null} : job) : job);
        if (recovered.some((job, index) => job !== jobs[index])) await persist(recovered, jobs);
        interrupted.clear();
      }
      const next = [...jobs];
      const output = await action(next);
      if (next.length !== jobs.length || next.some((job, index) => job !== jobs[index])) {
        await persist(next, jobs, options?.(output));
      }
      return output;
    });
    transaction = result.catch(() => {});
    return result;
  }

  function replace(rows, id, patch) {
    const index = rows.findIndex(job => job.id === id);
    if (index < 0) throw new Error('This job is no longer in the queue.');
    const current = rows[index];
    const resetUsage = Object.hasOwn(patch, 'startedAt') && patch.startedAt !== current.startedAt;
    const settled = terminal.has(patch.status) ? {run: null, runId: null, waitingForForm: false} : {};
    return rows[index] = {...current, ...(resetUsage ? {modelCalls: 0, modelUsage: []} : {}), ...patch, ...settled,
      updatedAt: Math.max(Date.now(), (current.updatedAt ?? 0) + 1)};
  }

  function finishReview(rows, id, patch = {}) {
    if (!rows.find(job => job.id === id)?.reviewRequested) return false;
    replace(rows, id, {...patch, status: 'attention', reviewRequested: false, message: reviewMessage});
    return true;
  }

  function claimInProfile(rows, job) {
    const current = rows.find(row => row.id === job.id);
    if (!current) return 'gone';
    const same = row => row.id !== job.id && row.applicant === job.applicant && row.canonical === job.canonical
      && row.mode && row.windowId !== job.windowId;
    // Two windows can reach opening/reading together. The first transaction grants the claim.
    if (rows.some(row => same(row) && !UNCLAIMED.includes(row.status)
        && (row.profileClaimed || !['queued', 'opening', 'reading'].includes(row.status)))) return 'taken';
    if (!current.profileClaimed) replace(rows, job.id, {profileClaimed: true});
    // Waiting copies in the other windows leave once this window starts the job.
    const keep = rows.filter(row => !(same(row) && row.status === 'waiting'));
    rows.splice(0, rows.length, ...keep);
    return 'claimed';
  }

  async function parentAction(job, action) {
    const current = await update(rows => {
      const item = owned(rows, job.windowId, job.id);
      const operations = item.platform.operations ?? {};
      if (operations[action]) return item;
      return replace(rows, item.id, {platform: {...item.platform, operations: {...operations, [action]: crypto.randomUUID()}}});
    });
    const reply = await platformClaim(current, action, current.platform.operations[action]);
    if (!reply?.attemptId || current.platform.attemptId && current.platform.attemptId !== reply.attemptId) {
      throw new Error('The parent did not confirm this application attempt.');
    }
    return update(rows => {
      const item = owned(rows, job.windowId, job.id);
      return replace(rows, item.id, {platform: {...item.platform, attemptId: reply.attemptId}});
    });
  }

  function advanceApplication(rows, job) {
    if (!job.mode || job.deferred || !Number.isInteger(job.windowId)) return;
    startApplication(rows, job.windowId, job.applicant, undefined, true, {previousId: job.id}, job.draftSettings, permissionFrom(job));
  }

  async function finishUnavailablePosting(job, status, message, priorSubmission) {
    const closing = await update(rows => {
      const current = rows.find(row => row.id === job.id && row.windowId === job.windowId);
      if (!current || finishReview(rows, job.id)) return;
      const continueQueue = current.mode && current.autoAdvance;
      const close = status === 'skipped' && continueQueue && current.openedByQueue ? current.tabId : null;
      replace(rows, job.id, {status, message, reviewRequested: false,
        ...(priorSubmission && {priorSubmission}), ...(close != null && {tabId: null}),
        ...(continueQueue && status === 'attention' && {deferred: true})});
      if (continueQueue) advanceApplication(rows, current);
      return close;
    });
    if (closing != null) closeTab(closing);
  }

  async function process(job, report) {
    if (await update(rows => finishReview(rows, job.id))) return;
    if (job.mode && job.autoAdvance
        && (!canonicalPostingUrl(job.canonical) || canonicalPostingUrl(job.url ?? job.canonical) !== job.canonical)) {
      return finishUnavailablePosting(job, 'skipped', 'The link does not point to a supported job posting.');
    }
    if (job.mode) {
      await checkScope(job);
      report('checking-history');
      const prior = await history(job, 'Lookup');
      if (prior.result !== 'clear' && !['unused', 'not_submitted'].includes(prior.record?.status)) {
        const duplicate = prior.record?.status === 'submitted';
        const priorSubmission = duplicate ? {employer: prior.record.employer, role: prior.record.role} : undefined;
        const message = duplicate ? 'Application history already contains a submitted record for this posting.'
          : 'An earlier submission for this posting has an unresolved outcome.';
        return finishUnavailablePosting(job, duplicate ? 'skipped' : 'attention', message, priorSubmission);
      }
      // Windows of this profile share one queue owner, so claim between them here.
      if (job.canonical) {
        const local = await update(rows => claimInProfile(rows, job));
        if (local === 'gone') return;
        if (local === 'taken') {
          return finishUnavailablePosting(job, 'skipped', 'Another window took this application.');
        }
      }
      // Claim the posting in the shared queue so no other browser opens it at the same time.
      if (!job.platform && job.canonical && !await claim(job)) {
        return finishUnavailablePosting(job, 'skipped', 'Another browser took this application.');
      }
      // Another browser profile may already be working on this applicant's posting.
      if (await elsewhere(job)) {
        return finishUnavailablePosting(job, 'attention', 'This application is already in progress in another browser.');
      }
    }
    if (await update(rows => finishReview(rows, job.id))) return;
    if (job.platform) {
      if (!job.platform.attemptId) job = await parentAction(job, 'claim');
      job = await parentAction(job, 'expose');
      if (await update(rows => finishReview(rows, job.id))) return;
    }
    if (job.tabId == null) {
      await update(rows => owned(rows, job.windowId, job.id));
      report('opening');
      const tabId = await open(job);
      try {
        job = await update(rows => {
          owned(rows, job.windowId, job.id);
          const tab = {tabId, openedByQueue: true};
          return finishReview(rows, job.id, tab) ? null : replace(rows, job.id, {...tab, status: 'reading'});
        });
      } catch (error) {
        closeTab(tabId);
        throw error;
      }
      if (!job) return;
    }
    report('reading-form');
    const preview = await prepare(job, report, () => update(rows => {
      const current = rows.find(row => row.id === job.id);
      return current?.status === 'reading' && current.startedAt === job.startedAt && !current.reviewRequested;
    }));
    await update(rows => {
      owned(rows, job.windowId, job.id);
      const reviewed = {preview,
        modelCalls: (job.modelCalls ?? 0) + (preview.modelCalls ?? 0),
        modelUsage: [...(job.modelUsage ?? []), ...(preview.modelUsage ? [preview.modelUsage] : [])]};
      if (!finishReview(rows, job.id, reviewed)) replace(rows, job.id, {...reviewed, status: 'ready', message: ''});
    });
  }

  async function pump() {
    const reserved = await update(rows => {
      const openingLimit = rows.reduce((max, job) => maySubmit(job) && job.status === 'queued'
        ? Math.max(max, capacity(job)) : max, limit);
      const opens = rows.filter(job => job.windowId != null && job.status === 'queued' && !job.deferred)
        .slice(0, Math.max(0, openingLimit - rows.filter(job => ['opening', 'reading'].includes(job.status)).length))
        .map(job => replace(rows, job.id, {status: job.tabId == null ? 'opening' : 'reading'}));
      const fills = rows.filter(job => job.windowId != null && job.mode && !editing.has(job.id) && job.status === 'ready' && !job.deferred)
        .map(job => replace(rows, job.id, {status: 'filling'}));
      const dispatching = new Set(rows.filter(job => !job.deferred && ['submitting', 'manual-submitting'].includes(job.status))
        .map(job => job.windowId));
      const submissions = [];
      for (const job of rows) {
        if (job.windowId == null || dispatching.has(job.windowId) || !maySubmit(job) || editing.has(job.id)) continue;
        if (job.status !== 'filled' && !(job.status === 'attention' && canRecheckAttention(job))) continue;
        dispatching.add(job.windowId);
        submissions.push(replace(rows, job.id, {status: 'submitting'}));
      }
      return {opens, fills, submissions};
    });
    for (const job of reserved.opens) track(job, async report => {
      try {
        await process(job, report);
      } catch (error) {
        const code = error.code ?? error.message;
        if (code === 'blocked:challenge') {
          return update(rows => {
            const current = rows.find(row => row.id === job.id && row.windowId === job.windowId);
            if (current && !finishReview(rows, job.id)) {
              replace(rows, job.id, {...needsInput(verificationNeeded), waitingForForm: true});
            }
          });
        }
        if (!job.mode || !job.autoAdvance) throw error;
        if (unavailableCodes.has(code)) return finishUnavailablePosting(job, 'skipped', error.message);
        if (code === 'form_not_ready') return finishUnavailablePosting(job, 'attention', error.message);
        throw error;
      }
    });
    for (const job of reserved.fills) track(job, report => fillAndValidate(job, report));
    for (const job of reserved.submissions) track(job, () => submitAndVerify(job), 'uncertain');
  }

  function track(job, run, failure = 'attention') {
    let progress;
    const report = (stage = progress?.stage, fieldCounts = progress?.fieldCounts) => {
      if (!active.has(task)) return;
      if (progress?.stage === stage && JSON.stringify(progress?.fieldCounts) === JSON.stringify(fieldCounts)) return;
      progress = {startedAt: job.startedAt ?? null, stage, ...(fieldCounts && {fieldCounts})};
      preparation.set(job.id, progress);
      publishPreparation();
    };
    const task = Promise.resolve().then(() => run(report)).catch(async error => {
      try {
        await update(rows => {
          // Retry replaces the ID, so an abandoned task cannot overwrite a newer attempt.
          const current = rows.find(row => row.id === job.id && row.windowId === job.windowId);
          if (!current || finishReview(rows, job.id)) return;
          replace(rows, job.id, {status: failure, message: error.message});
        });
      } catch (writeError) {
        interrupted.add(job.id);
        console.error('OfferPath Bid could not save the interrupted job:', writeError.message);
      }
    })
      .finally(() => {
        active.delete(task);
        const remaining = activeJobs.get(job.id) - 1;
        if (remaining) activeJobs.set(job.id, remaining);
        else activeJobs.delete(job.id);
        if (progress && preparation.get(job.id) === progress) {
          preparation.delete(job.id);
          publishPreparation();
        }
      });
    active.add(task);
    activeJobs.set(job.id, (activeJobs.get(job.id) ?? 0) + 1);
    task.then(pump, console.error).catch(console.error);
    return task;
  }

  function owned(rows, windowId, id) {
    const job = rows.find(job => job.id === id && job.windowId === windowId);
    if (!job) throw new Error('This job belongs to a different window or was cleared.');
    return job;
  }

  async function editJob(select, work, apply) {
    const job = await update(rows => {
      const selected = select(rows);
      if (editing.has(selected.id)) throw new Error('An edit is already being saved for this job.');
      editing.add(selected.id);
      return selected;
    });
    try {
      const result = await work(job);
      return await update(rows => {
        const current = select(rows);
        if (current.preview !== job.preview || current.startedAt !== job.startedAt) {
          throw new Error('This application changed while the edit was saving. Review the page before trying again.');
        }
        return apply(rows, current, result);
      });
    } finally {
      editing.delete(job.id);
    }
  }

  function editable(rows, windowId, id) {
    const job = owned(rows, windowId, id);
    if (!job.preview || !['ready', 'attention', 'filled'].includes(job.status)
        || rows.some(row => row.tabId === job.tabId && row.status === 'filling')) {
      throw new Error('Wait until this form is ready before editing an answer.');
    }
    return job;
  }

  function applyPageEdits(rows, job, {edits, validation, matches, preview: refreshed}, scan = false) {
    if (!Array.isArray(edits) || !Array.isArray(validation?.completed) || !Array.isArray(validation?.remaining)) {
      return 0;
    }
    const rebound = refreshed && refreshed.binding.revision !== job.preview.binding.revision;
    let preview = job.preview;
    let priorOutcomes = job.result?.outcomes || [];
    if (rebound) {
      const signatures = job.preview.observation.signatures;
      const oldIds = new Map();
      for (const [id, signature] of Object.entries(signatures)) {
        oldIds.set(signature, oldIds.has(signature) ? null : id);
      }
      const oldAnswers = new Map(job.preview.answers.map(answer => [answer.id, answer]));
      const ids = new Map();
      for (const [id, signature] of Object.entries(refreshed.observation.signatures)) {
        const oldId = oldIds.get(signature);
        if (oldId) ids.set(oldId, id);
      }
      preview = {...refreshed, applicantEmail: job.preview.applicantEmail, answers: refreshed.answers.map(answer => {
        const prior = oldAnswers.get(oldIds.get(refreshed.observation.signatures[answer.id]));
        return prior ? {...prior, id: answer.id} : answer;
      })};
      priorOutcomes = priorOutcomes.filter(item => ids.has(item.id)).map(item => {
        const id = ids.get(item.id);
        return {...item, id, status: item.status === 'retained' && !validation.completed.includes(id) ? 'unverified' : item.status};
      });
    }
    const before = new Map(preview.answers.map(answer => [answer.id, answer]));
    const previousOutcomes = new Map(priorOutcomes.map(item => [item.id, item.status]));
    const recorded = new Map();
    for (const edit of edits.slice(0, 100)) {
      const prior = before.get(edit.id);
      if (!prior || preview.observation.signatures[edit.id] !== edit.signature) continue;
      const value = edit.value;
      if (typeof value === 'string' ? value.length > 2000 : !Array.isArray(value) || value.length > 100
          || value.some(option => typeof option !== 'string' || option.length > 300)) continue;
      const blank = !value.length;
      const verified = !blank && edit.verified === true && (!matches || validation.completed.includes(edit.id));
      const sameValue = JSON.stringify(prior.value) === JSON.stringify(value);
      const status = verified ? 'retained' : blank ? 'cleared' : 'unverified';
      if (sameValue && (prior.status === 'manual-entry' && previousOutcomes.get(edit.id) === status
          || scan && prior.status !== 'manual-entry' && previousOutcomes.get(edit.id) === 'retained')) continue;
      if (scan && blank && previousOutcomes.get(edit.id) !== 'retained' && prior.status !== 'manual-entry') continue;
      recorded.set(edit.id, {answer: {id: edit.id, status: 'manual-entry', editor: 'page', value, evidence: ['Edited on application page'],
        ...(Array.isArray(prior.choices) && {choices: prior.choices}),
        reason: blank ? 'Cleared on the application page.' : verified ? '' : 'The form has not validated this value.'},
      outcome: {id: edit.id, status}});
    }
    const progressChanged = Array.isArray(validation.fieldStates) && (
      JSON.stringify(validation.fieldStates) !== JSON.stringify(job.result?.fieldStates)
      || JSON.stringify(validation.signatures) !== JSON.stringify(job.result?.signatures));
    const readinessChanged = validation.submitReady !== job.result?.submitReady
      || JSON.stringify(validation.remaining) !== JSON.stringify(job.result?.remaining) || !matches !== Boolean(job.result?.followUp)
      || JSON.stringify(validation.manual) !== JSON.stringify(job.result?.manual)
      || matches && validation.submitReady && job.result?.changed;
    if (!recorded.size && !rebound && !progressChanged && !readinessChanged) return 0;
    const outcomes = new Map(priorOutcomes.map(item => [item.id, item]));
    for (const [id, item] of recorded) outcomes.set(id, item.outcome);
    // Native field indices can shift when an answer reveals another control.
    const completed = matches ? validation.completed : [...new Set([...(job.result?.completed ?? [])
      .filter(id => !recorded.has(id)), ...[...recorded.values()].filter(item => item.outcome.status === 'retained')
      .map(item => item.outcome.id)])];
    const requiredSignatures = new Set(preview.fields?.filter(field => field.required).map(field => preview.observation.signatures[field.id]));
    const requiredChanged = Array.isArray(validation.requiredSignatures)
      ? requiredSignatures.size !== validation.requiredSignatures.length || validation.requiredSignatures.some(signature => !requiredSignatures.has(signature))
      : matches !== true;
    const result = {...job.result, ...validation, changed: matches !== true, requiredChanged,
      completed, outcomes: [...outcomes.values()], followUp: matches !== true};
    const attention = requiredChanged || validation.remaining.length || !validation.submitReady;
    const inSubmission = job.status === 'manual-submitting';
    replace(rows, job.id, {preview: {...preview, answers: preview.answers.map(answer => recorded.get(answer.id)?.answer ?? answer)},
      result, status: inSubmission ? job.status : attention ? 'attention' : 'filled',
      message: inSubmission ? job.message : requiredChanged ? 'The page changed. Refresh the preview for newly revealed required fields.'
        : validation.remaining.length ? `${validation.remaining.length} required fields still open.`
          : validation.manual?.[0] || (recorded.size ? 'Page edits captured.' : '')});
    return recorded.size;
  }

  function pageEditJob(rows, message, sender, anyRevision = false) {
    const job = rows.find(row => row.id === message.id && row.tabId === sender.tab?.id
      && row.windowId === sender.tab.windowId);
    const binding = job?.preview?.binding;
    if (!job?.mode || binding?.document_id !== sender.documentId || binding?.frame_id !== sender.frameId
        || (!anyRevision && binding?.revision !== message.revision)
        || rows.some(row => row.tabId === job.tabId && row.status === 'filling')) return;
    return job;
  }

  async function displayPageActions(job) {
    if (job && showPageEditActions) await showPageEditActions(job).catch(() => {});
  }

  async function closeConfirmedTab(job) {
    const tabs = globalThis.chrome?.tabs;
    if (!tabs || job?.mode !== 'auto' || !job.openedByQueue || job.tabId == null || !job.attempt
        || hasPendingManualReceipt(job)) return;
    try {
      // History and the queue have committed. Recheck the live page in case the user
      // navigated away while the companion was recording the receipt.
      const tab = await tabs.get(job.tabId);
      if (tab.windowId !== job.windowId || tab.pinned || tab.pendingUrl || !tab.url) return;
      if (await verify(job, 0) !== true) return;
      const siblings = await tabs.query({windowId: job.windowId});
      const current = siblings.find(item => item.id === job.tabId);
      if (siblings.length < 2 || !current || current.pinned || current.pendingUrl || current.url !== tab.url) return;
      if (jobs?.some(row => row.tabId === job.tabId && row.id !== job.id && !terminal.has(row.status))) return;
      await tabs.remove(job.tabId);
    } catch (error) {
      // A closed tab or failed cleanup must never trigger another submission.
      console.warn('OfferPath Bid could not close the confirmed tab:', error.message);
    }
  }

  async function submitAndVerify(job) {
    const {id, windowId, runId, tabId} = job;
    const set = patch => update(rows => replace(rows, id, patch));
    const running = async () => await canAutoSubmit(job) && update(rows => {
      const current = rows.find(row => row.windowId === windowId && row.id === id);
      return current?.status === 'submitting' && current.tabId === tabId && maySubmit(current) && current.runId === runId;
    });
    const resetReceipt = {attempt: null, receiptUrl: null, receiptBaseline: null, submissionProgress: null};
    const stoppedBeforeClick = async () => {
      const permitted = await canAutoSubmit(job);
      return update(rows => {
        const current = rows.find(row => row.windowId === windowId && row.id === id);
        if (!current) return;
        const state = tabId != null && current.tabId == null
          ? needsInput('The job tab closed. Select Retry to reopen it.') : {status: 'filled'};
        const revoked = !permitted && current.runId === runId || current.run === 'stopped';
        return replace(rows, id, {...state, ...resetReceipt, ...(revoked && submissionMode(null))});
      });
    };
    if (!await running()) return stoppedBeforeClick();
    const blocked = message => ({...needsInput(message), result: {...job.result, submitCheckFailed: true}});
    let validation;
    try {
      await checkScope(job);
      validation = await submit(job, true);
    } catch (error) {
      return set(blocked(error.message));
    }
    if (!validation.ready) return set(blocked(validation.reason || 'Check the original application.'));
    if (!await running()) return stoppedBeforeClick();
    const reservationId = crypto.randomUUID().replaceAll('-', '');
    job = await set({attempt: reservationId, receiptUrl: job.preview?.observation?.posting?.url ?? null,
      receiptBaseline: validation.receiptBaseline ?? null, submissionProgress: 'dispatching', submissionRetried: false,
      submissionRetryReserved: false,
      message: 'Sending the Submit click to the job tab.'});
    const reservation = await history(job, 'Reserve', {attempt: reservationId});
    if (reservation.result !== 'reserved') {
      return finishUnavailablePosting(job, 'skipped', 'An earlier application already holds a submission reservation.');
    }
    const attempt = reservation.attemptId;
    if (attempt !== reservationId) job = await set({attempt});
    if (!await running()) {
      await history(job, 'ReleaseUnused', {attempt});
      return stoppedBeforeClick();
    }
    await history(job, 'Begin', {attempt});
    let dispatchAuthorized = !job.platform;
    const canDispatch = async () => {
      if (!await running()) return false;
      if (dispatchPending && !await dispatchPending(job)) return false;
      if (!job.platform) return true;
      job = await parentAction(job, 'begin');
      if (!await running()) return false;
      if (!await platformDispatch(job)) throw new Error('This dispatch may already have started. Check the original confirmation.');
      dispatchAuthorized = true;
      return true;
    };
    let clicked;
    try {
      clicked = await running() ? await submit(job, false, canDispatch) : {clicked: false};
    } catch (error) {
      // The document can navigate and close the script channel before Chrome returns the click result.
      clicked = {clicked: dispatchAuthorized ? undefined : false, reason: error.message};
    }
    if (clicked.clicked === false) {
      if (job.platform) {
        await history(job, 'Resolve', {attempt, outcome: 'needs_verification'});
        return set(needsInput(clicked.reason || confirmationNeeded, 'uncertain'));
      }
      await history(job, 'Resolve', {attempt, outcome: 'not_submitted'});
      if (!await running()) return stoppedBeforeClick();
      return set({...blocked(clicked.reason || 'Check the original application before submitting.'), ...resetReceipt});
    }
    let retryAt = clicked.retryEligible && clicked.clickObserved && !job.platform ? Date.now() + 1000 : null;
    const progress = {submissionProgress: clicked.clickObserved ? 'clicked' : 'checking',
      message: clicked.clickObserved ? 'Submit clicked. Checking for the employer’s confirmation.' : dispatchUnconfirmed};
    if (clicked.omittedOptional?.length) {
      const omitted = new Set(clicked.omittedOptional);
      job = await set({...progress, result: {...job.result, submitReady: true,
        outcomes: [...(job.result.outcomes ?? []).filter(outcome => !omitted.has(outcome.id)),
          ...[...omitted].map(id => ({id, status: 'skipped', reason: 'Left blank because the site rejected this optional value.'}))]}});
    } else job = await set(progress);
    let receiptDeadline = Date.now() + 12000;
    let validationRejection = clicked.validationRejection;
    do {
      const retryDue = retryAt != null && Date.now() >= retryAt;
      if (retryDue) retryAt = null;
      const receipt = await verify(job, 0, retryDue);
      if (receipt === true) {
        await history(job, 'Resolve', {attempt, outcome: 'submitted'});
        const confirmed = await update(rows => {
          const current = rows.find(row => row.id === id);
          if (!current || current.attempt !== attempt || terminal.has(current.status)) return;
          replace(rows, id, {status: 'submitted', message: ''});
          advanceApplication(rows, current);
          return current;
        });
        await closeConfirmedTab(confirmed);
        return;
      }
      if (receipt === 'blocked:challenge') {
        await history(job, 'Resolve', {attempt, outcome: 'needs_verification'}).catch(error => {
          console.warn('OfferPath Bid could not update the verification record:', error.message);
        });
        return set(needsInput(verificationNeeded, 'uncertain'));
      }
      validationRejection ??= validationMessage(receipt);
      if (validationRejection) break;
      if (receipt === 'pending:site') {
        retryAt = null;
        if (job.submissionProgress !== 'site-pending') job = await set({submissionProgress: 'site-pending', message: siteSubmitting});
      }
      if (retryDue && receipt === 'retry:ready' && await running()) {
        const reserved = await update(rows => {
          const current = rows.find(row => row.id === id);
          if (current?.status !== 'submitting' || current.attempt !== attempt || current.submissionRetryReserved) return;
          return replace(rows, id, {submissionRetryReserved: true});
        });
        if (reserved) {
          job = reserved;
          // A lost reply is ambiguous. Keep checking the original reservation.
          const retried = await submit(job, false, canDispatch, true).catch(() => null);
          if (retried?.clickObserved) {
            job = await set({submissionRetried: true, message: 'Submit clicked again. Checking for the employer’s confirmation.'});
          }
          validationRejection = retried?.validationRejection;
          if (retried?.clicked !== false) receiptDeadline = Date.now() + 12000;
        }
      }
      if (Date.now() < receiptDeadline) {
        const delay = retryAt == null ? 250 : Math.min(250, Math.max(0, retryAt - Date.now()));
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    } while (Date.now() < receiptDeadline);
    await history(job, 'Resolve', {attempt, outcome: 'needs_verification'});
    return set({...needsInput(validationRejection || receiptPendingMessage(job), 'uncertain'),
      ...(validationRejection && {submissionValidationBlocked: true})});
  }

  async function fillAndValidate(job, report) {
    const {id} = job;
    const canContinue = () => update(rows => {
      const current = owned(rows, job.windowId, id);
      return !current.reviewRequested && !current.deferred;
    });
    if (await update(rows => finishReview(rows, id))) return;
    report('filling');
    let result = await fill(job.preview, job, {canContinue, onProgress: report});
    let preview = job.preview;
    let modelCalls = job.modelCalls ?? 0;
    const modelUsage = [...(job.modelUsage ?? [])];
    const revisions = new Set([JSON.stringify(Object.values(preview.observation?.signatures || {}).sort())]);
    const maxRevisions = 6; // Form versions to follow as answers reveal new questions.
    while (result.followUp && revisions.size < maxRevisions) {
      if (!await canContinue()) break;
      const paused = await update(rows => {
        if (finishReview(rows, id, {result, preview, modelCalls, modelUsage})) return true;
        replace(rows, id, {result});
        return false;
      });
      if (paused) return;
      report('reading-followup');
      const refreshed = await prepare(job, report);
      modelCalls += refreshed.modelCalls ?? 0;
      if (refreshed.modelUsage) modelUsage.push(refreshed.modelUsage);
      if (refreshed.binding.document_id !== preview.binding.document_id
          || refreshed.binding.frame_id !== preview.binding.frame_id) {
        throw new Error('The job navigated to a new page. Review it before continuing.');
      }
      const revision = JSON.stringify(Object.values(refreshed.observation.signatures).sort());
      if (revisions.has(revision)) break;
      revisions.add(revision);
      if (await update(rows => finishReview(rows, id, {result, preview, modelCalls, modelUsage}))) return;
      report('filling');
      const next = await fill(refreshed, job, {previous: preview, previousResult: result, canContinue, onProgress: report});
      const idsBySignature = new Map(Object.entries(refreshed.observation.signatures).map(([id, signature]) => [signature, id]));
      const outcomes = new Map();
      for (const item of result.outcomes) {
        const id = idsBySignature.get(preview.observation.signatures[item.id]);
        if (id) outcomes.set(id, {id, status: 'unverified'});
      }
      for (const item of next.outcomes) outcomes.set(item.id, item);
      result = {...next, outcomes: [...outcomes.values()]};
      preview = refreshed;
    }
    if (Array.isArray(result.completed)) {
      const completed = new Set(result.completed);
      result = {...result, outcomes: result.outcomes.map(outcome =>
        outcome.status === 'retained' && !completed.has(outcome.id) ? {...outcome, status: 'unverified'} : outcome)};
    }
    const requiredIds = new Set(preview.fields?.filter(field => field.required).map(field => field.id));
    const attention = needsReview(preview, result);
    const requiredReason = result.outcomes.find(outcome => requiredIds.has(outcome.id) && outcome.status !== 'retained' && outcome.reason)?.reason;
    const message = attention && (result.requiredChanged ?? result.followUp) ? 'More required questions appeared. Refresh the application to continue.'
      : attention ? result.manual?.[0] || (result.remaining?.length
        ? requiredReason || `${result.remaining.length} required field${result.remaining.length === 1 ? '' : 's'} still open.`
        : 'Check the application in its job tab.') : '';
    job = await update(rows => {
      owned(rows, job.windowId, id);
      const reviewed = {result, preview, modelCalls, modelUsage};
      if (finishReview(rows, id, reviewed)) return owned(rows, job.windowId, id);
      return replace(rows, id, {...reviewed, status: attention ? 'attention' : 'filled', message});
    });
    if (watchManual && job.mode) {
      await watchManual(job).catch(() => {});
    }
  }

  async function checkReceipt(job, watch) {
    const restore = patch => update(rows => {
      const current = rows.find(row => row.id === job.id);
      const confirmedAfterClose = patch.status === 'submitted' && current?.status === 'uncertain'
        && current.tabId == null && current.preview === job.preview
        && current.startedAt === job.startedAt && current.attempt === job.attempt;
      const confirmedAfterPause = patch.status === 'submitted' && job.status === 'manual-submitting'
        && current?.status === 'uncertain' && current.deferred && current.manualReceiptPending
        && current.tabId === job.tabId && current.startedAt === job.startedAt && current.preview === job.preview;
      const confirmedSameAutoAttempt = patch.status === 'submitted' && job.mode === 'auto'
        && current?.status === job.status && current.attempt === job.attempt && current.startedAt === job.startedAt
        && current.tabId === job.tabId && current.windowId === job.windowId && current.preview === job.preview;
      if ((current === job || confirmedAfterClose || confirmedAfterPause || confirmedSameAutoAttempt)
          && Object.entries(patch).some(([key, value]) => current[key] !== value)) {
        const updated = replace(rows, job.id, {...patch,
          ...(hasPendingManualReceipt(job) && {manualReceiptPending: patch.status === 'uncertain'})});
        if (patch.status === 'submitted') advanceApplication(rows, current);
        return updated;
      }
    });
    const finish = async () => {
      const confirmed = await restore({status: 'submitted', message: ''});
      if (confirmed?.tabId === job.tabId) await closeConfirmedTab(job);
      return confirmed;
    };
    try {
      if (job.waitingForForm && !job.deferred && job.tabId != null && formAvailable) {
        if (await formAvailable(job)) {
          await restore({status: 'queued', waitingForForm: false, message: '',
            startedAt: Math.max(Date.now(), (job.startedAt ?? 0) + 1)});
        }
        return;
      }
      if (job.mode === 'auto' && job.status === 'uncertain' && !hasPendingManualReceipt(job)) {
        const {result, record} = await history(job, 'Lookup');
        if (record?.status === 'submitted') return await finish();
        const beforeClick = message => restore({...needsInput(message), attempt: null, receiptUrl: null, receiptBaseline: null,
          submissionProgress: null});
        if (result === 'clear') {
          return beforeClick('The interrupted job stopped before dispatch.');
        }
        if (!job.attempt || job.attempt !== record?.attemptId) {
          return restore({status: 'uncertain', message: 'Review the matching application history before proceeding.'});
        }
        if (record.status === 'unused' || record.status === 'not_submitted') {
          return beforeClick('Application history confirms that this attempt did not submit.');
        }
        if (record?.status === 'submitting' && record.evidence === 'click_not_started') {
          await history(job, 'ReleaseUnused', {attempt: job.attempt});
          return beforeClick('The interrupted reservation was released before any click.');
        }
        if (!['submitting', 'needs_verification'].includes(record.status)) {
          return restore({status: 'uncertain', message: confirmationNeeded});
        }
        const receipt = await verify(job, watch ? 15000 : 0);
        if (receipt === 'blocked:challenge') {
          return restore({...needsInput(verificationNeeded, 'uncertain'), submissionValidationBlocked: false});
        }
        const rejection = validationMessage(receipt);
        if (rejection) {
          return restore({status: 'uncertain', message: job.submissionValidationBlocked && !receipt?.field ? job.message : rejection,
            submissionValidationBlocked: true});
        }
        if (receipt === 'pending:site') {
          return restore({submissionProgress: 'site-pending', message: siteSubmitting, submissionValidationBlocked: false});
        }
        if (receipt !== true) {
          if (job.message === legacyBusyMessage) return restore({message: receiptPendingMessage(job)});
          return;
        }
        await history(job, 'Reconcile', {attempt: job.attempt, outcome: 'submitted'});
      } else {
        // A longer in-page wait here (the content script's own MutationObserver timeout, not a poll
        // interval) catches a slow-rendering confirmation in this one watched call, instead of leaving
        // it unrecognized until the next background pass - up to a minute away.
        const confirmation = await verify(job, watch && hasPendingManualReceipt(job) ? 15000 : 0);
        if (confirmation === 'blocked:challenge' && hasPendingManualReceipt(job)) {
          return restore({status: 'uncertain', message: verificationNeeded});
        }
        if (confirmation !== true) {
          if (job.status === 'attention' && job.preview?.observation && job.result && !job.deferred && readPageEdits) {
            const snapshot = await readPageEdits(job).catch(() => null);
            if (snapshot) await update(rows => {
              if (rows.find(row => row.id === job.id) === job && !editing.has(job.id)) applyPageEdits(rows, job, snapshot, true);
            });
          }
          if (job.status === 'manual-submitting' && Date.now() - job.updatedAt >= 30_000) {
            return restore({status: 'uncertain', message: unverifiedManualReceipt});
          }
          return;
        }
        const receipt = await history(job, 'RecordReceipt');
        if (receipt.record?.status !== 'submitted') {
          return restore({status: 'uncertain', message: 'Confirmation found. Reconcile the matching history entry.'});
        }
      }
      return await finish();
    } catch (error) {
      return restore(job.status === 'attention' ? needsInput(error.message)
        : {status: 'uncertain', message: error.message});
    }
  }

  function startApplication(rows, windowId, applicant, candidates, individual = false, advance = null, draftSettings, permission) {
    const inWindow = rows.filter(job => job.windowId === windowId);
    const job = (candidates ?? inWindow).find(row => row.applicant === applicant && row.status === 'waiting');
    if (!job) return {started: false};
    const current = advance?.previousId && inWindow.find(row => row.id === advance.previousId && row.applicant === applicant);
    const pause = advance?.pauseConfirmation === true && canParkAside(current)
      && !(capacity(permission) > 1 && current.runId === permission.id && maySubmit(current));
    const blockers = pause ? inWindow.filter(row => row !== current) : inWindow;
    const width = capacity(permission);
    const peers = width > 1 ? blockers.filter(row => row.applicant === applicant && maySubmit(row)
      && row.runId === permission.id && (isProcessing(row) || ['ready', 'filled'].includes(row.status))) : [];
    const others = blockers.filter(row => !peers.includes(row));
    const blocker = peers.length >= width ? peers[0]
      : individual || advance ? individualBlocker(others) : applicationBlocker(others);
    if (blocker) return {started: false, blockedBy: blocker.applicant, blockedId: blocker.id};
    if (pause) {
      replace(rows, current.id, current.status === 'manual-submitting'
        ? {status: 'uncertain', deferred: true, manualReceiptPending: true, message: pausedManualReceipt}
        : {deferred: true, message: 'Set aside to finish in the background while the next application opens.'});
    } else if (canReviewLater(current) && !peers.includes(current)) {
      parkForReview(rows, current);
    }
    const startedAt = Math.max(Date.now(), (job.startedAt ?? 0) + 1, (current?.startedAt ?? 0) + 1);
    // Reserve slots atomically so simultaneous completions cannot overbook the window.
    const batch = [job, ...inWindow.filter(row => row.id !== job.id && row.applicant === applicant
      && row.mode && row.status === 'waiting')].slice(0, width - peers.length);
    for (const item of batch) replace(rows, item.id, {...submissionMode(permission), status: 'queued',
      activate: !permission, startedAt, autoAdvance: true,
      ...(draftSettings && {useCodex: draftSettings.enabled !== false, draftSettings})});
    return advance ? {started: true, id: job.id} : {started: true};
  }

  function parkForReview(rows, job) {
    replace(rows, job.id, {deferred: true, status: job.status === 'uncertain' ? 'uncertain' : 'attention'});
  }

  return {
    mergePlatform(windowId, applicant, scope, items, {importWaiting = true} = {}) {
      return update(rows => {
        const acknowledgments = [];
        for (const item of items) {
          const {queueItemId, revision, status} = item;
          if (!queueItemId || !Number.isSafeInteger(revision)) continue;
          const existing = rows.find(row => row.applicant === applicant && row.platform?.scope === scope
            && row.platform.queueItemId === queueItemId);
          const platform = {...existing?.platform, scope, queueItemId, revision, status};
          if (existing && revision > (existing.platform.revision ?? -1)) {
            const terminal = {submitted: 'submitted', cancelled: 'skipped', needs_verification: 'uncertain'}[status];
            if (existing.status === 'waiting' && status !== 'queued') {
              replace(rows, existing.id, {platform, status: terminal ?? 'skipped', message: item.reason ?? 'Taken by another worker.'});
            } else if (status === 'queued' && existing.status === 'skipped' && !existing.platform.attemptId) {
              replace(rows, existing.id, {platform, status: 'waiting', run: null, message: ''});
            } else replace(rows, existing.id, {platform});
          } else if (!existing && status === 'queued' && importWaiting) {
            const canonical = canonicalPostingUrl(item.applyUrl);
            if (!canonical || rows.length >= MAX_JOBS) continue;
            const url = item.applicationVariant === 'greenhouse_embed' ? greenhouseEmbedUrl(canonical, item.applyUrl, true) : item.applyUrl;
            if (!url) continue;
            rows.push({id: crypto.randomUUID(), applicant, windowId, platform, canonical, url, title: item.role, company: item.company,
              source: 'platform', mode: 'single', status: 'waiting', updatedAt: Date.now()});
          }
          acknowledgments.push({queueItemId, revision});
        }
        return acknowledgments;
      });
    },
    async list(windowId) {
      await pump();
      return update(rows => rows.filter(job => job.windowId === windowId));
    },
    async speedApply(windowId, target, applicant, useCodex, previousId, draftSettings, permission) {
      const result = await update(rows => {
        const inWindow = rows.filter(job => job.windowId === windowId);
        const bound = target.tabId == null ? undefined : inWindow.find(job => job.tabId === target.tabId && job.canonical === target.canonical);
        if (bound && bound.applicant !== applicant) {
          throw new Error('This form is bound to a different applicant. Open a fresh job tab for this applicant.');
        }
        const existing = bound ?? inWindow.find(job => job.applicant === applicant && job.canonical === target.canonical);
        if (!existing && rows.length >= MAX_JOBS) throw new Error(`Clear completed jobs before adding more than ${MAX_JOBS} jobs.`);
        if (capacity(permission) > 1 && inWindow.some(row => maySubmit(row) && row.runId === permission.id
            && (isProcessing(row) || ['ready', 'filled'].includes(row.status)))) {
          throw new Error('Auto is already running. Add links to the queue instead.');
        }
        for (const job of inWindow) {
          if (!job.mode || job.id === existing?.id) continue;
          if (['opening', 'reading', 'filling'].includes(job.status)) {
            replace(rows, job.id, {reviewRequested: true, message: 'Switching to review after the current step.'});
          } else if (['queued', 'ready'].includes(job.status) || job.id === previousId && job.status === 'filled') {
            replace(rows, job.id, {status: 'attention', message: reviewMessage});
          }
        }
        if (existing && !['waiting', 'ready', 'filled', 'attention', 'deferred'].includes(existing.status)) {
          return {id: existing.id};
        }
        const next = {...target, ...submissionMode(permission), applicant, windowId, status: 'queued', activate: !permission, useCodex, draftSettings,
          autoAdvance: true, waitingForForm: false, reviewRequested: false, preview: null, result: null, message: '', attempt: null,
          receiptUrl: null, receiptBaseline: null, submissionProgress: null, deferred: false, startedAt: Date.now()};
        if (existing) return {id: replace(rows, existing.id, next).id};
        const job = {...next, id: crypto.randomUUID(), updatedAt: Date.now()};
        rows.push(job);
        return {id: job.id};
      }, () => ({restoreApplicant: applicant}));
      await pump();
      return result;
    },
    importShared(windowId, targets, applicant, isCurrent) {
      return this.enqueue(windowId, targets, applicant, false, false, 'single', undefined, 'shared', isCurrent);
    },
    sharedWaiting(windowId, applicant) {
      return update(rows => [...new Set(rows.filter(job => job.windowId === windowId && job.applicant === applicant
        && !job.platform && job.mode && job.status === 'waiting' && typeof job.canonical === 'string')
        .map(job => job.canonical))]);
    },
    dropTaken(windowId, applicant, canonicals) {
      // Waiting copies of jobs another browser has claimed leave this browser's queue.
      const taken = new Set(canonicals);
      return update(rows => {
        const keep = rows.filter(job => job.windowId !== windowId || job.applicant !== applicant
          || job.status !== 'waiting' || job.platform || !taken.has(job.canonical));
        const removed = rows.length - keep.length;
        rows.splice(0, rows.length, ...keep);
        return removed;
      });
    },
    importScraped(windowId, targets, applicant) {
      return this.enqueue(windowId, targets, applicant, false, false, 'single', undefined, true);
    },
    async rebindScrapedWaitingJobs(windowId, openWindows) {
      return update(rows => {
        for (const job of rows) {
          if (['jobright', 'shared', 'platform'].includes(job.source) && job.status === 'waiting' && !openWindows.has(job.windowId)) {
            replace(rows, job.id, {windowId, tabId: null, run: null});
          }
        }
      });
    },
    async claimUnboundJobs(windowId, openWindows) {
      return update(rows => {
        for (const job of rows) {
          if (!openWindows.has(job.windowId) && !activeJobs.has(job.id)) {
            replace(rows, job.id, {windowId, tabId: null, ...(maySubmit(job) && {run: 'stopped', runId: null})});
          }
        }
      });
    },
    async windowClosed(windowId) {
      return update(rows => {
        for (const job of rows.filter(job => job.windowId === windowId)) {
          const patch = recoverJob({...job, windowId: null, tabId: null,
            ...(job.mode === 'auto' && {run: 'stopped', runId: null})});
          if (job.status === 'filled' || job.status === 'ready') {
            patch.status = 'attention';
            patch.message = 'The original window closed. Reopen this job before continuing.';
          }
          if (job.status === 'manual-submitting') {
            patch.status = 'uncertain';
            patch.message = unverifiedManualReceipt;
          }
          replace(rows, job.id, patch);
        }
      });
    },
    async enqueue(windowId, targets, applicant, useCodex, start, mode, draftSettings, fromJobRight = false, isCurrent = () => true, permission) {
      // fromJobRight: false for links added in this window, true for Scrape handoffs, or 'shared' for jobs
      // pulled from the shared queue that other browsers also work from.
      const external = Boolean(fromJobRight);
      const source = typeof fromJobRight === 'string' ? fromJobRight : 'jobright';
      const result = await update(rows => {
        if (!isCurrent()) return {duplicates: 0, consumed: []};
        const seen = new Map(rows.filter(job => job.applicant === applicant && job.mode
          && (job.windowId === windowId || (source === 'shared' && external
            ? !UNCLAIMED.includes(job.status) : external || ['jobright', 'shared'].includes(job.source))))
          .map(job => [job.canonical, job]));
        const candidates = [];
        const consumed = [];
        let duplicates = 0;
        for (const [index, target] of targets.entries()) {
          const existing = target.tabId != null && rows.find(job => job.tabId === target.tabId
            && job.windowId === windowId && job.canonical === target.canonical);
          if (existing && existing.applicant !== applicant) {
            throw new Error('This form is bound to a different applicant. Open a fresh job tab for this applicant.');
          }
          const duplicate = mode && seen.get(target.canonical);
          if (duplicate) {
            duplicates += 1;
            if (external) consumed.push(target.canonical);
            if (!external && duplicate.windowId === windowId && duplicate.status === 'waiting') {
              candidates.push(replace(rows, duplicate.id, {tabId: target.tabId ?? duplicate.tabId, useCodex, draftSettings}));
            }
            continue;
          }
          const openNow = !mode && start;
          const status = openNow ? 'queued' : 'waiting';
          let job;
          if (existing) {
            if (processing.includes(existing.status) || ['submitted', 'uncertain'].includes(existing.status)) continue;
            job = replace(rows, existing.id, {useCodex, draftSettings, mode, status, preview: null, result: null, message: '', startedAt: openNow ? Date.now() : null});
          } else {
            if (external && rows.length >= MAX_JOBS) continue;
            if (rows.length >= MAX_JOBS) throw new Error(`Clear completed jobs before adding more than ${MAX_JOBS} jobs.`);
            job = {...target, id: crypto.randomUUID(), windowId, applicant, useCodex, draftSettings, mode,
              activate: openNow && index === 0, status, startedAt: openNow ? Date.now() : null, updatedAt: Date.now()};
            if (external) job.source = source;
            rows.push(job);
          }
          if (mode) seen.set(target.canonical, job);
          candidates.push(job);
          if (external) consumed.push(target.canonical);
        }
        return {duplicates, ...(external ? {consumed} : {}),
          ...(start && mode ? startApplication(rows, windowId, applicant, candidates, false, null, undefined, permission) : {})};
      }, () => external ? undefined : {restoreApplicant: applicant});
      await pump();
      return result;
    },
    async setSubmissionPermission(windowId, applicant, permission, currentId) {
      await update(rows => {
        for (const job of rows.filter(job => job.windowId === windowId && !terminal.has(job.status))) {
          const dispatching = ['submitting', 'manual-submitting', 'uncertain'].includes(job.status);
          const selected = permission && job.applicant === applicant && job.id === currentId && !job.deferred && job.status !== 'waiting';
          if (selected && (!dispatching || job.status === 'submitting' || job.status === 'manual-submitting')) {
            replace(rows, job.id, submissionMode(permission));
          } else if (!selected && maySubmit(job)) {
            replace(rows, job.id, dispatching ? {run: 'stopped', runId: null} : submissionMode(null));
          }
        }
      });
      await pump();
    },
    async openNext(windowId, applicant, mode, id, advance = null, draftSettings, permission) {
      const result = await update(rows => {
        if (mode) {
          const target = id == null ? undefined : owned(rows, windowId, id);
          return startApplication(rows, windowId, applicant, target ? [target] : undefined, id != null, advance, draftSettings, permission);
        }
        const job = rows.find(row => row.windowId === windowId && row.status === 'waiting');
        if (job) replace(rows, job.id, {status: 'queued', activate: true, startedAt: Date.now()});
      });
      await pump();
      return result;
    },
    tabClosed(tabId) {
      return update(rows => {
        for (const job of rows.filter(row => row.tabId === tabId)) {
          if (job.status === 'submitted' && job.openedByQueue && job.mode === 'auto') {
            replace(rows, job.id, {tabId: null});
            continue;
          }
          if (job.mode === 'auto' && job.status === 'submitting') {
            replace(rows, job.id, {tabId: null});
            continue;
          }
          if (job.platform?.attemptId && !['submitted', 'skipped'].includes(job.status)) {
            replace(rows, job.id, {tabId: null, status: 'uncertain', message: 'The original tab closed before confirmation.'});
            continue;
          }
          if (!job.mode) continue;
          if (!['ready', 'filled', 'attention', 'manual-submitting', 'uncertain'].includes(job.status)) continue;
          const uncertain = ['filled', 'manual-submitting', 'uncertain'].includes(job.status) || Boolean(job.result);
          replace(rows, job.id, {tabId: null, waitingForForm: false, status: uncertain ? 'uncertain' : 'attention',
            message: uncertain ? 'The job tab closed before submission could be verified. Check your confirmation or defer this application.'
              : 'The job tab closed. Refresh this application to reopen it.'});
        }
      });
    },
    async checkReceipts(tabId, windowId, watch = false) {
      if (!verify) return;
      const eligible = job => (tabId == null || job.tabId === tabId) && (windowId == null || job.windowId === windowId)
        && (job.mode === 'auto' && job.status === 'uncertain' && !hasPendingManualReceipt(job)
          || job.mode && job.tabId != null && (job.preview || job.waitingForForm || hasPendingManualReceipt(job))
            && ['filled', 'attention', 'uncertain', 'manual-submitting'].includes(job.status));
      const reserved = await update(rows => rows.filter(eligible).filter(job => {
        if (checking.has(job.id)) {
          // A receipt can arrive while an earlier check is still reading the previous page.
          if (tabId != null) receiptRechecks.set(job.id, watch || receiptRechecks.get(job.id) === true);
          return false;
        }
        checking.add(job.id);
        return true;
      }));
      await Promise.all(reserved.map(job => track(job, async () => {
        try {
          let current = job;
          let waitForReceipt = watch;
          while (current) {
            await checkReceipt(current, waitForReceipt);
            const retry = receiptRechecks.get(job.id);
            if (retry === undefined) break;
            receiptRechecks.delete(job.id);
            waitForReceipt = retry;
            current = await update(rows => rows.find(row => row.id === job.id && eligible(row)));
          }
        } finally {
          checking.delete(job.id);
          receiptRechecks.delete(job.id);
        }
      }, 'uncertain')));
      if (platformOutcome) {
        const pending = await update(rows => rows.filter(job => job.platform?.attemptId && job.status === 'uncertain'
          && !job.platform.uncertaintyReported && !reporting.has(job.id) && (windowId == null || job.windowId === windowId))
          .map(job => { reporting.add(job.id); return job; }));
        await Promise.all(pending.map(async job => {
          try {
            await platformOutcome(job, 'needs_verification', 'ambiguous_dispatch');
            await update(rows => {
              const current = rows.find(row => row.id === job.id);
              if (current?.platform?.attemptId === job.platform.attemptId) {
                replace(rows, job.id, {platform: {...current.platform, uncertaintyReported: true}});
              }
            });
          } finally { reporting.delete(job.id); }
        }));
      }
    },
    defer(windowId, id) {
      return update(rows => {
        const job = owned(rows, windowId, id);
        if (!job.mode || !['attention', 'uncertain'].includes(job.status)) throw new Error('This application cannot be deferred now.');
        replace(rows, id, job.status === 'uncertain' ? {deferred: true} : {status: 'deferred'});
      });
    },
    reviewLater(windowId, id) {
      return update(rows => {
        const job = owned(rows, windowId, id);
        if (!canReviewLater(job)) {
          throw new Error('Finish the current step before setting this application aside.');
        }
        parkForReview(rows, job);
      });
    },
    manualStarted(id, sender, receiptBaseline) {
      return update(rows => {
        const job = rows.find(row => row.id === id && row.tabId === sender.tab?.id && row.windowId === sender.tab.windowId);
        if (!job?.mode || !['filled', 'attention'].includes(job.status)
            || job.preview?.binding?.document_id !== sender.documentId || job.preview.binding.frame_id !== sender.frameId) return;
        replace(rows, id, {status: 'manual-submitting', message: 'Checking the employer’s confirmation.',
          receiptUrl: job.preview.observation?.posting?.url ?? job.canonical,
          receiptBaseline: Array.isArray(receiptBaseline)
            ? receiptBaseline.filter(value => typeof value === 'string' && value.length <= 200).slice(0, 100) : null});
        return true;
      });
    },
    async retry(windowId, id, useCodex, tabId, draftSettings, permission) {
      const restarted = await update(rows => {
        const job = owned(rows, windowId, id);
        if (editing.has(id)) throw new Error('Wait for the pending edit before retrying this job.');
        if (['submitting', 'submitted', 'uncertain', 'skipped', 'manual-submitting'].includes(job.status)) {
          throw new Error('Review the existing outcome before retrying.');
        }
        if (job.mode && individualBlocker(rows.filter(row => row.windowId === windowId && row.id !== id))) {
          throw new Error('Finish or defer the current application before reopening this one.');
        }
        const patch = {...(job.mode && submissionMode(permission === undefined ? permissionFrom(job) : permission)),
          status: 'queued', activate: !(permission === undefined ? maySubmit(job) : permission), useCodex, draftSettings, tabId, preview: null,
          result: null, attempt: null, receiptUrl: null, receiptBaseline: null, submissionProgress: null,
          waitingForForm: false, message: '', deferred: false,
          openedByQueue: tabId != null && tabId === job.tabId && job.openedByQueue === true,
          startedAt: Math.max(Date.now(), (job.startedAt ?? 0) + 1)};
        if (!RESTARTABLE.includes(job.status)) {
          replace(rows, id, patch);
          return null;
        }
        // Stop the work in progress: the restarted job gets a new ID, so the abandoned run cannot write over it.
        const index = rows.findIndex(row => row.id === id);
        rows[index] = {...job, ...patch, id: crypto.randomUUID(), startedAt: patch.startedAt ?? Date.now(), modelCalls: 0, modelUsage: [],
          updatedAt: Date.now()};
        return id;
      });
      if (restarted) {
        preparation.delete(restarted);
        publishPreparation();
        await cancel(restarted).catch(() => {});
      }
      await pump();
    },
    async inspectAnswer(windowId, id, fieldId) {
      const job = await update(rows => editable(rows, windowId, id));
      return inspectAnswer(job, fieldId);
    },
    correctAnswer(windowId, id, edit) {
      return editJob(rows => editable(rows, windowId, id), job => correctAnswer(job, edit), (rows, job, {preview, result, message}) => {
        const outcomes = [...(job.result?.outcomes || []).filter(row => row.id !== edit.fieldId), ...result.outcomes];
        const status = needsReview(preview, result) ? 'attention' : 'filled';
        replace(rows, id, {preview, result: {...result, outcomes}, message, status});
      });
    },
    async pageEditsObserved(message, sender) {
      const candidate = await update(rows => pageEditJob(rows, message, sender));
      if (!candidate) return 0;
      const refreshed = message.refresh === true && readPageEdits && candidate.status !== 'manual-submitting'
        ? await readPageEdits(candidate).catch(error => {
          console.warn('OfferPath Bid could not re-read the edited form:', error.message);
          return null;
        }) : null;
      const {captured, job: updated} = await update(rows => {
        const job = pageEditJob(rows, message, sender);
        if (!job || !['ready', 'attention', 'filled', 'manual-submitting'].includes(job.status)) return {captured: 0};
        if (editing.has(job.id)) throw new Error('An edit is already being saved for this job.');
        const fresh = refreshed && job === candidate;
        const captured = applyPageEdits(rows, job, fresh ? refreshed : message, Boolean(fresh));
        return {captured, job: owned(rows, job.windowId, job.id)};
      });
      await displayPageActions(updated);
      await pump();
      return captured;
    },
    async applyPageAnswer(message, sender) {
      const select = rows => {
        const job = pageEditJob(rows, message, sender, true);
        if (!job || !['ready', 'attention', 'filled'].includes(job.status)) {
          throw new Error('This application changed. Retry it in OfferPath Bid.');
        }
        return job;
      };
      const applied = await editJob(select, job => {
        // The page buttons can outlive a rescan that renumbers fields, so match by signature.
        const ids = Object.entries(job.preview.observation.signatures)
          .filter(([, signature]) => signature === message.signature).map(([id]) => id);
        if (ids.length !== 1) throw new Error('This question changed. Select the answer again on the job form.');
        return applyPageAnswer(job, {...message, fieldId: ids[0]});
      }, (rows, job, {answer, message: feedback, validation}) => {
        const outcomes = [...(job.result?.outcomes || []).filter(row => row.id !== answer.id), {id: answer.id, status: 'retained'}];
        const completed = [...new Set([...(validation?.completed ?? job.result?.completed ?? []), answer.id])];
        const preview = {...job.preview, answers: job.preview.answers.map(row => row.id === answer.id ? answer : row)};
        const result = {...job.result, ...validation, outcomes, completed};
        replace(rows, job.id, {preview, result, ...(validation && {status: needsReview(preview, result) ? 'attention' : 'filled'})});
        return {message: feedback, ...(answer.pageAction === 'remembered' && answer.memoryId && {remembered: true})};
      });
      await pump();
      return applied;
    },
    async fill(windowId, id) {
      const job = await update(rows => {
        const row = owned(rows, windowId, id);
        if (editing.has(id)) throw new Error('Wait for the pending edit before filling this job.');
        if (!row.preview || !['ready', 'filled', 'attention'].includes(row.status)) {
          throw new Error('Wait for this job’s answer preview.');
        }
        if (rows.some(other => other.tabId === row.tabId && other.status === 'filling')) {
          throw new Error('OfferPath Bid is already filling this tab.');
        }
        return replace(rows, id, {status: 'filling', message: ''});
      });
      track(job, report => fillAndValidate(job, report));
    },
    clear(windowId, ids) {
      if (!Array.isArray(ids)) throw new Error('Select the finished jobs to clear.');
      const selected = new Set(ids);
      return update(rows => {
        const keep = rows.filter(job => job.windowId !== windowId || !selected.has(job.id)
          || !['submitted', 'skipped', 'deferred'].includes(job.status));
        rows.splice(0, rows.length, ...keep);
      });
    },
    refreshQueue: revision => refreshQueue(revision),
    clearApplicant(applicant) {
      if (!applicant?.trim()) throw new Error('Select an applicant first.');
      return refreshQueue(null, applicant);
    },
    busy: windowId => update(rows => rows.some(job => (windowId == null || job.windowId === windowId)
      && (checking.has(job.id) || editing.has(job.id) || processing.includes(job.status) || job.status === 'manual-submitting'
        || maySubmit(job) && applicationPending.includes(job.status)))),
    async idle() {
      do {
        await Promise.allSettled([...active]);
        await pump();
      } while (active.size);
    },
  };
}
