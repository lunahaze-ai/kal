export function detachedWindowId(search = location.search) {
  const target = new URLSearchParams(search).get('target');
  if (!target || !/^\d+$/.test(target)) return null;
  const id = Number(target);
  return Number.isSafeInteger(id) ? id : null;
}

export function panelPage(page) {
  const target = detachedWindowId();
  return chrome.runtime.getURL(target == null ? page : `${page}?target=${target}`);
}
