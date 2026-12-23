import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const script = readFileSync(new URL('./dashboard.js', import.meta.url), 'utf8');

function dashboard({reviewing = false} = {}) {
  let version = 'before';
  let reloads = 0;
  let tick;
  let refresh;
  const indicator = {hidden: true};
  const button = {addEventListener: (_, listener) => { refresh = listener; }};
  const elements = {
    '[data-dashboard-version]': {dataset: {dashboardVersion: version}},
    '#dashboard-changed': indicator,
    '#refresh-dashboard': button,
  };
  runInNewContext(script, {
    document: {querySelectorAll: () => [], querySelector: selector => elements[selector] ??
      (selector.startsWith('main') && reviewing ? {} : null), addEventListener() {}, hidden: false},
    window: {setInterval: listener => { tick = listener; }, addEventListener() {}},
    fetch: async () => ({ok: true, text: async () => version}),
    location: {reload: () => { reloads += 1; }},
  });
  return {tick, refresh, indicator, reloads: () => reloads, recordAttempt: () => { version = 'after'; }};
}

test('an open application dashboard refreshes when a new attempt is recorded', async () => {
  const page = dashboard();
  await page.tick();
  assert.equal(page.reloads(), 0);
  page.recordAttempt();
  await page.tick();
  assert.equal(page.reloads(), 1);
});

test('the dashboard preserves an open trace until the user chooses to refresh', async () => {
  const page = dashboard({reviewing: true});
  page.recordAttempt();
  await page.tick();
  assert.equal(page.reloads(), 0);
  assert.equal(page.indicator.hidden, false);
  page.refresh();
  assert.equal(page.reloads(), 1);
});
