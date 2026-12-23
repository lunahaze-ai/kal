import {captureOutbound, outboundResult} from './cafe-outbound.mjs';
import {destination, isCafe} from './hiringcafe.mjs';
import {trackInspectionTab, closeInspectionTab, forgetInspectionTab} from './inspection-tabs.mjs';

// Runs in the isolated world of a temporary posting tab. Only inspect public links.
export async function inspectRenderedPosting(expected, waitMs = 6500) {
  const expectedUrl = new URL(expected);
  const deadline = Date.now() + waitMs;
  let previous = '';
  let stableSince = 0;
  let last;
  do {
    if (document.querySelector('#challenge-form,#challenge-running,#cf-challenge-running') ||
        /^(just a moment|attention required|verify you are human)/i.test(document.title)) return {blocked:'challenge'};
    if (/^too many requests/i.test(document.title)) return {blocked:'limited'};
    if (/^\/(login|signin|sign-in)(\/|$)/i.test(location.pathname) ||
        document.querySelector('form input[type="password"]')) return {blocked:'signin'};
    if (location.origin !== expectedUrl.origin ||
        location.pathname.replace(/\/$/,'') !== expectedUrl.pathname.replace(/\/$/,'')) return {reason:'inaccessible'};
    const primary = new Set(), hosted = new Set();
    for (const node of document.querySelectorAll(
      'a[href],button[formaction],form[action],iframe[src],[data-href],[data-apply-url],[data-application-url]')) {
      if (!node.getClientRects().length || node.closest('[hidden],[aria-hidden="true"],aside,nav,footer,[role="complementary"]')) continue;
      const label = (node.getAttribute('aria-label') || node.innerText || node.title || '').trim();
      const apply = /^(apply\b|go to (?:job|application)|view (?:original )?(?:job|posting)|original job|job posting|company application)/i.test(label);
      for (const attr of ['href','action','formaction','src','data-href','data-apply-url','data-application-url']) {
        const raw = node.getAttribute(attr);
        if (!raw || raw.length > 2048) continue;
        let url;
        try { url = new URL(raw,location.href); } catch { continue; }
        if (url.protocol !== 'https:' || url.port || url.username || url.password || url.origin === location.origin) continue;
        const supported = /^(?:(?:job-boards|boards)\.greenhouse\.io|jobs\.ashbyhq\.com|jobs\.(?:eu\.)?lever\.co|(?:www\.)?(?:tower-research|klaviyo)\.com)$/i.test(url.hostname);
        const explicit = apply || attr === 'data-apply-url' || attr === 'data-application-url';
        if (supported && url.pathname !== '/') (explicit ? primary : hosted).add(url.href);
        else if (explicit && /(?:^|\.)(myworkdayjobs\.com|smartrecruiters\.com|workable\.com|icims\.com|taleo\.net|jobs\.jobvite\.com)$/i.test(url.hostname)
            && url.pathname.split('/').filter(Boolean).length >= 2) primary.add('external:' + url.href);
      }
    }
    const links = primary.size ? primary : hosted;
    last = [...links].sort();
    const key = JSON.stringify(last);
    if (key !== previous) { previous = key; stableSince = Date.now(); }
    if (primary.size && Date.now()-stableSince >= 900) break;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve,300));
  } while (true);
  return {candidates:last.slice(0,12)};
}

export function selectPosting(info) {
  if (info?.blocked || info?.reason) return info;
  const urls = info?.candidates || [];
  const choices = new Map();
  const external = urls.filter(url => url.startsWith('external:'));
  for (const url of urls) {
    const job = destination(url);
    if (job) choices.set(job.canonical.toLowerCase(),job.applyUrl);
  }
  if (external.length === 1 && urls.length === 1) return outboundResult(external[0].slice(9));
  if (choices.size > 1 || external.length || (choices.size && urls.includes('unsupported'))) return {reason:'ambiguous'};
  if (choices.size === 1) return {target:[...choices.values()][0]};
  return {reason:urls.length === 1 && urls[0] === 'unsupported' ? 'unsupported' : 'no_link'};
}

export async function renderPosting(source, link, signal) {
  if (!isCafe(link) || new URL(link).origin !== new URL(source.url).origin ||
      !/^\/job\/[\w.%~-]+$/.test(new URL(link).pathname)) return {reason:'inaccessible'};
  let id;
  try {
    signal.throwIfAborted();
    const tab = await chrome.tabs.create({windowId:source.windowId,active:false,url:link});
    id = tab.id;
    await trackInspectionTab(tab,source.windowId);
    const deadline = Date.now()+12000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const current = await chrome.tabs.get(id);
      if (current.active || current.windowId !== source.windowId) return {reason:'unavailable'};
      if (current.status === 'complete' && current.url !== 'about:blank') {
        if (destination(current.url)) return {target:current.url};
        if (!isCafe(current.url)) return {reason:'inaccessible'};
        const [result] = await chrome.scripting.executeScript({
          target:{tabId:id},func:inspectRenderedPosting,args:[link],
        });
        const info = result?.result ? selectPosting(result.result) : {reason:'unavailable'};
        if (info.reason !== 'no_link') return info;
        return await captureOutbound(id,source.windowId,link,signal);
      }
      await new Promise(resolve=>setTimeout(resolve,350));
    }
  } catch { return {reason:'unavailable'}; }
  finally {
    if (id != null) {
      const current = await chrome.tabs.get(id).catch(()=>null);
      if (current && !current.active && current.windowId === source.windowId) await closeInspectionTab(id);
      else await forgetInspectionTab(id);
    }
  }
  return {reason:'unavailable'};
}
