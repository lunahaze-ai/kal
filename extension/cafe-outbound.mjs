import {destination, isCafe} from './hiringcafe.mjs';

// Injected into one extension-owned HiringCafe document only. Do not pass applicant data.
export async function employerButton(expected) {
  const url = new URL(location.href);
  if (url.origin !== new URL(expected).origin || url.pathname.replace(/\/$/, '') !== new URL(expected).pathname ||
      !/^\/job\/[\w.%~-]+\/?$/.test(url.pathname) || document.visibilityState !== 'hidden') return {};
  if (document.querySelector('#challenge-form,#challenge-running,#cf-challenge-running,form input[type=password]') ||
      /^(just a moment|attention required|verify you are human|too many requests)/i.test(document.title)) return {blocked:'challenge'};
  const matches = text => /^apply directly on employer['’]s site$/i.test((text || '').trim().replace(/\s+/g,' '));
  const controls = [];
  for (const el of document.querySelectorAll('button,a,[role=button],[role=link],span,div')) {
    if (el.childElementCount > 6 || !matches(el.textContent) || !el.getClientRects().length) continue;
    const control = el.closest('button,a,[role=button],[role=link]') || el;
    if (!matches(control.innerText) || (control.ariaLabel && !matches(control.ariaLabel)) ||
        control.form || control.closest('form,[form],[formaction],[hidden],[inert],[disabled],[aria-disabled=true],[aria-hidden=true],dialog,aside,nav,footer') ||
        control.matches('[type=submit],[type=reset]') || control.querySelector('input,textarea,select,form') ||
        !control.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) continue;
    if (!control.matches('button,a,[role=button],[role=link]') && getComputedStyle(control).cursor !== 'pointer') continue;
    if (!controls.some(other=>other.contains(control))) controls.push(control);
  }
  if (controls.length !== 1) return {ambiguous:controls.length > 1};
  const control = controls[0];
  if (control instanceof HTMLAnchorElement && control.hasAttribute('href')) {
    if (!control.href.startsWith('https:') || control.hasAttribute('download')) return {};
    if (new URL(control.href).origin !== location.origin) return {url:control.href};
  }
  // Capture the outgoing navigation without opening an employer popup or transferring focus.
  const originalOpen = window.open;
  const captured = new Set();
  const remember = value => {
    try {
      const target = new URL(String(value),location.href);
      if (target.protocol === 'https:' && target.origin !== location.origin) captured.add(target.href);
    } catch { /* Ignore non-URLs. */ }
  };
  const captureOpen = value => { remember(value); return null; };
  const preventSubmit = event => { event.preventDefault(); event.stopImmediatePropagation(); };
  const anchorClick = event => {
    const anchor = event.target.closest?.('a[href]');
    if (!anchor) return;
    event.preventDefault();
    remember(anchor.href);
  };
  try {
    window.open = captureOpen;
    if (window.open !== captureOpen) return {};
    window.addEventListener('submit',preventSubmit,true);
    window.addEventListener('click',anchorClick,true);
    control.click();
    const until = Date.now()+3500;
    while (!captured.size && Date.now()<until && document.hidden) {
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    return captured.size > 1 ? {ambiguous:true} : {url:[...captured][0] || null};
  } finally {
    if (window.open === captureOpen) window.open = originalOpen;
    window.removeEventListener('submit',preventSubmit,true);
    window.removeEventListener('click',anchorClick,true);
  }
}

export function outboundResult(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || isCafe(raw) ||
        !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(u.hostname) || u.href.length>2048 ||
        /(?:^|\.)(?:local|internal|localhost|hiringcafe\.com|hiring\.cafe)$/i.test(u.hostname) ||
        /(?:^|\/)(?:logout|signin|login|oauth|auth|submit|submitapplication)(?:\/|$)/i.test(u.pathname))
      return {reason:'no_link'};
    const job = destination(raw);
    if (job) return {target:job.applyUrl};
    // Do not retain opaque redirect tokens or unrelated tracking parameters.
    for (const key of [...u.searchParams.keys()]) {
      if (!/^(job_?id|gh_jid|requisition_?id|posting_?id|id|job|reqid)$/i.test(key)) u.searchParams.delete(key);
    }
    u.hash = '';
    if (u.pathname === '/' && !u.search) return {reason:'no_link'};
    return {reason:'unsupported', employerUrl:u.href};
  } catch { return {reason:'no_link'}; }
}

export async function captureOutbound(id, windowId, link, signal) {
  const tab = await chrome.tabs.get(id);
  if (tab.active || tab.windowId !== windowId || !isCafe(tab.url) ||
      new URL(tab.url).pathname.replace(/\/$/, '') !== new URL(link).pathname) return {reason:'unavailable'};
  signal.throwIfAborted();
  // A same-tab navigation destroys the injected function before it can return.
  let committed;
  const onCommit = event => {
    if (event.tabId === id && event.frameId === 0 && !isCafe(event.url)) committed = event.url;
  };
  chrome.webNavigation.onCommitted.addListener(onCommit);
  try {
    const [entry] = await chrome.scripting.executeScript({
      target:{tabId:id}, world:'MAIN',func:employerButton,args:[link],
    }).catch(()=>[]);
    const result = entry?.result;
    if (result?.blocked) return {blocked:'challenge'};
    if (result?.ambiguous) return {reason:'ambiguous'};
    if (result?.url) return outboundResult(result.url);
    if (!result && !committed) await new Promise(resolve=>setTimeout(resolve,600));
    return outboundResult(committed);
  } finally {
    chrome.webNavigation.onCommitted.removeListener(onCommit);
  }
}
