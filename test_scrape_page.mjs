import test from 'node:test';
import assert from 'node:assert/strict';
import {categoryClipboardRows, handoffFeedback, jobDestination, jobReason, selectedJobIds} from './extension/scrape-page.mjs';
import * as scrapePage from './extension/scrape-page.mjs';

test('polling keeps Complex and One-page selections while dropping processed and cleared jobs', () => {
  const jobs = [{id: 'one', category: 'one-page'}, {id: 'complex', category: 'complex'},
    {id: 'checking', category: 'checking'}, {id: 'sent', category: 'complex'}];
  const selected = new Set(['one', 'complex', 'checking', 'sent', 'cleared']);
  assert.deepEqual(scrapePage.retainSelectedJobs(jobs, selected, new Set(['sent'])), new Set(['one', 'complex']));
});

test('parent sync detail shows connection and the reasons captured jobs were skipped', () => {
  assert.equal(typeof scrapePage.platformDetail, 'function');
  const detail = scrapePage.platformDetail({bound: true, state: 'backoff',
    stats: {pending: 3, accepted: 4, skipped: 2, skipReasons: {already_applied: 2}}});
  for (const part of ['retry', '3 pending', '4 accepted', '2 skipped', 'already applied']) assert.ok(detail.includes(part), detail);
});

const greenhouse = {
  id: 'greenhouse', category: 'one-page',
  applyUrl: 'https://boards.greenhouse.io/northstar/jobs/123?source=jobright',
  sourceUrl: 'https://jobright.ai/jobs/info/greenhouse',
};
const ashby = {
  id: 'ashby', category: 'one-page',
  applyUrl: 'https://jobs.ashbyhq.com/harbor/01234567-89ab-cdef-0123-456789abcdef/application',
  sourceUrl: 'https://jobright.ai/jobs/info/ashby',
};
const lever = {
  id: 'lever', category: 'one-page',
  applyUrl: 'https://jobs.eu.lever.co/cedar/01234567-89ab-cdef-0123-456789abcdef/apply',
  sourceUrl: 'https://jobright.ai/jobs/info/lever',
};
const complex = {
  id: 'complex', category: 'complex',
  applyUrl: 'https://careers.example.org/roles/123',
  sourceUrl: 'https://jobright.ai/jobs/info/complex',
};
const unavailable = {
  id: 'unavailable', category: 'complex', applyUrl: '',
  sourceUrl: 'https://jobright.ai/jobs/info/unavailable',
};
const checking = {
  id: 'checking', category: 'checking',
  sourceUrl: 'https://jobright.ai/jobs/info/checking',
};

test('copy exports tab-separated company, role, and URL rows from the active category', () => {
  const jobs = [{...greenhouse, company: ' Northstar\tLabs ', title: 'Staff\r\nEngineer'}, complex, unavailable, checking, ashby];
  assert.deepEqual(categoryClipboardRows(jobs, 'complex'), [
    `\t\t${complex.applyUrl}`,
    `\t\t${unavailable.sourceUrl}`,
  ]);
  assert.deepEqual(categoryClipboardRows(jobs, 'one-page'), [
    `Northstar Labs\tStaff Engineer\t${greenhouse.applyUrl}`,
    `\t\t${ashby.applyUrl}`,
  ]);
});

test('the clipboard includes scores at the cutoff and hides low and unscored jobs', () => {
  const rows = [{...greenhouse, matchScore: 80}, {...ashby, matchScore: 79.9},
    lever, {...complex, matchScore: 99}];
  assert.deepEqual(categoryClipboardRows(rows, 'one-page', 80), [`\t\t${greenhouse.applyUrl}`]);
  assert.equal(categoryClipboardRows(rows, 'one-page').length, 3);
});

test('an unusable employer URL falls back to JobRight', () => {
  assert.equal(jobDestination({...unavailable, applyUrl: 'javascript:alert(1)'}).url, unavailable.sourceUrl);
  assert.equal(jobDestination({...unavailable, sourceUrl: 'invalid'}).url, '');
});

test('sending includes only selected jobs that are currently one-page', () => {
  const selected = new Set(['greenhouse', 'ashby', 'complex', 'checking', 'stale']);
  assert.deepEqual(selectedJobIds([greenhouse, ashby, lever, complex, checking], selected), ['greenhouse', 'ashby']);
});

test('sending from the complex tab includes only selected jobs that are currently complex', () => {
  const selected = new Set(['greenhouse', 'complex', 'unavailable', 'checking']);
  assert.deepEqual(selectedJobIds([greenhouse, complex, unavailable, checking], selected, 'complex'), ['complex', 'unavailable']);
});

test('the destination shows the same provider information regardless of the submission setting', () => {
  assert.deepEqual([greenhouse, ashby, lever].map(job => jobDestination(job).site), ['Greenhouse', 'Ashby', 'Lever EU']);
  for (const job of [greenhouse, ashby, lever]) assert.ok(!Object.hasOwn(jobDestination(job), 'mode'));
});

test('missing employer links display a reason the user can act on', () => {
  assert.equal(jobReason('missing-link'), 'Employer link unavailable. Open the JobRight posting.');
  assert.equal(jobReason('The application requires multiple steps.'), 'The application requires multiple steps.');
});

test('handoff reports jobs that lost eligibility separately from existing duplicates', () => {
  const message = handoffFeedback({accepted: 1, duplicates: 2, skipped: 1});
  assert.match(message, /1 job sent to Queue/);
  assert.match(message, /2 duplicates skipped/);
  assert.match(message, /1 job skipped because it is no longer one-page/);
});

test('platform handoff uses plain language instead of staging jargon', () => {
  const message = handoffFeedback({accepted: 3, duplicates: 1, skipped: 0, platform: true});
  assert.match(message, /3 jobs queued for sync/);
  assert.match(message, /1 duplicate skipped/);
  assert.doesNotMatch(message, /staged/);
});
