// No card extraction. A trusted link/button action authorizes one short-lived navigation.
(() => {
  function intent(event) {
    if (!event.isTrusted || event.button > 1 || !event.composedPath().some(node =>
      node.matches?.('a[href],button,[role="link"],[role="button"]'))) return;
    chrome.runtime.sendMessage({type: 'cafe-intent', at: Date.now()}).catch(() => {});
  }
  const key = 'offerPathCafeSettings';
  function enable(settings) {
    for (const event of ['click', 'auxclick']) {
      if (settings?.enabled === false) document.removeEventListener(event, intent, true);
      else document.addEventListener(event, intent, true);
    }
  }
  chrome.storage.local.get(key).then(data => enable(data[key]));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[key]) enable(changes[key].newValue);
  });
})();
