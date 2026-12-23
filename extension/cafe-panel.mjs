import {keywords, preferences} from './hiringcafe.mjs';

export function sourceJobs(jobs, source) {
  if (source === 'all') return jobs;
  return jobs.filter(job => (job.discoverySource ?? 'jobright') === source ||
    source === 'hiringcafe' && job.alsoHiringCafe ||
    source === 'jobright' && (job.alsoJobright || Number.isFinite(job.matchScore)));
}

export function cafeVisible(state) {
  return !state.running && !state.discovery?.onJobright && (state.discovery?.onSource || state.discovery?.run?.active);
}

export function cafePanel(element, action, review) {
  const form = element('cafe-settings');
  const control = key => form.elements.namedItem(key);
  const saved = element('cafe-saved');
  const disclosure = element('cafe-review');
  const previous = element('cafe-previous');
  const next = element('cafe-next');
  const reviewLinks = element('cafe-review-links');
  const reviewStatus = element('cafe-review-status');
  let owner, offset = 0, generation = 0;
  async function showReview(start) {
    const current = ++generation;
    reviewLinks.replaceChildren();
    previous.hidden = next.hidden = true;
    reviewStatus.textContent = 'Loading saved links…';
    try {
      const {links, total} = await review(owner, start);
      if (current !== generation) return;
      offset = start;
      reviewStatus.textContent = total ? (start + 1) + '–' + (start + links.length) + ' of ' + total +
        ' saved for ' + owner : 'No unresolved links saved.';
      for (const {link, reason, employerUrl} of links) {
        if (!/^https:\/\/(hiringcafe\.com|hiring\.cafe)\/job\/[\w.%~-]+$/.test(link)) continue;
        const anchor = document.createElement('a');
        anchor.href = link;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        const label = {restricted:'Access limited', unavailable:'Temporary failure', unsupported:'Unsupported ATS',
          click_pending:'Priority retry', outbound_pending:'Queued for retry', render_pending:'Awaiting inspection', inaccessible:'Inaccessible', no_link:'Priority retry', button_missing:'No outbound link found', ambiguous:'Multiple links'};
        anchor.textContent = (label[reason] || 'Pending') + ' · ' + link.split('/').pop();
        anchor.title = reason + ' · ' + link;
        reviewLinks.append(anchor);
        if (employerUrl && /^https:\/\//i.test(employerUrl)) {
          const employer = document.createElement('a');
          employer.href = employerUrl;
          employer.target = '_blank';
          employer.rel = 'noopener noreferrer';
          employer.textContent = 'Employer · ' + new URL(employerUrl).hostname;
          employer.title = employerUrl;
          reviewLinks.append(employer);
        }
      }
      previous.hidden = start === 0;
      next.hidden = start + links.length >= total;
    } catch {
      if (current === generation) reviewStatus.textContent = 'Could not load saved links. Reopen to retry.';
    }
  }
  disclosure.ontoggle = () => { if (disclosure.open) showReview(0); };
  previous.onclick = () => showReview(Math.max(0,offset-25));
  next.onclick = () => showReview(offset+25);
  let snapshot;
  let dirty = false;
  function tags(name) {
    const field = control(name);
    const terms = keywords(field.value);
    element(name + '-tags').replaceChildren(...terms.map(term => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = term + ' ×';
      button.setAttribute('aria-label', 'Remove ' + term);
      button.addEventListener('click', () => {
        field.value = terms.filter(value => value !== term).join('\n');
        field.dispatchEvent(new Event('input', {bubbles: true}));
        field.focus();
      });
      return button;
    }));
  }
  form.addEventListener('input', event => {
    dirty = true;
    saved.textContent = 'Unsaved settings';
    if (['include', 'exclude'].includes(event.target.name)) tags(event.target.name);
  });
  function values() {
    const data = new FormData(form);
    return {enabled: data.has('enabled'), prefs: preferences({...Object.fromEntries(data),
      ...Object.fromEntries(['retrySaved', 'autoScroll', 'onePage', 'remote', 'fullTime', 'skipApplied'].map(key => [key, data.has(key)]))})};
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (await action('configure', values())) {
      dirty = false;
      saved.textContent = 'Settings saved.';
    }
  });
  element('stop-cafe').addEventListener('click', () => action('stop'));
  element('cafe-manual').addEventListener('click', () => action('manual'));
  return {
    async start() {
      if (!control('enabled').checked) {
        saved.textContent = 'Enable capture and save settings first.';
        return;
      }
      if (dirty && !await action('configure', values())) return;
      dirty = false;
      saved.textContent = '';
      await action('start');
    },
    render(state, pending, unavailable) {
      const visible = !!cafeVisible(state);
      const selected = element('scrape-applicant').value;
      disclosure.hidden = !visible || !selected;
      if (owner !== selected || (disclosure.hidden && disclosure.open)) {
        generation++;
        owner = selected;
        disclosure.open = false;
        reviewLinks.replaceChildren();
        reviewStatus.textContent = '';
      }
      form.hidden = element('cafe-summary').hidden = !visible;
      element('collection-settings').hidden = element('settings-summary').hidden = visible;
      element('scrape-title').textContent = visible ? 'HiringCafe collection' : 'JobRight collection';
      element('match-label').textContent = visible ? 'JobRight (%)' : 'Minimum match (%)';
      const info = state.discovery;
      const retry = info?.retry;
      const line = element('cafe-retries');
      line.hidden = !visible || !retry || retry.applicant !== selected;
      if (!line.hidden) {
        const when = retry.nextAt ? ' · Next check ' + new Date(retry.nextAt).toLocaleTimeString() : '';
        line.textContent = retry.status + ' · ' + retry.remaining + ' pending · ' + retry.attempts +
          ' attempted · ' + retry.resolved + ' resolved · ' + retry.added + ' added' + when;
      }
      const run = info?.run;
      const active = !!run?.active;
      element('cafe-feedback').hidden = !visible || !active;
      const stop = element('stop-cafe');
      stop.hidden = visible || !active;
      if (!visible) {
        if (active) {
          element('collector').disabled = true;
          element('switch-role').disabled = true;
          stop.disabled = !!pending;
        }
        return;
      }
      const {prefs, enabled} = info;
      const key = JSON.stringify([prefs, enabled]);
      if (key !== snapshot) {
        snapshot = key;
        dirty = false;
        for (const [name, value] of Object.entries({retrySaved:true, refreshMinutes: 10, ...prefs, enabled})) {
          const field = control(name);
          if (field.type === 'checkbox') field.checked = value;
          else field.value = value;
        }
        tags('include');
        tags('exclude');
        saved.textContent = '';
      }
      for (const field of form.elements) field.disabled = active || !!pending;
      element('cafe-summary').textContent = !enabled ? 'Disabled' :
        (keywords(prefs.include).length + keywords(prefs.exclude).length || 'No') + ' keywords · ' +
        control('ats').querySelector('option[value="' + prefs.ats + '"]').textContent.replace('All supported providers', 'All ATS');
      const collector = element('collector');
      collector.textContent = pending || (active ? 'Stop Capture' : 'Start Capture');
      collector.disabled = !!pending || !active && (unavailable || !enabled);
      collector.classList.toggle('primary', !active);
      const status = active ? run.scan || 'Capture active' : enabled ? 'Capture stopped' : 'Capture disabled';
      element('collection-dot').dataset.state = active && !run.restriction && (!run.scanEnded || run.waiting || run.reloading) &&
        run.scan !== 'Results paused' ? 'running' : 'stopped';
      const seconds = Math.max(0, Math.ceil(((run?.refreshAt || 0) - Date.now()) / 1000));
      const guidance = {
        'Waiting to refresh': 'Scan ' + run?.pass + ' complete. Refresh in ' + Math.floor(seconds / 60) +
          ':' + String(seconds % 60).padStart(2, '0') + '.',
        'Refreshing HiringCafe': 'Reloading the same search in its original tab.',
        'Finishing scan': 'Finishing remaining checks before the next refresh.',
        'No links found': 'No posting links detected. Check your results or try Classic.',
        'Scan finished': 'End of loaded results. Stop Capture to start another search.',
        'Results paused': 'Waiting for the HiringCafe results page to become available.',
        'Scanning in background': 'Keep the HiringCafe tab open. You can work in other tabs.',
        'Pagination paused': 'Could not verify the next page. Check the search before restarting.',
        'Search changed': 'Stop and restart capture on the new search.',
        'Scan interrupted': 'Refresh the results and restart capture.',
        'Direct links only': (run?.restriction || 'Access limited') +
          '. Auto-scroll continues for direct employer links. ' + (run?.retryAt
            ? 'Detail checks eligible after ' + new Date(run.retryAt).toLocaleTimeString() + '.'
            : 'Detail requests paused.'),
        'Scanning results': 'You can switch tabs. Keep the search open.',
      };
      const detail = active
        ? run.pending ? 'Checking ' + run.pending + (run.pending === 1 ? ' posting…' : ' postings…') : guidance[run.scan] || run.message
        : enabled ? prefs.autoScroll ? 'Start capture to scan this search automatically.' : 'Start capture, then open employer postings from this tab.' : 'Enable capture in Collection settings.';
      for (const [id, value] of [['collection-status', status], ['collection-detail', detail]]) {
        const node = element(id);
        if (node.textContent !== value) node.textContent = value;
      }
      element('cafe-manual').disabled = !!pending;
      element('cafe-manual').hidden = !active || info.onSource;
      element('collection-detail').hidden = false;
      if (active) {
        element('cafe-progress').textContent = [run.page && 'Page ' + run.page +
          (run.pages > run.page ? ' / ' + run.pages : ''), run.skipped && run.skipped + ' previously checked', run.recovered && run.recovered + ' resolved on retry'].filter(Boolean).join(' · ');
        element('cafe-counts').textContent = [run.added + ' added', run.duplicates + (run.duplicates === 1 ? ' duplicate' : ' duplicates'),
          run.filtered + ' filtered', run.unresolved && run.unresolved + ' unresolved', run.failed && run.failed + ' failed'].filter(Boolean).join(' · ');
        element('switch-role').disabled = true;
        element('switch-role').title = 'Stop capture before switching to Apply';
      }
    },
  };
}
