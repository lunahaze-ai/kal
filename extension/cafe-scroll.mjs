// Injected into the selected results document only. Keep all dependencies inside this function.
export function scanCafeResults(id, startUrl, restriction = "", expectedPage = 0, retryLink = null) {
  if (location.href !== startUrl) throw Error('Search changed');
  const controller = new AbortController();
  const {signal} = controller;
  const cancel = message => {
    if (message?.type === 'cafe-cancel' && message.id === id) controller.abort();
  };
  chrome.runtime.onMessage.addListener(cancel);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const seen = new Set();
  const sent = new Set();
  let unresolved = 0;
  let index = 0;
  let phase = 'failed';
  const directPhase = () => restriction || 'reading';
  let page = expectedPage;
  let pages = null;
  const report = (phase, url, extra = {}) => chrome.runtime.sendMessage({page, pages, ...extra, type: 'cafe-scan', id, phase, unresolved, url, index, background: document.hidden});
  let blocked, failure;
  async function ready() {
    while (!signal.aborted) {
      if (location.href !== startUrl) {
        phase = 'changed';
        throw Error();
      }
      const verification = document.querySelector('#challenge-form, #challenge-running, #cf-challenge-running') ||
        /^(just a moment|attention required|verify you are human|too many requests)/i.test(document.title);
      if (retryLink) {
        if (verification) {
          blocked = {blocked:'challenge'};
          throw Error();
        }
        return;
      }
      const reply = await report(verification ? 'verification' : directPhase());
      if (!reply) throw Error();
      if (!verification && reply.space && !signal.aborted) return;
      await sleep(1200);
    }
    throw Error();
  }
  function employer(url) {
    return /^https:\/\/(?:(?:job-boards|boards)\.greenhouse\.io|jobs\.ashbyhq\.com|jobs\.(?:eu\.)?lever\.co|(?:www\.)?(?:tower-research|klaviyo)\.com)\//i.test(url);
  }
  function posting(url) {
    return url.length <= 2048 && url.startsWith(location.origin + '/job/') &&
      /^\/job\/[\w.%~-]+\/?$/.test(new URL(url).pathname);
  }
  function links() {
    return Array.from(document.querySelectorAll('a[href]')).filter(a =>
      (posting(a.href) || employer(a.href)) && a.getClientRects().length);
  }
  function scroller(anchor) {
    for (let el = anchor?.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
    }
    return document.scrollingElement;
  }
  async function ledger(discovery) {
    if (retryLink) {
      blocked = discovery;
      return;
    }
    const response = await report(directPhase(), undefined, {discovery});
    if (!response || signal.aborted) throw Error();
    return response;
  }
  async function resolve(url) {
    failure = null;
    if (employer(url)) return url;
    // Only public, linked posting pages. Never load their scripts, images or private account data.
    await sleep(1500);
    await ready();
    const response = await fetch(url, {credentials: 'same-origin', redirect: 'manual', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])});
    if ([401, 403, 429].includes(response.status) || response.headers.get('cf-mitigated') === 'challenge') {
      // Respect the site cooldown without preventing direct employer capture.
      restriction = response.headers.get('cf-mitigated') === 'challenge' ? 'challenge'
        : response.status === 429 ? 'limited' : response.status === 401 ? 'signin' : 'denied';
      const header = response.headers.get('retry-after') || '';
      const retryAfter = /^\d+$/.test(header) ? Number(header) :
        Math.max(0, Math.ceil((Date.parse(header) - Date.now()) / 1000)) || 0;
      await ledger({blocked:restriction, retryAfter});
      return;
    }
    if (!response.ok && response.status >= 500) throw new TypeError('Posting temporarily unavailable');
    if (response.type === 'opaqueredirect') return;
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) {
      failure = 'inaccessible';
      return;
    }
    const fragment = document.createElement('template');
    fragment.innerHTML = await response.text();
    if (fragment.content.querySelector('#challenge-form, #challenge-running, #cf-challenge-running') ||
        /^(just a moment|attention required|verify you are human)/i.test(fragment.content.querySelector('title')?.textContent || '')) {
      restriction = 'challenge';
      await ledger({blocked:restriction});
      return;
    }
    if (fragment.content.querySelector('form input[type="password"]')) {
      restriction = 'signin';
      await ledger({blocked:restriction});
      return;
    }
    const candidates = new Set();
    for (const node of fragment.content.querySelectorAll('a[href],form[action],iframe[src]')) {
      const value = node.getAttribute('href') || node.getAttribute('action') || node.getAttribute('src');
      if (value && employer(value)) candidates.add(value);
    }
    // Prefer an unambiguous public JobPosting URL over unrelated footer links.
    const structured = new Set();
    for (const node of fragment.content.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const json = JSON.parse(node.textContent);
        const items = Array.isArray(json) ? json : json['@graph'] || [json];
        for (const item of items) {
          if (item?.['@type'] === 'JobPosting' && typeof item.url === 'string' && employer(item.url))
            structured.add(item.url);
        }
      } catch { /* Ignore invalid public structured data. */ }
    }
    if (structured.size === 1) return [...structured][0];
    if (!structured.size && candidates.size === 1) return [...candidates][0];
  }
  function pagination() {
    // A row of consecutive page numbers distinguishes results navigation from card sliders.
    const controls = 'button,a,[role="button"],[aria-current="page"],li,span,div,p';
    const number = el => /^\d{1,5}$/.test(el.textContent.trim()) ? Number(el.textContent.trim()) : 0;
    const bottom = links().at(-1)?.getBoundingClientRect().top ?? 0;
    const rows = new Set();
    for (const node of document.querySelectorAll(controls)) {
      if (node.closest('article,[role="article"],[aria-roledescription="carousel"]') ||
          node.childElementCount || !number(node) || !node.getClientRects().length ||
          node.getBoundingClientRect().top < bottom - 15) continue;
      let row = node.parentElement;
      for (let level = 0; level < 4 && row && row !== document.body; level++, row = row.parentElement) {
        if (rows.has(row) || row.children.length < 2 || row.children.length > 50) continue;
        rows.add(row);
        const children = [...row.children].filter(el => el.getClientRects().length);
        const nums = children.filter(el => number(el) && el.textContent.length < 30);
        if (nums.length < 2 || !nums.some((el,i) => i && number(el) === number(nums[i-1])+1) ||
            nums.some((el,i) => i && number(el) <= number(nums[i-1]))) continue;
        const control = el => el.matches('a,button,[role="button"]') ? el :
          el.querySelector('a,button,[role="button"]') || el;
        const selected = '[aria-current="page"],[aria-current="true"],[aria-selected="true"],[data-active="true"],.active,.selected';
        let marked = nums.filter(el => el.matches(selected) || el.querySelector(selected));
        if (!marked.length) marked = nums.filter(el => control(el).disabled);
        if (!marked.length) marked = nums.filter(el => {
          const bg = getComputedStyle(control(el)).backgroundColor;
          return bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)' &&
            nums.filter(n => getComputedStyle(control(n)).backgroundColor === bg).length === 1;
        });
        if (marked.length !== 1 || !nums.some(el => control(el).matches('a,button,[role="button"]') ||
            getComputedStyle(control(el)).cursor === 'pointer')) continue;
        const current = number(marked[0]);
        const last = nums.at(-1);
        const arrow = children[children.indexOf(last)+1];
        const next = nums.find(el => number(el) === current+1) ||
          (arrow && !number(arrow) && (arrow.querySelector('svg') || /next|›|→/i.test(arrow.textContent + control(arrow).ariaLabel)) ? arrow : null);
        const usable = el => el && !control(el).matches(':disabled,[aria-disabled="true"]') &&
          !el.matches('[disabled],[aria-disabled="true"],.disabled') &&
          getComputedStyle(control(el)).cursor !== 'not-allowed' &&
          getComputedStyle(control(el)).pointerEvents !== 'none' ? control(el) : null;
        return {current, last:number(last), first:usable(nums.find(el=>number(el)===1)), next:usable(next)};
      }
    }
  }
  const fingerprint = () => links().map(a=>a.href).join('\n');
  async function turn(button, target) {
    phase = 'pagination';
    if (!button || button.target === '_blank' || signal.aborted) return false;
    if (button.form && button.type === 'submit') return false;
    if (button.href) {
      const url = new URL(button.href);
      if (url.origin !== location.origin || url.pathname !== location.pathname || url.username || url.password) return false;
    }
    const before = fingerprint();
    if (!await report(directPhase(), undefined, {next:target}) || signal.aborted) return false;
    button.click();
    for (let attempt=0; attempt<30 && !signal.aborted; attempt++) {
      await sleep(500);
      const row = pagination();
      if (row?.current === target && fingerprint() && fingerprint() !== before) {
        page = target;
        pages = row.last;
        startUrl = location.href;
        phase = 'failed';
        return true;
      }
    }
    return false;
  }
  async function collect() {
    let first = !expectedPage;
    while (!signal.aborted) {
      let row = pagination();
      // A newly loaded search may still be hydrating its cards and page controls.
      for (let attempt=0; !row && !signal.aborted && attempt < (expectedPage ? 20 : 3); attempt++) {
        await sleep(300);
        row = pagination();
      }
      if (!row && expectedPage) { phase='pagination'; return; }
      if (row) {
        if (expectedPage && row.current !== expectedPage) { phase='pagination'; return; }
        page = row.current;
        pages = row.last;
      }
      expectedPage = 0;
      await ready();
      if (first && page > 1 && row?.first) {
        first = false;
        if (!await turn(row.first,1)) return;
        continue;
      }
      first = false;
      await scanPage();
      if (phase !== 'done' && phase !== 'empty') return;
      const pager = pagination();
      if (!pager?.next) return;
      if (page && pager.current !== page) { phase = 'changed'; return; }
      page = pager.current;
      pages = pager.last;
      if (!await turn(pager.next,page+1)) return;
    }
  }
  async function scanPage() {
    await ready();
    const batch = await ledger({retry:true});
    if (Array.isArray(batch.due)) restriction = batch.restriction || '';
    let root = scroller(links()[0]);
    root.scrollTop = 0;
    let idle = 0;
    let stalled = 0;
    while (idle < 8) {
      await sleep(1000);
      await ready();
      const anchors = links();
      if (anchors.length) {
        const next = scroller(anchors[0]);
        if (next !== root) {
          root = next;
          root.scrollTop = 0;
          idle = 0;
          continue;
        }
      }
      const before = seen.size;
      // Drain employer destinations before any optional detail lookups.
      const urls = anchors.map(a => posting(a.href) ? a.origin + a.pathname.replace(/\/$/, '') : a.href);
      const direct = urls.filter(employer);
      const indirect = [...new Set(urls.filter(url => !employer(url) && !seen.has(url)))];
      const known = {};
      const updates = [];
      for (let i=0; i<indirect.length; i+=100) {
        Object.assign(known, (await ledger({links:indirect.slice(i,i+100)})).known || {});
      }
      async function record(link, target, reason) {
        updates.push({link,target,reason});
        if (updates.length >= 50 || !restriction) await ledger({updates:updates.splice(0)});
      }
      for (const url of [...direct, ...indirect]) {
        if (seen.has(url)) continue;
        seen.add(url);
        const cached = Object.hasOwn(known,url);
        if (!cached && restriction && !employer(url)) {
          await record(url,null,'restricted');
          unresolved++;
          continue;
        }
        let target;
        try { target = cached ? known[url] : await resolve(url); }
        catch (error) {
          if (signal.aborted || phase !== 'failed' || error.name === 'Error') throw error;
          await record(url,null,'unavailable');
          unresolved++;
          continue;
        }
        if (!cached && !employer(url)) {
          await record(url,target || null,target ? 'resolved' : restriction ? 'restricted' : failure || 'render_pending');
        }
        if (!target) { unresolved++; continue; }
        if (sent.has(target)) continue;
        index++;
        let reply;
        do {
          await ready();
          reply = await report(directPhase(), target);
          if (!reply) throw Error();
        } while (reply.accepted !== index);
        sent.add(target);
      }
      if (updates.length) await ledger({updates});
      await ready();
      const top = root.scrollTop;
      root.scrollTop += Math.max(1, Math.floor(root.clientHeight * 0.8));
      stalled = seen.size === before ? stalled + 1 : 0;
      if (stalled >= 30) return;
      idle = seen.size === before && root.scrollTop === top ? idle + 1 : 0;
    }
    await ready();
    phase = seen.size ? 'done' : 'empty';
  }
  if (retryLink) {
    // Alarm-driven lookup only. Never scroll, paginate, or read the current page's listings.
    return (async () => {
      try {
        if (!posting(retryLink) || new URL(retryLink).search || new URL(retryLink).hash) return {unavailable:true};
        const target = await resolve(retryLink);
        return blocked || (failure ? {reason:failure} : {target:target || null});
      } catch {
        return blocked || {unavailable:true};
      } finally {
        chrome.runtime.onMessage.removeListener(cancel);
      }
    })();
  }
  void collect().catch(() => {}).finally(() => {
    chrome.runtime.onMessage.removeListener(cancel);
    if (!signal.aborted) report(phase).catch(() => {});
  });
}
