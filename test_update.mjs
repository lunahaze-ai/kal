import assert from 'node:assert/strict';
import test from 'node:test';
import {applyWorkspaceUpdate, hostName, isNewerVersion, startDownload} from './extension/update.mjs';

test('compares Chrome release numbers without rolling back or accepting malformed versions', () => {
  assert.equal(isNewerVersion('0.10.0', '0.9.9'), true);
  assert.equal(isNewerVersion('0.4.1', '0.4'), true);
  assert.equal(isNewerVersion('0.4.0.0', '0.4'), false);
  assert.equal(isNewerVersion('0.3.9', '0.4.0'), false);
  assert.equal(isNewerVersion('0.04.1', '0.4.0'), false);
  assert.equal(isNewerVersion('0.4.65536', '0.4.0'), false);
});

function fakeRuntime({contexts = [[], []], version = '0.4.1', matchingId = true} = {}) {
  const calls = [];
  return {calls, runtime: {
    getURL: name => 'chrome-extension://example/' + name,
    getManifest: () => ({version: '0.4.0'}),
    getContexts: async filter => {
      assert.deepEqual(filter, {});
      return contexts.shift();
    },
    sendNativeMessage: async (host, message) => {
      assert.equal(host, hostName);
      assert.equal(message.operation, 'extension-version');
      calls.push('check');
      return {ok: true, version, message_id: matchingId ? message.message_id : 'unrelated'};
    },
    reload: () => calls.push('reload'),
  }};
}

test('updates when the native host reports a newer local release and all panels are closed', async () => {
  const {runtime, calls} = fakeRuntime();
  assert.equal(await applyWorkspaceUpdate(runtime), 'updated');
  assert.deepEqual(calls, ['check', 'reload']);
});

test('does no native work while a preview is open', async () => {
  const {runtime, calls} = fakeRuntime({contexts: [[{documentUrl: 'chrome-extension://example/preview.html'}]]});
  assert.equal(await applyWorkspaceUpdate(runtime), 'in-use');
  assert.deepEqual(calls, []);
});

test('defers when a preview opens mid-check', async () => {
  const {runtime, calls} = fakeRuntime({contexts: [[], [{documentUrl: 'chrome-extension://example/preview.html?target=7'}]]});
  assert.equal(await applyWorkspaceUpdate(runtime), 'in-use');
  assert.deepEqual(calls, ['check']);
});

test('ignores an unrelated native reply', async () => {
  const {runtime, calls} = fakeRuntime({matchingId: false});
  assert.equal(await applyWorkspaceUpdate(runtime), 'unchanged');
  assert.deepEqual(calls, ['check']);
});

test('does not reload if a job starts during the version check', async () => {
  const {runtime, calls} = fakeRuntime();
  let checks = 0;
  assert.equal(await applyWorkspaceUpdate(runtime, async () => ++checks > 1), 'in-use');
  assert.deepEqual(calls, ['check']);
});

test('keeps the applicant editor open during a backup', async () => {
  const {runtime, calls} = fakeRuntime({contexts: [[{documentUrl:'chrome-extension://example/applicants.html#global'}]]});
  assert.equal(await applyWorkspaceUpdate(runtime), 'in-use');
  assert.deepEqual(calls, []);
});

test('only a matching native check can schedule a separate download', () => {
  const calls = [];
  const runtime = {sendNativeMessage:async (host,message)=>calls.push([host,message.operation])};
  const reply = {ok:true,fetch:true,message_id:'tick'};
  startDownload(runtime,reply,'other');
  startDownload(runtime,{...reply,ok:false},'tick');
  startDownload(runtime,{...reply,fetch:false},'tick');
  assert.deepEqual(calls,[]);
  startDownload(runtime,reply,'tick');
  assert.deepEqual(calls,[[hostName,'update-fetch']]);
});
