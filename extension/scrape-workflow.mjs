import {canonicalPostingUrl, greenhouseEmbedUrl} from './form.mjs';
import {securePostingPage} from './embedded-application.mjs';

export function isJobrightUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && (url.hostname === 'jobright.ai' || url.hostname.endsWith('.jobright.ai'));
  } catch {
    return false;
  }
}

// A JobRight redirect may reveal its ATS identity only after the native upsert.
// Keep both stored histories intact but count the first opportunity only once.
export function combineDiscoveries(jobs) {
  if (!jobs.some(job => job.discoverySource === 'hiringcafe')) return jobs;
  const seen = new Map();
  const hidden = new Set();
  for (let index = jobs.length - 1; index >= 0; index--) {
    const job = jobs[index];
    const key = job.canonical?.toLowerCase();
    if (!key) continue;
    const prior = seen.get(key);
    if (!prior) {
      seen.set(key, job);
      continue;
    }
    if ((prior.discoverySource === 'hiringcafe') === (job.discoverySource === 'hiringcafe')) continue;
    prior.alsoJobright = true;
    prior.alsoHiringCafe = true;
    if (prior.matchScore == null && Number.isFinite(job.matchScore)) prior.matchScore = job.matchScore;
    hidden.add(job);
  }
  return jobs.filter(job => !hidden.has(job));
}

export function needsScrapeClassification(job) {
  if (job.category === 'checking') return true;
  if (job.category === 'complex' && job.reason === 'Unsupported application destination.') {
    return Boolean(securePostingPage(job.applyUrl));
  }
  if (job.category !== 'complex' || job.reason !== 'The application redirected outside the expected posting.') return false;
  const canonical = canonicalPostingUrl(job.applyUrl);
  return Boolean(canonical && greenhouseEmbedUrl(canonical));
}

export function createScrapeWorkflow({request, classify, lookupHistory, importJobs, onLinkedInExcluded, retryStorage, retryKey, now = Date.now}) {
  let classification;
  let classificationWindow;
  let inbox;
  let inboxRequest;
  let inboxChanges = 0;
  let inboxInvalidation = 0;
  const imports = new Map();
  let classificationRetries;

  async function listJobs(filters = {}) {
    const jobs = [];
    let before;
    do {
      const page = await request('scrape-list', before == null ? filters : {...filters, before});
      jobs.push(...page.jobs);
      if (page.nextBefore == null) break;
      if (!Number.isSafeInteger(page.nextBefore) || page.nextBefore < 1 || before != null && page.nextBefore >= before) {
        throw new Error('The Scrape inbox returned an invalid page.');
      }
      before = page.nextBefore;
    } while (true);
    return filters.pending ? jobs : combineDiscoveries(jobs);
  }

  function noteInboxChange({immediate = false} = {}) {
    ++inboxChanges;
    if (immediate) {
      ++inboxInvalidation;
      if (inbox) inbox.readAt = -Infinity;
    }
  }

  async function panelInbox(knownRevision) {
    const age = () => inbox ? now() - inbox.readAt : Infinity;
    while (!inbox || age() >= 30_000 || age() >= 5000 && inbox.changes !== inboxChanges) {
      if (!inboxRequest) {
        const changes = inboxChanges;
        const invalidation = inboxInvalidation;
        inboxRequest = listJobs().then(jobs => {
          if (invalidation !== inboxInvalidation) return;
          const sameList = inbox && JSON.stringify(inbox.jobs) === JSON.stringify(jobs);
          inbox = {jobs, revision: sameList ? inbox.revision : crypto.randomUUID(), changes, readAt: now()};
        }).finally(() => { inboxRequest = undefined; });
      }
      await inboxRequest;
    }
    return inbox.revision === knownRevision ? {revision: knownRevision} : {revision: inbox.revision, jobs: inbox.jobs};
  }

  async function classifyPending(windowId) {
    classificationWindow = windowId;
    if (!classification) {
      classification = (async () => {
        classificationRetries ??= new Map((await retryStorage?.get(retryKey))?.[retryKey]);
        const saveRetries = () => retryStorage?.set({[retryKey]: [...classificationRetries]});
        const failed = new Set();
        let failure;
        while (classificationWindow != null) {
          const targetWindow = classificationWindow;
          classificationWindow = undefined;
          const pending = (await listJobs({pending: true})).reverse();
          if (classificationRetries.size) {
            const links = new Map(pending.map(job => [job.id, job.applyUrl]));
            const before = classificationRetries.size;
            for (const [id, retry] of classificationRetries) {
              if (links.get(id) !== retry.url) classificationRetries.delete(id);
            }
            if (classificationRetries.size !== before) await saveRetries();
          }
          for (const job of pending) {
            if (!needsScrapeClassification(job) || failed.has(job.id)) continue;
            const retry = classificationRetries.get(job.id);
            if (retry?.url === job.applyUrl && retry.after > now()) continue;
            try {
              const {retryable, ...result} = await classify(job.applyUrl, {windowId: targetWindow});
              const attempts = retry?.url === job.applyUrl ? retry.attempts + 1 : 1;
              if (retryable && attempts < 3) {
                classificationRetries.set(job.id, {attempts, url: job.applyUrl, after: now() + 15_000 * attempts});
                await saveRetries();
                continue;
              }
              const embed = result.category === 'one-page' && result.canonical && greenhouseEmbedUrl(result.canonical, result.formUrl ?? job.applyUrl);
              const saved = await request('scrape-classify', {id: job.id, applyUrl: job.applyUrl, ...result,
                ...(embed && {applicationVariant: 'greenhouse_embed'})});
              if (classificationRetries.delete(job.id)) await saveRetries();
              if (saved?.stale) continue;
              const excluded = saved?.job?.reason === 'linkedin-excluded';
              noteInboxChange({immediate: excluded});
              if (excluded) await onLinkedInExcluded?.(targetWindow, job.id);
            } catch (error) {
              // Clearing the list can remove a job while its link is being checked.
              if (/no longer exists/.test(error.message)) continue;
              failed.add(job.id);
              failure ??= error;
            }
          }
        }
        if (failure) throw failure;
      })().finally(() => { classification = undefined; });
    }
    return classification;
  }

  async function importHandoffs(windowId, applicant) {
    if (!imports.has(applicant)) {
      const task = (async () => {
        const {jobs} = await request('scrape-handoff-list', {applicant});
        const targets = [];
        const acknowledged = [];
        const rejected = [], retry = [];
        for (const job of jobs) {
          const canonical = canonicalPostingUrl(job.canonical);
          const deliveredCanonical = canonicalPostingUrl(job.url);
          if (!canonical || canonical !== job.canonical || deliveredCanonical !== canonical) {
            rejected.push(job.id);
            continue;
          }
          const embedded = job.applicationVariant == null
            ? securePostingPage(job.applyUrl) && !canonicalPostingUrl(job.applyUrl)
            : job.applicationVariant === 'greenhouse_embed';
          const url = greenhouseEmbedUrl(canonical, job.applyUrl, Boolean(embedded)) ?? job.url;
          if (!url) continue;
          let prior;
          try {
            prior = await lookupHistory({applicant, canonical, url: job.url});
          } catch {
            retry.push(job.id);
            continue;
          }
          if (prior && prior.status !== 'unused') {
            acknowledged.push(job.id);
          } else {
            targets.push({id: job.id, canonical, url, title: job.title, company: job.company});
          }
        }
        if (targets.length) {
          const result = await importJobs(windowId, targets.map(({url, canonical, title, company}) =>
            ({url, canonical, ...(title && {title}), ...(company && {company})})), applicant);
          const consumed = new Set(result?.consumed ?? targets.map(job => job.canonical));
          acknowledged.push(...targets.filter(job => consumed.has(job.canonical)).map(job => job.id));
        }
        if (acknowledged.length || rejected.length || retry.length) {
          await request('scrape-handoff-ack', {applicant, ids: acknowledged,
            ...(rejected.length && {rejected}), ...(retry.length && {retry})});
        }
      })().finally(() => imports.delete(applicant));
      imports.set(applicant, task);
    }
    return imports.get(applicant);
  }

  return {listJobs, panelInbox, noteInboxChange, classifyPending, importHandoffs, busy: () => Boolean(classification || imports.size)};
}
