import {canonicalPostingUrl} from './form.mjs';

export const cafeHosts = ['hiringcafe.com', 'hiring.cafe'];
export function isCafe(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && cafeHosts.includes(u.hostname);
  } catch { return false; }
}

export function destination(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return null;
  const canonical = canonicalPostingUrl(value);
  if (!canonical) return null;
  const u = new URL(canonical);
  const atsProvider = u.hostname === 'jobs.ashbyhq.com' ? 'ashby'
    : u.hostname === 'job-boards.greenhouse.io' ? 'greenhouse' : 'lever';
  const [, boardIdentifier, second, third] = u.pathname.split('/');
  const externalJobId = atsProvider === 'greenhouse' ? third : second;
  const url = new URL(value);
  for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key)) url.searchParams.delete(key);
  return {atsProvider, boardIdentifier, externalJobId, canonical, applyUrl: url.href};
}

function words(input) {
  return input.normalize('NFKC').toLowerCase().replace(/[‐‑‒–—-]/g, ' ')
    .replace(/\b(full|front|back)\s*(stack|end)\b/g, '$1$2')
    .match(/\.net\b|[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)*(?:\+\+|#)?/gu)?.join(' ') || '';
}
export function keywords(raw = '') {
  const unique = new Map();
  for (const term of String(raw).split(/[,\r\n]/)) {
    const label = term.trim().replace(/\s+/g, ' ');
    const key = words(label);
    if (key && !unique.has(key)) unique.set(key, label);
  }
  return [...unique.values()];
}
export function preferences(input = {}) {
  const {include = '', exclude = '', ats = 'all'} = input;
  if (![include, exclude].every(value => typeof value === 'string' && value.length <= 2000)
      || !['all', 'ashby', 'greenhouse', 'lever'].includes(ats)) throw new Error('Invalid capture settings.');
  const refreshMinutes = Number(input.refreshMinutes ?? 10);
  if (![0, 0.25, 0.5].includes(refreshMinutes) &&
      !(Number.isInteger(refreshMinutes) && refreshMinutes >= 1 && refreshMinutes <= 10))
    throw new Error('Invalid HiringCafe refresh interval.');
  return {refreshMinutes, include: keywords(include).join('\n'), exclude: keywords(exclude).join('\n'), ats,
    retrySaved: input.retrySaved !== false, autoScroll: input.autoScroll === true, onePage: input.onePage === true, remote: input.remote === true, fullTime: input.fullTime === true,
    skipApplied: input.skipApplied !== false};
}
export function exclusion(job, prefs) {
  if (prefs.ats !== 'all' && prefs.ats !== job.atsProvider) return 'Filtered by ATS.';
  if (!job.title?.trim()) return 'Employer title unavailable.';
  const title = ' ' + words(job.title) + ' ';
  const match = term => title.includes(' ' + words(term) + ' ');
  if (keywords(prefs.exclude).some(match)) return 'Excluded by title.';
  const include = keywords(prefs.include);
  if (include.length && !include.some(match)) return 'Title did not match.';
  if (prefs.remote && !/^remote$/i.test(job.workplaceType)) return 'Remote work not confirmed.';
  if (prefs.fullTime && !/^full[ _-]?time$/i.test(job.employmentType)) return 'Full-time not confirmed.';
  return '';
}

const text = (s, limit = 200) => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const date = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;
export class CaptureError extends Error {}
export function publicBoardReader(fetcher = fetch) {
  const cache = new Map();
  async function read(url, signal) {
    const entry = cache.get(url);
    if (entry && entry.expiry > Date.now()) return entry.task;
    const task = (async () => {
      const response = await fetcher(url, {credentials: 'omit', referrerPolicy: 'no-referrer',
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])});
      if (response.status === 429) throw new CaptureError('Employer rate limit. Try again later.');
      if (response.status === 404) throw new CaptureError('Posting or board unavailable.');
      if (!response.ok) throw new CaptureError('Employer service unavailable.');
      const body = await response.json();
      if (!Array.isArray(body?.jobs)) throw new CaptureError('Invalid employer response.');
      // Retain only fields needed for selected jobs, never the board descriptions.
      return body.jobs.map(({id, title, location, company_name, publishedAt, updated_at, first_published,
        application_deadline, isListed, isRemote, workplaceType, employmentType, jobUrl, applyUrl, compensation}) =>
        ({id, title, location, company_name, publishedAt, updated_at, first_published, application_deadline,
          isListed, isRemote, workplaceType, employmentType, jobUrl, applyUrl,
          compensation: text(compensation?.compensationTierSummary)}));
    })();
    cache.set(url, {task, expiry: Date.now() + 60000});
    if (cache.size > 8) cache.delete(cache.keys().next().value);
    try { return await task; }
    catch (error) {
      if (cache.get(url)?.task === task && !(error instanceof CaptureError)) cache.delete(url);
      throw error;
    }
  }
  return async (target, signal) => {
    const board = encodeURIComponent(target.boardIdentifier);
    const ashby = target.atsProvider === 'ashby';
    if (target.atsProvider === 'lever') {
      const host = new URL(target.canonical).hostname === 'jobs.eu.lever.co' ? 'api.eu.lever.co' : 'api.lever.co';
      const response = await fetcher('https://' + host + '/v0/postings/' + board + '/' + target.externalJobId + '?mode=json',
        {credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])});
      if (!response.ok) throw new CaptureError(response.status === 429 ? 'Employer rate limit. Try later.' : 'Posting unavailable.');
      const job = await response.json();
      if (job?.id !== target.externalJobId || job.isListed === false) throw new CaptureError('Invalid employer response.');
      return {...target, title: text(job.text, 300), company: '', location: text(job.categories?.location) || null,
        workplaceType: text(job.workplaceType) || null, employmentType: text(job.categories?.commitment) || null,
        compensation: text(job.salaryDescription) || null};
    }
    if (!ashby && target.atsProvider !== 'greenhouse') throw new CaptureError('Unsupported destination.');
    const rows = await read(ashby
      ? 'https://api.ashbyhq.com/posting-api/job-board/' + board + '?includeCompensation=true'
      : 'https://boards-api.greenhouse.io/v1/boards/' + board + '/jobs', signal);
    const row = rows.find(item => ashby
      ? [item.jobUrl, item.applyUrl].some(url => canonicalPostingUrl(url)?.toLowerCase() === target.canonical.toLowerCase())
      : String(item.id) === target.externalJobId);
    if (!row || row.isListed === false || ashby && row.isListed !== true ||
        date(row.application_deadline) && Date.parse(row.application_deadline) < Date.now()) {
      throw new CaptureError('Posting closed or not listed.');
    }
    return {...target, title: text(row.title, 300), company: text(row.company_name),
      location: text(ashby ? row.location : row.location?.name) || null,
      workplaceType: text(row.workplaceType) || (row.isRemote === true ? 'Remote' : null),
      employmentType: text(row.employmentType) || null, compensation: row.compensation || null,
      publishedAt: date(row.publishedAt ?? row.first_published), sourceUpdatedAt: date(row.updated_at)};
  };
}
