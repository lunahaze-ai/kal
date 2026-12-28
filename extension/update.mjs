export const hostName = 'com.offerpath.pilot';

export function showVersionBadge(badge, runtime = chrome.runtime) {
  const version = runtime.getManifest().version;
  badge.textContent = `v${version}`;
  badge.title = `OfferPath Bid version ${version}`;
  badge.setAttribute('aria-label', `Version ${version}`);
}

export function isNewerVersion(candidate, installed) {
  const parse = version => {
    if (typeof version !== 'string' || !/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){0,3}$/.test(version)) return null;
    const parts = version.split('.').map(Number);
    if (parts.some(part => part > 65535)) return null;
    return [...parts, 0, 0, 0].slice(0, 4);
  };
  const latest = parse(candidate);
  const current = parse(installed);
  if (!latest || !current) return false;
  const changed = latest.findIndex((part, index) => part !== current[index]);
  return changed >= 0 && latest[changed] > current[changed];
}

export function startDownload(runtime,reply,id) {
  if (reply?.ok && reply.message_id === id && reply.fetch === true) {
    runtime.sendNativeMessage(hostName,{operation:'update-fetch',message_id:crypto.randomUUID()})
      .catch(()=>console.warn('Pilot will retry the update download.'));
  }
}

export async function applyWorkspaceUpdate(runtime, isBusy = async () => false) {
  const paths = new Set(['preview.html', 'scrape.html', 'applicants.html'].map(name => runtime.getURL(name)));
  const panelOpen = async () => (await runtime.getContexts({})).some(context =>
    paths.has(context.documentUrl?.split(/[?#]/, 1)[0]));
  if (await panelOpen() || await isBusy()) return 'in-use';
  const id = crypto.randomUUID();
  let timeout;
  let reply;
  try {
    reply = await Promise.race([
      runtime.sendNativeMessage(hostName, {operation: 'extension-version', idle: true, message_id: id}),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('The workspace version check timed out.')), 8000); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  startDownload(runtime,reply,id);
  if (!reply?.ok || reply.message_id !== id || !isNewerVersion(reply.version, runtime.getManifest().version)) {
    return 'unchanged';
  }
  // The panel can open while the native host is checking the workspace.
  if (await isBusy() || await panelOpen()) return 'in-use';
  runtime.reload();
  return 'updated';
}
