import test from 'node:test';
import assert from 'node:assert/strict';
import {createImportStatus, importReporter, importSummary} from './extension/queue-import.mjs';

test('batch results reconcile mixed, duplicate and single rows', () => {
  assert.deepEqual(importSummary(5, {duplicates: 1, skipped: 1}),
    {title: '3 jobs added', detail: '5 checked · 1 already listed · 1 unsupported'});
  assert.equal(importSummary(1, {}).title, '1 job added');
  assert.equal(importSummary(3, {duplicates: 3}).title, 'No new jobs');
});

test('worker throttles checks but always sends saving and sends no link data', () => {
  const events = [];
  let now = 0;
  const report = importReporter('batch', async event => events.push(event), () => now);
  report('checking', 0);
  report('checking', 1);
  now = 200;
  report('checking', 2);
  report('saving', 3);
  assert.deepEqual(events.map(event => event.checked), [0, 2, 3]);
  assert.deepEqual(events.at(-1), {type: 'queue-import-progress', batchId: 'batch', stage: 'saving', checked: 3});
});

test('only active import updates progress and errors are cleared on a new attempt', () => {
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, {dataset: {}, classList: {toggle() {}}, removeAttribute() {}, setAttribute() {}});
    return nodes.get(id);
  };
  const panel = createImportStatus(element);
  const batchId = panel.start(5, 'Person A');
  panel.progress({batchId, checked: 3, stage: 'checking'});
  panel.progress({batchId: 'unrelated', checked: 4, stage: 'checking'});
  panel.progress({batchId, checked: 1, stage: 'checking'});
  assert.equal(element('import-count').textContent, '3 / 5');
  panel.progress({batchId, checked: 5, stage: 'saving'});
  assert.equal(element('import-title').textContent, 'Saving to queue');
  panel.finish(null, 'Disconnected');
  assert.equal(element('import-detail').textContent, 'Disconnected');
  panel.start(1, 'Person B');
  panel.progress({batchId, checked: 5, stage: 'saving'});
  assert.equal(element('import-count').textContent, '0 / 1');
  panel.finish({});
  assert.equal(element('import-title').textContent, '1 job added');
  assert.equal(element('import-progress').hidden, true);
  panel.reset();
  assert.equal(element('import-status').hidden, true);
});
