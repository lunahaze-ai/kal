import {queueSavePayload} from './queue.mjs';

export const queueKey = 'autoBidQueueV1';
export const queueRevisionKey = 'offerPathQueueRevision';
export const windowSessionKey = 'offerPathWindowSession';
const encoder = new TextEncoder();
const pageBytes = 384 * 1024;
const cacheBytes = 4 * 1024 * 1024;

export function bytePages(items) {
  const pages = [[]];
  let size = 0;
  for (const item of items) {
    const bytes = encoder.encode(JSON.stringify(item)).byteLength + 1;
    if (bytes > pageBytes) throw new Error('One queue entry is too large to save. Reduce its link or form data.');
    if (size + bytes > pageBytes || pages.at(-1).length >= 100) {
      pages.push([]);
      size = 0;
    }
    pages.at(-1).push(item);
    size += bytes;
  }
  return pages;
}

function liveProjection(jobs) {
  const selected = [];
  let bytes = 0;
  let omitted = false;
  const live = jobs.filter(job => (job.tabId != null || job.preview) && !['submitted', 'skipped', 'deferred'].includes(job.status));
  live.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
  for (const job of live) {
    const entry = {...job, persistence: 1};
    const size = encoder.encode(JSON.stringify(entry)).byteLength + 1;
    if (bytes + size > cacheBytes) {
      omitted = true;
      continue;
    }
    selected.push(entry);
    bytes += size;
  }
  return {selected, omitted};
}

function boundedJob(job) {
  const [row] = queueSavePayload([job]);
  if (encoder.encode(JSON.stringify(row)).byteLength < pageBytes - 1024) return row;
  // Trace evidence is optional. An oversized trace must not prevent a durable queue transition.
  if (!row.preview && !row.result) return row;
  const {preview, result, ...durable} = row;
  console.warn('OfferPath Bid omitted an oversized optional form trace from a queue update.');
  return durable;
}

export function createQueueStorage({request, session, restore}) {
  let revision;
  let ambiguous;
  let sessionIdentity;

  function windowSession() {
    sessionIdentity ??= (async () => {
      const saved = (await session.get(windowSessionKey))[windowSessionKey];
      if (saved) return saved;
      const identity = crypto.randomUUID();
      await session.set({[windowSessionKey]: identity});
      return identity;
    })().catch(error => {
      sessionIdentity = undefined;
      throw error;
    });
    return sessionIdentity;
  }

  async function publish(jobs) {
    let degraded = false;
    try {
      const {selected, omitted} = liveProjection(jobs);
      degraded = omitted;
      await session.set({[queueKey]: selected});
    } catch (error) {
      degraded = true;
      console.warn('OfferPath Bid could not save its live form cache:', error.message);
    }
    try {
      await session.set({[queueRevisionKey]: {revision, degraded}});
    } catch (error) {
      console.warn('OfferPath Bid could not publish the queue revision:', error.message);
    }
  }

  async function save(jobs, previous = [], {dismiss, restoreApplicant} = {}) {
    const browserSession = await windowSession();
    const changes = jobs.flatMap((job, position) => job === previous[position] ? [] : [{position, job}]);
    const payload = changes.map(({position, job}) => ({
      position,
      job: {...boundedJob(job), windowSession: job.windowId == null ? null : browserSession},
    }));
    const pages = bytePages(payload);
    const operationId = crypto.randomUUID();
    const expected = revision + 1;
    try {
      for (const [part, rows] of pages.entries()) {
        const mutation = {operationId, revision, length: jobs.length, part, parts: pages.length, changes: rows,
          ...(dismiss && {dismissApplicant: dismiss.applicant, clearAllWaiting: dismiss.allWaiting === true}), ...(restoreApplicant && {restoreApplicant})};
        let reply;
        try {
          reply = await request('queue-patch', mutation);
        } catch (error) {
          if (!error.transport || error.retryAfter > 2500) throw error;
          if (error.retryAfter > 0) await new Promise(resolve => setTimeout(resolve, error.retryAfter + 25));
          reply = await request('queue-patch', mutation);
        }
        const last = part === pages.length - 1;
        if (reply.committed !== last || reply.revision !== (last ? expected : revision)) {
          throw new Error('The companion did not confirm the queue mutation.');
        }
      }
    } catch (error) {
      ambiguous = {revision: expected, jobs};
      error.reloadQueue = true;
      throw error;
    }
    ambiguous = undefined;
    revision = expected;
    await publish(jobs);
  }

  async function load(previous) {
    const browserSession = await windowSession();
    const jobs = [];
    let offset = 0;
    let expected;
    do {
      const page = await request('queue-load', {paged: true, offset, ...(expected !== undefined && {revision: expected})});
      if (page.queueProtocol !== 1) throw new Error('Restart or update the local companion to enable queue recovery.');
      if (!Number.isSafeInteger(page.revision) || !Array.isArray(page.jobs)
        || expected !== undefined && page.revision !== expected
        || page.nextOffset != null && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset)) {
        throw new Error('The local companion returned an invalid queue page.');
      }
      expected = page.revision;
      jobs.push(...page.jobs);
      offset = page.nextOffset;
    } while (offset != null);
    revision = expected;
    const sessionJobs = (await session.get(queueKey).catch(() => ({})))[queueKey] ?? [];
    if (!previous && !jobs.length && sessionJobs.length && !sessionJobs.some(job => job.persistence === 1)) {
      await save(sessionJobs);
      return sessionJobs;
    }
    const live = ambiguous?.revision === revision ? ambiguous.jobs : sessionJobs;
    ambiguous = undefined;
    const existing = new Map(previous?.map(job => [job.id, job]));
    const cached = new Map(live.map(job => [job.id, job]));
    const entries = await Promise.all(jobs.map(job => {
      const current = existing.get(job.id);
      if (current && current.updatedAt === job.updatedAt && current.status === job.status) return {job: current};
      const copy = cached.get(job.id);
      const matching = copy && copy.updatedAt === job.updatedAt && copy.status === job.status;
      return restore(job, matching ? copy : null, browserSession);
    }));
    const restored = entries.map(entry => entry.job);
    if (entries.some(entry => entry.write)) {
      await save(restored, entries.map((entry, index) => entry.write ? jobs[index] : entry.job));
    }
    if (previous) await publish(restored);
    return restored;
  }

  return {load, save, currentRevision: () => revision,
    clearApplicant: applicant => request('queue-clear-applicant', {applicant}),
    dispatchPending: async job => (await request('queue-dispatch-pending', {applicant: job.applicant, id: job.id})).pending,
  };
}
