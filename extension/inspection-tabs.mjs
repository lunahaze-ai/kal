const key = 'offerPathInspectionTabs';
const lease = 120_000;
const active = new Set();
let writes = Promise.resolve();

function change(update) {
  const session = chrome.storage?.session;
  if (!session) return Promise.resolve();
  const task = writes.then(async () => {
    const tabs = (await session.get(key))[key] ?? {};
    if (update(tabs)) await session.set({[key]: tabs});
  });
  writes = task.catch(error => console.warn('OfferPath Bid could not update inspection-tab ownership:', error.message));
  return writes;
}

export function trackInspectionTab(tab, windowId) {
  active.add(tab.id);
  return change(tabs => {
    tabs[tab.id] = {windowId: tab.windowId ?? windowId, expires: Date.now() + lease};
    return true;
  });
}

export async function closeInspectionTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
    await forgetInspectionTab(tabId);
  } catch (error) {
    console.warn('OfferPath Bid could not close an inspection tab:', error.message);
  } finally {
    active.delete(tabId);
  }
}

export function forgetInspectionTab(tabId) {
  return change(tabs => Object.hasOwn(tabs, tabId) && delete tabs[tabId]);
}

export async function reapInspectionTabs() {
  const session = chrome.storage?.session;
  if (!session) return;
  await writes;
  const entries = (await session.get(key))[key] ?? {};
  for (const [id, entry] of Object.entries(entries)) {
    const tabId = Number(id);
    if (entry.expires > Date.now() || active.has(tabId)) continue;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && !tab.active && tab.windowId === entry.windowId) await closeInspectionTab(tabId);
    else await forgetInspectionTab(tabId);
  }
}
