(() => {
  const origin = location.origin;
  if (window.top !== window || location.protocol !== 'https:' || location.port
      || !/(^|\.)jobright\.ai$/i.test(location.hostname) || globalThis.offerPathJobRightCollector) return;
  globalThis.offerPathJobRightCollector = true;

  const detailPath = /^\/jobs\/info\/([\w-]{1,128})\/?$/;
  const titleSelector = 'h1[class*="job-title"], [class*="jobSimpleIntroduction"] h1, [class*="jobMainContentInfo"] h1';
  const companySelector = '[class*="jobSimpleIntroduction"] [class*="company-name"], [class*="company-row"] [class*="company-name"]';
  const drawerSelector = '[class*="jobDetailContent"], [class*="job-detail"]:has(h1)';
  const closeSelector = '[id*="job-detail-close-button"], [class*="job-detail-close"], [class*="jobDetailClose"], [aria-label="Close job detail" i]';
  const moreSelector = '[class*="index_job-more-button__"], [class*="job-more-button__"]';
  const menuSelector = '.ant-dropdown-menu, [role="menu"]';
  const hiddenJobsKey = 'offerPathBidHiddenLinkedInJobs';
  const hiddenLinkedIn = new Set();
  let hiddenStyle;
  let activeRun;
  let lastResult;

  function jobId(url) {
    try {
      const page = new URL(url, origin);
      if (page.origin !== origin || page.username || page.password) return null;
      return page.pathname.match(detailPath)?.[1]
        ?? page.hash.replace(/^#!?/, '').split('?')[0].match(detailPath)?.[1] ?? null;
    } catch {
      return null;
    }
  }

  function externalUrl(href) {
    if (!href) return '';
    try {
      const url = new URL(href, origin);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
      // Preserve an explicit destination for the companion to check inside a JobRight redirect.
      if (/(^|\.)jobright\.ai\.?$/i.test(url.hostname)
          && ![...url.searchParams.values()].some(value => /^(?:https?:)?\/\//i.test(value.trim()))) return '';
      return url.href;
    } catch {
      return '';
    }
  }

  function hideCardRule(id, declaration = 'display:none!important') {
    const route = `/jobs/info/${id}`;
    const links = [`a[href$="${route}"]`, `a[href$="${route}/"]`, `a[href*="${route}?"]`,
      `a[href*="${route}/?"]`, `a[href*="${route}#"]`];
    return `#jobs-page-main-content [class*="index_job-card__"]:has(${links.join(',')}) {${declaration}}`;
  }

  function paintHiddenLinkedIn(newId) {
    if (!document.documentElement || !hiddenLinkedIn.size) return false;
    if (!hiddenStyle?.isConnected) {
      hiddenStyle = document.createElement('style');
      // Tie hiding to the anchor's job ID. A virtual list can reuse the same card for another posting.
      hiddenStyle.textContent = [...hiddenLinkedIn].map(hideCardRule).join('\n');
      document.documentElement.append(hiddenStyle);
    } else if (newId) {
      hiddenStyle.textContent += '\n' + hideCardRule(newId);
    }
    return true;
  }

  function restoreHiddenLinkedIn() {
    try {
      const saved = JSON.parse(globalThis.sessionStorage?.getItem(hiddenJobsKey) || '[]');
      if (Array.isArray(saved)) for (const id of saved) {
        if (typeof id === 'string' && /^[\w-]{1,128}$/.test(id)) hiddenLinkedIn.add(id);
      }
    } catch {
      // The live collector can still dismiss listings without session storage.
    }
    paintHiddenLinkedIn();
  }

  function hideLinkedInInTab(id) {
    if (!viewport()) return false;
    const alreadyHidden = hiddenLinkedIn.has(id);
    hiddenLinkedIn.add(id);
    try {
      globalThis.sessionStorage?.setItem(hiddenJobsKey, JSON.stringify([...hiddenLinkedIn]));
    } catch {
      // Continue with a page-local hide if storage is unavailable.
    }
    return paintHiddenLinkedIn(alreadyHidden ? undefined : id);
  }

  const detailUrl = id => `${origin}/jobs/info/${id}`;
  const sourceOrigin = ['jobright.ai', 'www.jobright.ai'].includes(location.hostname) ? origin : 'https://jobright.ai';
  const readText = (root, selector) => root?.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const storedText = (value, limit) => Array.from(value.replace(/\p{C}/gu, '')).slice(0, limit).join('').trim();
  const viewport = () => document.querySelector('#jobs-page-main-content')?.querySelector('[class*="jobs-list-scrollable"]');

  function scrollContainer(list) {
    // The list can be inside the scrolling pane. Find the nearest ancestor
    // that actually scrolls, starting at a mounted JobRight card.
    const cardLink = list.querySelector?.('a[href*="/jobs/info/"]');
    for (let element = cardLink?.parentElement ?? list; element; element = element.parentElement) {
      if (element.clientHeight > 0 && element.scrollHeight > element.clientHeight + 1
          && /^(auto|scroll|overlay)$/.test(window.getComputedStyle?.(element).overflowY ?? '')) {
        return element;
      }
    }
    const page = document.scrollingElement;
    return page && page.scrollHeight > page.clientHeight + 1 ? page : list;
  }

  // Keep the board's virtual row measurements intact. Move the viewport instead.
  function advanceCard(id) {
    const list = viewport();
    if (!list) return;
    const rows = [...mountedJobs(list).values()];
    const index = rows.findIndex(row => row.id === id);
    if (index < 0) return;
    const current = rows[index].card?.getBoundingClientRect?.();
    if (!current?.height) return;
    const scroll = scrollContainer(list);
    const top = scroll === document.scrollingElement ? 0 : scroll.getBoundingClientRect?.().top;
    const next = rows[index + 1]?.card?.getBoundingClientRect?.();
    const distance = (next?.top ?? current.bottom) - top;
    if (!(distance > 0) || current.top >= top + scroll.clientHeight) return;
    scroll.scrollBy?.({top: Math.min(distance, scroll.clientHeight),
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
  }

  function showActivity(run) {
    if (!document.body?.append) return;
    const badge = document.createElement('div');
    badge.setAttribute('role', 'status');
    badge.style.cssText = 'position:fixed;bottom:22px;left:50%;transform:translateX(-50%);z-index:2147483646;pointer-events:none;display:flex;align-items:center;gap:12px;padding:11px 18px;border-radius:24px;border:1px solid #bce5db;background:#effbf7;color:#164e46;box-shadow:0 4px 20px #153b3620;font:600 14px/20px system-ui';
    const dot = document.createElement('span');
    dot.style.cssText = 'width:9px;height:9px;border-radius:50%;background:#198673';
    const text = document.createElement('span');
    badge.append(dot, text);
    document.body.append(badge);
    run.badge = badge;
    run.status = text;
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      dot.animate?.([{boxShadow:'0 0 0 0 #19867335'}, {boxShadow:'0 0 0 6px #19867305'}],
        {duration:1800, direction:'alternate', iterations:Infinity, easing:'ease-in-out'});
    }
    activity(run, 'Checking jobs');
  }

  function activity(run, phase) {
    if (run.status) run.status.textContent = `Pilot · ${phase} · ${run.collected} collected`;
  }

  function checkAccess(page, status) {
    const heading = page?.querySelector?.('h1, [role="alert"], [role="dialog"] h2');
    if ([401, 403, 429].includes(status) || /too many requests|rate limit exceeded|verify (?:you are human|your identity)|access denied|unusual traffic|account (?:restricted|suspended)|just a moment\.\.\./i.test(
        [page?.title, heading?.textContent].join(' '))) {
      throw Object.assign(new Error('JobRight access check. Collection stopped. Check your account and any wait instructions before restarting.'), {accessStop:true});
    }
  }

  function readMatchScore(root) {
    const block = root?.querySelector('[class*="job-card-sub-content-score"], [class*="index_job-display-score"]');
    const value = block?.querySelector('[class*="index_percent-value"]') ?? root?.querySelector('[class*="index_percent-value"]');
    const progress = block?.querySelector('[role="progressbar"][aria-valuenow]')
      ?? root?.querySelector('[role="progressbar"][aria-label*="match" i][aria-valuenow]');
    for (const raw of [value?.textContent, progress?.getAttribute('aria-valuenow')]) {
      const match = raw?.trim().match(/^(\d{1,3}(?:\.\d+)?)\s*%?$/);
      if (match && Number(match[1]) <= 100) return Number(match[1]);
    }
    return null;
  }

  function readDetail(root, scoreRoot = root) {
    const link = root.querySelector('a.index_origin__e6tHu, a[class*="index_origin"]');
    return {
      title: readText(root, titleSelector) || readText(root, 'h1'),
      company: readText(root, companySelector) || readText(root, '[class*="company-name"]'),
      applyUrl: externalUrl(link?.getAttribute('href')),
      matchScore: readMatchScore(scoreRoot),
    };
  }

  function readEmbeddedLink(html) {
    const escapedQuotes = html.replace(/\\"/g, '"');
    const urls = new Set();
    for (const [, value] of escapedQuotes.matchAll(/"(?:originalPostUrl|original_post_url|applyUrl|apply_url|externalApplyUrl)"\s*:\s*"([^"\r\n]+)"/gi)) {
      const url = externalUrl(value.replace(/\\+u002f|\\+\//gi, '/').replace(/\\+u0026/gi, '&'));
      if (url) urls.add(url);
    }
    return urls.size === 1 ? urls.values().next().value : '';
  }

  function mountedJobs(list) {
    const jobs = new Map();
    for (const anchor of list.querySelectorAll('a[href*="/jobs/info/"]')) {
      const id = jobId(anchor.getAttribute('href'));
      if (!id || jobs.has(id)) continue;
      const card = anchor.closest('[class*="index_job-card__"]');
      jobs.set(id, {
        id, anchor, card, matchScore: readMatchScore(card),
        title: readText(card, '[class*="job-title"]') || readText(card, 'h2, h3'),
        company: readText(card, '[class*="company-name"]') || readText(card, '[class*="company"]'),
      });
    }
    return jobs;
  }

  function pause(delay, signal) {
    if (signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      signal?.addEventListener('abort', finish, {once: true});
    });
  }

  const label = node => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const appliedLabel = node => /^(?:already )?applied$/i.test(label(node));
  const hideLabel = /^(?:remove from list|not interested(?: in this job)?|hide(?: this)? job|dismiss(?: this)? job)$/i;
  const displaysApplied = card => Boolean(card && (appliedLabel(card.querySelector('button[class*="index_apply-button__"]'))
    || [...(card.querySelectorAll?.('[class*="applied"], [class*="Applied"]') ?? [])].some(appliedLabel)));
  const visible = node => node.getClientRects().length > 0
    && !node.closest?.('[hidden], [aria-hidden="true"], .ant-dropdown-hidden');

  function jobSurface(id) {
    const list = viewport();
    if (list) return mountedJobs(list).get(id)?.card;
    if (jobId(location.href) === id) return document.querySelector('main, [role="main"]');
  }

  function clickControl(node) {
    if (typeof node.click === 'function') node.click();
    else node.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, view: window}));
  }

  async function dismissLinkedInCard(id, signal) {
    const card = jobSurface(id);
    if (!card || signal.aborted) return false;
    const matches = node => hideLabel.test(node.getAttribute?.('aria-label') || label(node));
    const enabled = node => visible(node) && node.getAttribute('aria-disabled') !== 'true'
      && !node.disabled && !node.classList.contains('ant-dropdown-menu-item-disabled');
    const waitForChange = async () => {
      for (let poll = 0; poll < 10 && !signal.aborted; ++poll) {
        if (!jobSurface(id)) return true;
        await pause(140, signal);
      }
      return false;
    };
    const direct = [...(card.querySelectorAll?.('button[aria-label], button[title], [role="button"][aria-label]') ?? [])]
      .filter(node => enabled(node) && (matches(node) || hideLabel.test(node.getAttribute('title') || '')));
    if (direct.length === 1 && direct[0].isConnected && jobSurface(id) === card) {
      clickControl(direct[0]);
      return waitForChange();
    }
    const more = card?.querySelector(moreSelector);
    if (!more?.isConnected || signal.aborted) return false;
    const trigger = more.querySelector('.ant-dropdown-trigger, [aria-haspopup="menu"], [aria-label="more-options"]')
      || more.querySelector('button, img[alt="more-options"]') || more;
    const menus = () => [...document.querySelectorAll(menuSelector)].filter(visible);
    const alreadyOpen = new Set(menus());
    const controlledMenus = () => {
      const controlled = trigger.getAttribute('aria-controls');
      return controlled ? menus().filter(menu =>
        menu.id === controlled || document.getElementById(controlled)?.contains(menu)) : [];
    };
    const openHere = controlledMenus().length > 0;
    try {
      if (!openHere) clickControl(trigger);
      for (let attempt = 0; attempt < 9 && !signal.aborted; ++attempt) {
        const current = jobSurface(id);
        if (current !== card) return !current;
        const candidates = trigger.getAttribute('aria-controls') ? controlledMenus()
          : menus().filter(menu => !alreadyOpen.has(menu));
        const actions = candidates.flatMap(menu => [...menu.querySelectorAll('.ant-dropdown-menu-item, [role="menuitem"]')])
          .filter(item => enabled(item) && matches(item));
        if (actions.length === 1) {
          clickControl(actions[0]);
          return await waitForChange();
        }
        await pause(80, signal);
      }
      return false;
    } finally {
      const opened = () => (trigger.getAttribute('aria-controls') ? controlledMenus() : menus())
        .filter(menu => !alreadyOpen.has(menu));
      // Ant Design listens for Escape in the menu. If it stays open, toggle only
      // the same card's trigger, and only while the menu we opened is still visible.
      const [menu, another] = opened();
      if (menu && !another) {
        (menu.querySelector?.(':focus') ?? menu).dispatchEvent?.(
          new KeyboardEvent('keydown', {key: 'Escape', code: 'Escape', bubbles: true}));
        if (opened().includes(menu) && trigger.isConnected !== false && jobSurface(id) === card) {
          clickControl(trigger);
        }
      }
    }
  }

  async function fetchDetail(id, signal) {
    if (signal.aborted) return null;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, {once: true});
    const timer = setTimeout(abort, 4500);
    try {
      const response = await fetch(detailUrl(id), {credentials: 'include', redirect: 'error', signal: controller.signal,
        headers: {Accept: 'text/html,application/xhtml+xml'}});
      checkAccess(null, response.status);
      if (!response.ok || jobId(response.url) !== id || signal.aborted) return null;
      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      checkAccess(doc);
      const detail = readDetail(doc);
      return {...detail, applyUrl: detail.applyUrl || readEmbeddedLink(html)};
    } catch (error) {
      if (error?.accessStop) throw error;
      return null;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  function mergeDetails(live, fetched) {
    if (!live || !fetched) return live ?? fetched;
    return {title: live.title || fetched.title, company: live.company || fetched.company,
      applyUrl: fetched.applyUrl || live.applyUrl, matchScore: fetched.matchScore ?? live.matchScore};
  }

  async function readLiveDetail(id, signal, {previous, needsScore = false} = {}) {
    let detail;
    for (let attempt = 0; attempt < 12 && !signal.aborted; ++attempt) {
      if (jobId(location.href) === id) {
        // A split-board drawer must use its own score, never another card's score.
        const scoreRoot = viewport() ? document.querySelector(drawerSelector) : document;
        const current = readDetail(scoreRoot ?? document, scoreRoot);
        // A route change can precede React replacing the previous job's drawer.
        if (!previous || current.applyUrl && current.applyUrl !== previous.applyUrl) {
          detail = current;
          if (detail.applyUrl && (!needsScore || detail.matchScore != null)) break;
        } else if (current.title && current.title !== previous.title) {
          detail = {...current, applyUrl: ''};
        }
      }
      if (attempt < 11) await pause(200, signal);
    }
    return detail;
  }

  async function readListDetail(entry, signal, minimum) {
    const fetched = await fetchDetail(entry.id, signal);
    const score = entry.matchScore ?? fetched?.matchScore;
    const needsScore = minimum != null && score == null;
    if (signal.aborted || (fetched?.applyUrl && !needsScore) || (minimum != null && score != null && score <= minimum)) return fetched;
    if (jobId(location.href) === entry.id) {
      return mergeDetails(await readLiveDetail(entry.id, signal, {needsScore}), fetched);
    }
    const list = viewport();
    const anchor = list && mountedJobs(list).get(entry.id)?.anchor;
    if (!anchor?.isConnected || anchor.getAttribute('target') === '_blank') return fetched;

    // JobRight opens this job-title link as a detail drawer on the split board.
    const previous = readDetail(document.querySelector(drawerSelector) ?? document);
    anchor.click();
    try {
      return mergeDetails(await readLiveDetail(entry.id, signal, {previous, needsScore}), fetched);
    } finally {
      if (jobId(location.href) === entry.id) {
        document.querySelector(closeSelector)?.click();
        await pause(250, signal);
      }
    }
  }

  const post = async (run, type, data) => chrome.runtime.sendMessage({type, runId: run.runId, ...data});

  function metrics(run) {
    return {added:run.links.size,duplicates:run.alreadySaved,
      filtered:run.alreadyApplied+run.unscored+run.linkedInExcluded,
      failed:run.skipped, unresolved:Math.max(0,run.collected-run.links.size)};
  }

  async function progress(run, running, message, completed = false, retryable = false) {
    const result = {running, message, completed, metrics:metrics(run), collected: run.collected, skipped: run.skipped, limit: run.limit,
      ...(retryable && {retryable: true})};
    if (!running) lastResult = {runId: run.runId, result, stopped: run.controller.signal.aborted};
    try {
      const reply = await post(run, 'offerpath-scrape-progress', result);
      if (running && reply?.accepted === false) run.controller.abort();
    } catch (error) {
      if (!running) console.warn('OfferPath Bid could not confirm final collection progress:', error.message);
    }
  }

  async function storeJob(run, entry, detail) {
    if (run.controller.signal.aborted) return;
    const applyUrl = detail?.applyUrl || '';
    const matchScore = entry.matchScore ?? detail?.matchScore;
    const job = {id: entry.id, title: storedText(detail?.title || entry.title || '', 300),
      company: storedText(detail?.company || entry.company || '', 200),
      applyUrl, sourceUrl: `${sourceOrigin}/jobs/info/${entry.id}`, ...(matchScore != null && {matchScore})};
    const reply = await post(run, 'offerpath-scrape-job', {job}).catch(() => null);
    if (!reply?.ok) {
      ++run.skipped;
      run.saveError = reply?.error;
      // Only a stopped run or a window switched to Apply ends collection; one bad job is skipped.
      if (!reply || reply.retryable || /collection was stopped|uses Apply/.test(reply.error || '')) {
        throw Object.assign(new Error(reply?.error || 'OfferPath could not save the collected job.'),
          {retryable: !reply || reply.retryable === true});
      }
      console.warn('OfferPath skipped a JobRight job it could not save:', entry.id, reply.error);
      return;
    }
    if (reply.excluded === 'linkedin') {
      if (reply.stored) return excludeLinkedIn(run, entry.id);
      ++run.skipped;
      return;
    }
    if (run.excludedJobIds.has(entry.id)) return;
    run.collectedJobIds.add(entry.id);
    ++run.collected;
    if (reply.savedApplyUrl) run.links.add(entry.id);
    if (reply.savedApplyUrl && !run.controller.signal.aborted) advanceCard(entry.id);
    activity(run, 'Collecting');
    await progress(run, true, `Collected ${run.collected} ${run.collected === 1 ? 'job' : 'jobs'}â€¦`);
  }

  async function excludeLinkedIn(run, id) {
    const {signal} = run.controller;
    if (signal.aborted || run.excludedJobIds.has(id)) return;
    run.excludedJobIds.add(id);
    run.links.delete(id);
    if (run.collectedJobIds.delete(id)) --run.collected;
    ++run.linkedInExcluded;
    if (hiddenLinkedIn.has(id)) {
      ++run.linkedInHidden;
      return;
    }
    let dismissed = false;
    try {
      dismissed = await dismissLinkedInCard(id, signal);
    } catch {
      // The list can recycle the card while JobRight updates it.
    }
    if (signal.aborted) return;
    if (dismissed || hideLinkedInInTab(id)) ++run.linkedInHidden;
  }

  async function flushExclusions(run) {
    for (const id of run.pendingExclusions) {
      run.pendingExclusions.delete(id);
      await excludeLinkedIn(run, id);
    }
  }

  async function collectJob(run, entry, read) {
    const {id} = entry;
    const score = entry.matchScore;
    if (run.excludedJobIds.has(id)) return;
    if (run.minimum != null && score != null && score <= run.minimum) {
      run.boundaryScore = score;
    } else if (run.savedJobIds.has(id)) {
      ++run.alreadySaved;
    } else if (displaysApplied(jobSurface(id))) {
      ++run.alreadyApplied;
    } else {
      if (run.lookups) {
        const rest = run.lookups % 20 === 0;
        activity(run, rest ? 'Taking a minute' : 'Waiting for next job');
        await pause(rest ? 60_000 : 6_000, run.controller.signal);
      }
      if (run.controller.signal.aborted) return;
      checkAccess(document);
      activity(run, 'Checking job');
      ++run.lookups;
      const detail = await read();
      checkAccess(document);
      const verified = score ?? detail?.matchScore;
      if (run.minimum != null && verified == null) {
        ++run.unscored;
      } else if (run.minimum != null && verified <= run.minimum) {
        run.boundaryScore = verified;
      } else {
        await storeJob(run, entry, detail);
      }
    }
  }

  async function collect(run) {
    const {signal} = run.controller;
    const seen = new Set();
    const atLimit = () => run.limit > 0 && run.collected >= run.limit;
    let finalMessage;
    let completed = false;
    let retryable = false;
    const heartbeat = typeof setInterval === 'function' ? setInterval(async () => {
      if (signal.aborted || run.heartbeatPending) return;
      run.heartbeatPending = true;
      try {
        const reply = await post(run, 'offerpath-scrape-progress', {heartbeat: true, running: true, metrics:metrics(run)});
        if (reply?.accepted === false) run.controller.abort();
      } catch {
        // The worker can recover an expired lease by querying this document.
      } finally {
        run.heartbeatPending = false;
      }
    }, 15_000) : undefined;
    try {
      showActivity(run);
      checkAccess(document);
      await progress(run, true, 'Reading JobRight jobsâ€¦');
      let list = viewport();
      const initialId = jobId(location.href);
      const startedOnBoard = !initialId && /^\/jobs(?:\/|$)/.test(location.pathname);
      if (initialId && !list && !signal.aborted) {
        await collectJob(run, {id: initialId, matchScore: readMatchScore(document)}, async () => {
          const live = await readLiveDetail(initialId, signal, {needsScore: run.minimum != null});
          if (live?.applyUrl && (run.minimum == null || live.matchScore != null)) return live;
          const fetched = await fetchDetail(initialId, signal);
          return mergeDetails(live, fetched);
        });
        seen.add(initialId);
      }

      for (let attempt = 0; !list && !initialId && !signal.aborted && attempt < 16; ++attempt) {
        await pause(300, signal);
        list = viewport();
      }

      if (list && !signal.aborted) scrollContainer(list).scrollTop = 0;
      let idle = 0;
      while (list && !signal.aborted && !atLimit() && run.boundaryScore == null && idle < 6) {
        checkAccess(document);
        await flushExclusions(run);
        const mounted = new Map();
        for (let sample = 0; sample < 3 && !signal.aborted; ++sample) {
          for (const [id, entry] of mountedJobs(list)) mounted.set(id, entry);
          if (sample < 2) await pause(150, signal);
          list = viewport() ?? list;
        }
        let discovered = false;
        for (const [id, entry] of mounted) {
          if (signal.aborted || atLimit() || run.boundaryScore != null) break;
          if (seen.has(id)) continue;
          seen.add(id);
          discovered = true;
          await collectJob(run, entry, () => readListDetail(entry, signal, run.minimum));
          await flushExclusions(run);
        }
        if (signal.aborted || atLimit() || run.boundaryScore != null) break;
        list = viewport();
        if (!list) break;
        const scroll = scrollContainer(list);
        const before = scroll.scrollTop;
        const bottom = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
        if (!discovered) scroll.scrollTop = Math.min(bottom, before + Math.max(1, Math.floor(scroll.clientHeight * 0.8)));
        idle = discovered || scroll.scrollTop > before ? 0 : idle + 1;
        // Give the next batch time to mount when the board reaches the bottom.
        await pause(idle ? 850 : 350, signal);
      }
      checkAccess(document);
      completed = Boolean(list && !signal.aborted && !atLimit());
      retryable = startedOnBoard && !list;
      if (!run.collected && run.saveError) {
        finalMessage = `Could not save jobs. ${run.saveError}`;
      } else if (!run.collected && !run.alreadySaved && !run.alreadyApplied && !run.unscored
          && !run.linkedInExcluded && run.boundaryScore == null) {
        finalMessage = retryable ? 'The JobRight jobs list did not load.'
          : 'No jobs were found. Open a JobRight jobs board or job detail.';
      }
    } catch (error) {
      finalMessage = error?.message || 'JobRight collection could not continue.';
      retryable = error?.retryable === true;
    } finally {
      run.finishing = true;
      run.badge?.remove();
      if (!signal.aborted) {
        for (const id of run.pendingExclusions) {
          if (!run.excludedJobIds.has(id)) hideLinkedInInTab(id);
        }
      }
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (signal.aborted) finalMessage = 'Collection stopped.';
      const summary = [finalMessage || `Collection finished with ${run.collected} eligible ${run.collected === 1 ? 'job' : 'jobs'}.`];
      if (run.alreadySaved) summary.push(`${run.alreadySaved} already saved for this applicant.`);
      if (run.alreadyApplied) summary.push(`${run.alreadyApplied} already applied on JobRight.`);
      if (run.boundaryScore != null) summary.push(`Reached ${run.boundaryScore}% at the ${run.minimum}% collection cutoff.`);
      if (run.unscored) summary.push(`${run.unscored} skipped because no match score was available.`);
      if (run.linkedInExcluded) summary.push(`${run.linkedInExcluded} LinkedIn ${run.linkedInExcluded === 1 ? 'job' : 'jobs'} recorded and excluded.`);
      if (run.linkedInHidden) summary.push(`${run.linkedInHidden} hidden on JobRight.`);
      if (run.skipped) summary.push(`${run.skipped} could not be saved and ${run.skipped === 1 ? 'was' : 'were'} skipped.`);
      try {
        await progress(run, false, summary.join(' '), completed && !signal.aborted, retryable && !signal.aborted);
      } finally {
        if (activeRun === run) activeRun = undefined;
      }
    }
  }

  restoreHiddenLinkedIn();
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type === 'offerpath-scrape-start') {
      if (activeRun && !activeRun.controller.signal.aborted) {
        reply(activeRun.runId === message.runId ? {ok: true} : {ok: false, error: 'JobRight collection is already running.'});
      } else if (!/^\/jobs(?:\/|$)/.test(location.pathname) && !jobId(location.href) && !viewport()) {
        reply({ok: false, error: 'Open a JobRight jobs board or job detail.'});
      } else {
        const run = {runId: message.runId, limit: Number.isSafeInteger(message.limit) && message.limit > 0 ? message.limit : 0,
          minimum: Number.isInteger(message.minimumMatchScore) && message.minimumMatchScore > 0 && message.minimumMatchScore <= 100
            ? message.minimumMatchScore : null,
          savedJobIds: new Set(Array.isArray(message.savedJobIds) ? message.savedJobIds : []),
          controller: new AbortController(), collected: 0, skipped: 0, alreadySaved: 0, alreadyApplied: 0, unscored: 0,
          boundaryScore: null, lookups: 0,
          linkedInExcluded: 0, linkedInHidden: 0, pendingExclusions: new Set(), excludedJobIds: new Set(), links:new Set(), collectedJobIds: new Set()};
        activeRun = run;
        reply({ok: true});
        collect(run).catch(error => console.warn('OfferPath Bid could not finish collection:', error.message));
      }
    } else if (message?.type === 'offerpath-scrape-excluded') {
      if (typeof message.id === 'string' && /^[\w-]{1,128}$/.test(message.id)) {
        if (activeRun && activeRun.runId === message.runId && !activeRun.controller.signal.aborted) {
          if (activeRun.finishing) hideLinkedInInTab(message.id);
          else activeRun.pendingExclusions.add(message.id);
        } else if (!activeRun && lastResult && lastResult.runId === message.runId && !lastResult.stopped) {
          hideLinkedInInTab(message.id);
        }
      }
      reply({ok: true});
    } else if (message?.type === 'offerpath-scrape-stop') {
      if (activeRun && (message.runId === undefined || message.runId === activeRun.runId)) activeRun.controller.abort();
      if (lastResult && (message.runId === undefined || message.runId === lastResult.runId)) lastResult.stopped = true;
      reply({ok: true});
    } else if (message?.type === 'offerpath-scrape-status') {
      const final = lastResult && lastResult.runId === message.runId ? lastResult.result : undefined;
      reply({ok: true, running: Boolean(!final && activeRun && activeRun.runId === message.runId && !activeRun.controller.signal.aborted), final});
    }
  });
})();
