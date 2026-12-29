import {localInbox} from './scrape-settings.mjs';
import {cafePanel, cafeVisible, sourceJobs} from './cafe-panel.mjs';
import {canonicalPostingUrl} from './form.mjs';
import {showVersionBadge} from './update.mjs';
import {detachedWindowId, panelPage} from './panel-window.mjs';

const sites = {
  'job-boards.greenhouse.io': 'Greenhouse',
  'jobs.ashbyhq.com': 'Ashby',
  'jobs.lever.co': 'Lever',
  'jobs.eu.lever.co': 'Lever EU',
};

function webUrl(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return '';
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return value.trim();
  } catch {
    // A missing or unusable employer link can fall back to the JobRight posting.
  }
  return '';
}

export function jobDestination(job) {
  const employerUrl = webUrl(job.applyUrl);
  const canonical = canonicalPostingUrl(job.canonical) || canonicalPostingUrl(employerUrl);
  const platform = canonical ? sites[new URL(canonical).hostname] : '';
  return {
    url: employerUrl || webUrl(job.sourceUrl),
    site: platform || (employerUrl ? new URL(employerUrl).hostname : 'JobRight'),
  };
}

const hasScore = job => Number.isFinite(job.matchScore) && job.matchScore >= 0 && job.matchScore <= 100;
const belowScore = (job, cutoff) => cutoff != null && hasScore(job) && job.matchScore < cutoff;

export function visibleCategoryJobs(jobs, category, minimum, query = '', sort = 'recent') {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = jobs.filter(job => job.category === category
    && (minimum == null || job.discoverySource === 'hiringcafe' && !hasScore(job) || hasScore(job) && job.matchScore >= minimum)
    && terms.every(term => `${job.title ?? ''} ${job.company ?? ''}`.toLowerCase().includes(term)));
  return sort === 'score' ? matches.sort((a, b) => (hasScore(b) ? b.matchScore : -1) - (hasScore(a) ? a.matchScore : -1)) : matches;
}

export function categoryClipboardRows(jobs, category, minimum = null, query = '', sort = 'recent') {
  const cell = value => String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  return visibleCategoryJobs(jobs, category, minimum, query, sort).flatMap(job => {
    const {url} = jobDestination(job);
    return url ? [[cell(job.company), cell(job.title), url].join('\t')] : [];
  });
}

export function selectedJobIds(jobs, selected, category = 'one-page') {
  return jobs.filter(job => job.category === category && selected.has(job.id)).map(job => job.id);
}

export function retainSelectedJobs(jobs, selected, sent) {
  return new Set(jobs.filter(job => job.category !== 'checking' && selected.has(job.id) && !sent.has(job.id)).map(job => job.id));
}

const countLabel = (count, unit) => `${count} ${unit}${count === 1 ? '' : 's'}`;
const categoryNames = {'one-page': 'One-page jobs', complex: 'Other and complex jobs'};
const jobsPerPage = 50;
const sentVersion = job => JSON.stringify([job.category, job.applyUrl, job.canonical]);

export function jobReason(reason) {
  if (reason === 'unusable-link') return 'The employer link could not be read. Open the JobRight posting.';
  if (reason === 'No matching Greenhouse application was found on the employer page.') {
    return 'The employer uses an application page that OfferPath could not verify as one-page.';
  }
  return reason === 'missing-link' ? 'Employer link unavailable. Open the JobRight posting.' : reason;
}

export function platformDetail(binding) {
  if (binding?.state === 'unavailable') return binding.error || 'Sync unavailable';
  if (!binding?.bound) return '';
  const states = {ready: 'Connected', backoff: 'Waiting to retry', re_pair_required: 'Pair this device again', blocked: 'Sync blocked'};
  const {pending = 0, accepted = 0, skipped = 0, skipReasons = {}} = binding.stats ?? {};
  const reasons = Object.entries(skipReasons).map(([reason, count]) => `${count} ${reason.replaceAll('_', ' ')}`);
  return [states[binding.state] ?? 'Sync unavailable', `${pending} pending`, `${accepted} accepted`, `${skipped} skipped`, ...reasons].join(' · ');
}

export function handoffFeedback({accepted, duplicates, skipped, platform}) {
  if (platform) return [
    `${countLabel(accepted, 'job')} queued for sync.`,
    duplicates ? `${countLabel(duplicates, 'duplicate')} skipped.` : '',
    skipped ? `${countLabel(skipped, 'job')} skipped.` : '',
  ].filter(Boolean).join(' ');
  const messages = [];
  if (accepted || !duplicates && !skipped) messages.push(`${countLabel(accepted, 'job')} sent to Queue.`);
  if (duplicates) messages.push(`${countLabel(duplicates, 'duplicate')} skipped.`);
  if (skipped) {
    messages.push(`${countLabel(skipped, 'job')} skipped because ${skipped === 1 ? 'it is' : 'they are'} no longer one-page.`);
  }
  return messages.join(' ');
}

export function captureSummary(metrics) {
  const {added=0,duplicates=0,filtered=0,failed=0,unresolved=0}=metrics||{};
  const total=added+duplicates+filtered+failed+unresolved;
  if(!total) return null;
  const rate=added/total;
  const details=[total.toLocaleString()+' reviewed'];
  for(const [n,label] of [[duplicates,'already saved'],[filtered,'filtered'],[unresolved,'unresolved'],[failed,'failed']]){
    if(n) details.push(n.toLocaleString()+' '+label);
  }
  return {rate,links:countLabel(added,'link')+' saved',details:details.join(' \u00b7 ')};
}

function renderJob(job, sent) {
  const destination = jobDestination(job);
  const title = job.title || 'Untitled job';
  const item = document.createElement('li');
  item.className = 'scrape-job';

  const select = document.createElement('input');
  select.type = 'checkbox';
  select.disabled = sent;
  select.dataset.jobId = job.id;
  select.setAttribute('aria-label', `Select ${title}${job.company ? ` at ${job.company}` : ''}`);
  const hitArea = document.createElement('label');
  hitArea.className = 'job-select';
  hitArea.append(select);
  item.append(hitArea);

  const details = document.createElement('div');
  details.className = 'job-info';
  const heading = document.createElement('h2');
  if (destination.url) {
    const link = document.createElement('a');
    link.textContent = title;
    link.dataset.jobId = job.id;
    link.href = destination.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    heading.append(link);
  } else {
    heading.textContent = title;
  }
  const metadata = document.createElement('p');
  metadata.className = 'job-meta';
  if (job.discoverySource === 'hiringcafe') {
    metadata.title = [job.location, job.workplaceType, job.employmentType, job.compensation].filter(Boolean).join(' · ');
  }
  metadata.textContent = [job.company || job.boardIdentifier, destination.site,
    job.discoverySource === 'hiringcafe' && 'HiringCafe'].filter(Boolean).join(' · ');
  if (sent) {
    const label = document.createElement('span');
    label.className = 'sent-label';
    label.textContent = 'Sent ·';
    metadata.prepend(label);
  }
  details.append(heading, metadata);
  if (job.reason && job.category === 'complex') {
    const reason = document.createElement('p');
    reason.className = 'job-reason';
    reason.textContent = jobReason(job.reason);
    details.append(reason);
  }
  item.append(details);
  const score = document.createElement('span');
  score.className = 'job-score';
  score.textContent = hasScore(job) ? `${job.matchScore}%` : job.discoverySource === 'hiringcafe' ? '' : 'Unscored';
  if (hasScore(job)) {
    score.setAttribute('aria-label', `${job.matchScore}% match`);
    score.title = 'JobRight match score';
  }
  if (score.textContent) item.append(score);

  return item;
}

function connectScrapePage() {
  const element = id => document.getElementById(id);
  showVersionBadge(element('version-badge'));
  const categories = document.querySelectorAll('[data-category]');
  const results = element('job-results');
  const collector = element('collector');
  const switchRole = element('switch-role');
  const copy = element('copy-links');
  const copyText = element('copy-text');
  const clear = element('clear-links');
  const scoreFilter = element('filter-match-score');
  const search = element('job-search');
  const sortJobs = element('job-sort');
  const resetFilters = element('reset-filters');
  const showMore = element('show-more-jobs');
  let shownCount = jobsPerPage;
  const deleteLow = element('delete-low-scores');
  const deleteDialog = element('delete-score-dialog');
  let deleteSelection;
  let clearing = false;
  const applicant = element('scrape-applicant');
  const sendSelected = element('send-selected');
  const selectAll = element('select-all');
  const retryApplicants = element('retry-applicants');
  const settingsForm = element('collection-settings');
  const minimumMatch = element('minimum-match-score');
  const refreshMinutes = element('refresh-minutes');
  const saveSettings = element('save-collection-settings');
  const settingsStatus = element('collection-settings-status');
  let settingsLoaded = false;
  let windowId = detachedWindowId();
  let category = 'one-page';
  let state = {jobs: [], running: false, message: ''};
  let selected = new Set();
  let loaded = false;
  let stateRequest;
  let pendingCollection = '';
  let collectionError = '';
  let connectionError = '';
  let switching = false;
  let sending = false;
  const sentIds = new Map();
  let applicantsAvailable = false;
  let applicantsRequest;
  let applicantsKey = '';
  let renderedResults = '';
  let inboxGeneration = 0;
  const cutoff = () => scoreFilter.validity.valid && scoreFilter.value !== '' ? scoreFilter.valueAsNumber : null;
  const source = element('discovery-filter');
  const filteredSource = () => sourceJobs(state.jobs, source.value);
  const cafe = cafePanel(element, captureAction, (name, offset) =>
    request('scrape-cafe', {command:'review', applicant:name, offset}));
  const visibleJobs = () => visibleCategoryJobs(filteredSource(), category, cutoff(), search.value, sortJobs.value);

  async function request(action, payload = {}) {
    windowId ??= (await chrome.windows.getCurrent()).id;
    if (!Number.isInteger(windowId)) throw new Error('OfferPath Bid could not identify the browser window.');
    const reply = await chrome.runtime.sendMessage({action, windowId, ...payload});
    if (!reply?.ok) throw new Error(reply?.error || 'OfferPath Bid’s background worker did not respond.');
    return reply.result;
  }

  function setText(target, value) {
    if (target.textContent !== value) target.textContent = value;
  }

  function feedback(message, tone = '') {
    const notice = element('scrape-feedback');
    notice.dataset.tone = tone;
    setText(notice, message);
    notice.hidden = !message;
  }

  function renderActions() {
    const filtered = visibleJobs();
    const selectedCount = selectedJobIds(filtered, selected, category).length;
    const validFilter = scoreFilter.validity.valid;
    copy.disabled = !scoreFilter.validity.valid || !filtered.some(job => jobDestination(job).url);
    copy.title = 'Copy company, title, and URL for all matching results';
    const listedJobs = filteredSource().filter(job => job.category === category);
    const listed = listedJobs.length;
    const visibleIds = filtered.slice(0, shownCount).map(job => job.id).filter(id => !sentIds.has(id));
    const lowCount = listedJobs.filter(job => belowScore(job, cutoff())).length;
    deleteLow.disabled = !applicant.value || !lowCount || clearing || sending || Boolean(connectionError);
    setText(deleteLow, lowCount ? `Delete ${lowCount} below cutoff` : 'Delete below cutoff');
    resetFilters.hidden = source.value === 'all' && validFilter && !search.value && !scoreFilter.value && sortJobs.value === 'recent';
    setText(element('filter-match-status'), !validFilter ? 'Enter a score from 0 to 100.'
      : filtered.length !== listed ? `${filtered.length} of ${countLabel(listed, 'job')}`
        : countLabel(filtered.length, 'job'));
    const allSelected = visibleIds.length > 0 && visibleIds.every(id => selected.has(id));
    selectAll.disabled = !validFilter || !visibleIds.length || sending || clearing;
    setText(selectAll, allSelected ? 'Deselect' : 'Select shown');
    selectAll.setAttribute('aria-label', allSelected ? 'Deselect shown jobs' : 'Select shown jobs');
    deleteLow.disabled ||= source.value !== 'all';
    clear.disabled = source.value !== 'all' || !applicant.value || !listed || clearing || sending || Boolean(connectionError);
    applicant.disabled = !applicantsAvailable || sending || clearing || state.running || state.discovery?.run?.active || Boolean(pendingCollection);
    const currentBinding = category === 'complex' ? state.complexPlatform : state.platform;
    const destinationReady = currentBinding?.bound === true || category === 'one-page' && currentBinding?.bound === false;
    const local = applicant.value === localInbox;
    sendSelected.hidden = local;
    sendSelected.disabled = local || !validFilter || !applicantsAvailable || !applicant.value || !selectedCount || sending || clearing
      || !destinationReady || Boolean(connectionError) || currentBinding?.state === 'unavailable';
    sendSelected.classList.toggle('primary', !sendSelected.disabled);
    setText(sendSelected, sending ? 'Sending…' : selectedCount ? `Send ${selectedCount} to Queue` : 'Send to Queue');
    const route = element('platform-detail');
    const platformStatus = platformDetail(currentBinding);
    const destination = connectionError ? 'Queue status unavailable'
      : platformStatus ? `OfferPath Platform · ${platformStatus}`
        : !currentBinding ? 'Checking queue…'
          : category === 'one-page' ? 'Destination · Local application queue'
            : 'Pair a Complex queue to send these jobs.';
    setText(route, local ? 'Saved on this laptop. Copy links copies all filtered results in this category.' : destination);
    route.hidden = !applicant.value;
    for (const checkbox of results.querySelectorAll('input[data-job-id]')) {
      checkbox.checked = selected.has(checkbox.dataset.jobId);
      checkbox.disabled = sending || clearing || sentIds.has(checkbox.dataset.jobId);
    }
  }

  function render() {
    const {running, phase, message} = state;
    const jobs = filteredSource();
    source.hidden = source.value === 'all' && !cafeVisible(state) && !state.jobs.some(job => job.discoverySource === 'hiringcafe');
    collector.disabled = !loaded || Boolean(pendingCollection) || !running && (Boolean(connectionError) || !applicant.value) || switching;
    switchRole.disabled = Boolean(pendingCollection) || running || switching || sending || clearing;
    switchRole.title = running ? 'Stop collecting before switching to Apply' : '';
    collector.classList.toggle('primary', !running);
    setText(collector, pendingCollection || (running ? 'Stop collecting' : 'Start collecting'));
    const countdown = element('refresh-countdown');
    countdown.hidden = !running || phase !== 'waiting' || !state.refreshAt;
    if (!countdown.hidden) setText(countdown, `${Math.max(0, Math.ceil((state.refreshAt - Date.now()) / 1000))}s`);
    if (!cafeVisible(state)) {
      const status = !running ? (connectionError ? 'Collection unavailable' : 'Collection stopped')
        : phase === 'refreshing' ? 'Refreshing JobRight' : phase === 'retrying' ? 'Waiting to retry JobRight'
          : phase === 'waiting' ? 'Waiting for refresh' : 'Collecting links';
      setText(element('collection-status'), loaded || connectionError ? status : 'Connecting…');
      element('collection-dot').dataset.state = running && !connectionError ? 'running' : 'stopped';
      const detail = element('collection-detail');
      const detailText = message || (!running && 'Open a JobRight jobs page in this Chrome window to begin.') || '';
      setText(detail, detailText);
      detail.hidden = !detailText || detailText === `${status}.`;
    }
    const run=state.discovery?.run;
    const metrics=captureSummary(cafeVisible(state)
      ? (!run?.applicant || run.applicant===applicant.value ? run : null)
      : state.applicant===applicant.value ? state.metrics : null);
    element('capture-summary').hidden=!metrics;
    if(metrics) {
      setText(element('capture-links'),metrics.links);
      setText(element('capture-rate'),metrics.rate.toLocaleString(undefined,{style:'percent',maximumFractionDigits:1})+' of reviewed');
      element('capture-meter').value=metrics.rate;
      setText(element('capture-breakdown'),metrics.details);
      if(!cafeVisible(state) && /^Collected \d+ jobs?/.test(message)) element('collection-detail').hidden=true;
    }
    setText(element('collection-total'), countLabel(jobs.length, 'job'));
    const error = element('collection-error');
    setText(error, collectionError || connectionError);
    error.hidden = !(collectionError || connectionError);

    const checking = jobs.filter(job => job.category === 'checking');
    element('checking').hidden = checking.length === 0;
    const checkingTitle = checking.length === 1 && checking[0].title ? ` · ${checking[0].title}` : '';
    setText(element('checking-status'), `Checking ${countLabel(checking.length, 'link')}${checkingTitle}`);
    for (const button of categories) {
      const name = button.dataset.category;
      button.setAttribute('aria-pressed', String(name === category));
      setText(element(`${name}-count`), String(jobs.filter(job => job.category === name).length));
    }

    const filtered = visibleJobs();
    const visible = filtered.slice(0, shownCount);
    showMore.hidden = filtered.length <= shownCount;
    setText(showMore, `Show more (${filtered.length - visible.length} left)`);
    const sentSnapshot = visible.filter(job => sentIds.has(job.id)).map(job => job.id).join(',');
    const displayKey = JSON.stringify(visible) + sentSnapshot;
    results.setAttribute('aria-label', categoryNames[category]);
    if (displayKey !== renderedResults) {
      const focused = document.activeElement;
      const focusId = results.contains(focused) && focused.dataset.jobId;
      results.replaceChildren(...visible.map(job => renderJob(job, sentIds.has(job.id))));
      if (focusId) {
        const replacement = [...results.querySelectorAll(focused.localName)].find(node => node.dataset.jobId === focusId);
        (replacement?.disabled ? results : replacement ?? results).focus({preventScroll: true});
      }
      renderedResults = displayKey;
    }
    const empty = element('job-empty');
    setText(empty, !applicant.value ? 'Select an applicant to see collected jobs.'
      : jobs.some(job => job.category === category) ? 'No jobs match these filters.'
        : checking.length ? 'Jobs will appear here once their links are checked.'
          : `No ${categoryNames[category].toLowerCase()} yet.`);
    empty.hidden = visible.length > 0;
    renderActions();
    cafe.render(state, pendingCollection, !loaded || !applicant.value || switching || Boolean(connectionError));
  }

  function refreshState() {
    const requestedApplicant = applicant.value;
    const generation = inboxGeneration;
    stateRequest ??= request('scrape-state', {revision: state.revision, applicant: requestedApplicant})
      .then(result => {
        if (generation !== inboxGeneration || !result.running && !result.discovery?.run?.active && requestedApplicant !== applicant.value) return;
        const {jobsError, ...current} = result;
        if (current.applicant !== state.applicant) {
          selected.clear();
          sentIds.clear();
          shownCount = jobsPerPage;
        }
        state = {...state, ...current};
        if ((current.running || current.discovery?.run?.active) && current.applicant && applicant.querySelector('option')) applicant.value = current.applicant;
        loaded = true;
        connectionError = jobsError || '';
        if (current.jobs && sentIds.size) {
          const currentJobs = new Map(current.jobs.map(job => [job.id, sentVersion(job)]));
          for (const [id, version] of sentIds) {
            if (currentJobs.get(id) !== version) sentIds.delete(id);
          }
        }
        selected = retainSelectedJobs(state.jobs, selected, sentIds);
      })
      .catch(error => { if (generation === inboxGeneration) connectionError = error.message; })
      .finally(() => {
        stateRequest = undefined;
        render();
      });
    return stateRequest;
  }

  function refreshApplicants() {
    retryApplicants.disabled = true;
    applicantsRequest ??= request('scrape-applicants')
      .then(people => {
        const options = people.map(person => [
          person.readiness && person.readiness !== 'ready' ? `${person.display || person.name} (needs setup)` : person.display || person.name,
          person.name,
        ]);
        options.push(['Local inbox · no applicant needed', localInbox]);
        const key = JSON.stringify(options);
        if (key !== applicantsKey) {
          const previous = state.running ? state.applicant : state.discovery?.run?.active ? state.discovery.run.applicant : applicant.value;
          applicant.replaceChildren(new Option('Select applicant', ''), ...options.map(option => new Option(...option)));
          if (options.some(([, name]) => name === previous)) applicant.value = previous;
          else if (!previous && options.length === 1) applicant.value = localInbox;
          applicantsKey = key;
        }
        applicantsAvailable = options.length > 0;
        if (!applicantsAvailable) setText(element('applicant-error'), 'No applicants available in the companion.');
      })
      .catch(error => {
        applicantsAvailable = false;
        setText(element('applicant-error'), error.message);
      })
      .finally(() => {
        applicantsRequest = undefined;
        retryApplicants.disabled = false;
        element('applicant-recovery').hidden = applicantsAvailable;
        render();
      });
    return applicantsRequest;
  }

  async function loadSettings() {
    try {
      const settings = await request('scrape-settings');
      minimumMatch.value = String(settings.minimumMatchScore);
      refreshMinutes.value = String(settings.refreshMinutes);
      for (const control of [minimumMatch, refreshMinutes, saveSettings]) control.disabled = false;
      settingsLoaded = true;
      showSettingsSummary(settings);
      setText(settingsStatus, '');
    } catch (error) {
      setText(settingsStatus, error.message);
    }
  }

  function showSettingsSummary({minimumMatchScore, refreshMinutes: minutes}) {
    const score = minimumMatchScore ? `Above ${minimumMatchScore}%` : 'Any score';
    const interval = minutes < 1 ? `${minutes * 60}s` : `${minutes} min`;
    setText(element('settings-summary'), `${score} · ${interval}`);
  }

  settingsForm.addEventListener('submit', async event => {
    event.preventDefault();
    saveSettings.disabled = true;
    setText(settingsStatus, '');
    try {
      const saved = await request('scrape-settings', {settings: {
        minimumMatchScore: minimumMatch.valueAsNumber, refreshMinutes: Number(refreshMinutes.value),
      }});
      showSettingsSummary(saved);
      setText(settingsStatus, 'Settings saved.');
    } catch (error) {
      setText(settingsStatus, error.message);
    } finally {
      saveSettings.disabled = false;
    }
  });

  async function captureAction(command, payload = {}) {
    if (pendingCollection) return false;
    pendingCollection = command === 'stop' ? 'Stopping…' : command === 'start' ? 'Starting…' : 'Updating…';
    collectionError = '';
    ++inboxGeneration;
    render();
    try {
      state.discovery = await request('scrape-cafe', {command, ...payload, applicant: applicant.value, id: state.discovery?.run?.id});
      return true;
    } catch (error) {
      collectionError = error.message;
      return false;
    } finally {
      pendingCollection = '';
      render();
      void refreshState();
    }
  }

  collector.addEventListener('click', async () => {
    if (cafeVisible(state)) return state.discovery.run?.active ? captureAction('stop') : cafe.start();
    const running = state.running;
    pendingCollection = running ? 'Stopping…' : 'Starting…';
    collectionError = '';
    render();
    try {
      await request(running ? 'scrape-stop' : 'scrape-start', {applicant: applicant.value});
      if (running) {
        state = {...state, running: false, message: 'Collection stopped.'};
        void refreshState();
      } else {
        await refreshState();
      }
    } catch (error) {
      collectionError = error.message;
    } finally {
      pendingCollection = '';
      render();
      if (document.activeElement === document.body) collector.focus();
    }
  });

  switchRole.addEventListener('click', async () => {
    switching = true;
    collectionError = '';
    render();
    try {
      await request('scrape-switch-role', {role: 'apply'});
      window.location.replace(panelPage('preview.html'));
    } catch (error) {
      collectionError = error.message;
      switching = false;
      render();
    }
  });

  for (const button of categories) {
    button.addEventListener('click', () => {
      category = button.dataset.category;
      shownCount = jobsPerPage;
      copyText.hidden = true;
      feedback('');
      render();
    });
  }

  results.addEventListener('change', event => {
    const target = event.target;
    if (!target.matches('input[data-job-id]')) return;
    if (target.checked) selected.add(target.dataset.jobId);
    else selected.delete(target.dataset.jobId);
    renderActions();
  });
  selectAll.addEventListener('click', () => {
    const visibleIds = visibleJobs().slice(0, shownCount).filter(job => !sentIds.has(job.id)).map(job => job.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every(id => selected.has(id));
    if (allSelected) {
      for (const id of visibleIds) selected.delete(id);
    } else {
      for (const id of visibleIds) selected.add(id);
    }
    renderActions();
  });

  applicant.addEventListener('change', () => {
    ++inboxGeneration;
    state = {...state, revision: undefined, jobs: [], platform: undefined, complexPlatform: undefined};
    selected.clear();
    sentIds.clear();
    shownCount = jobsPerPage;
    copyText.hidden = true;
    feedback('');
    render();
    void refreshState();
  });
  retryApplicants.addEventListener('click', refreshApplicants);

  function updateFilters() {
    shownCount = jobsPerPage;
    copyText.hidden = true;
    feedback('');
    render();
  }

  source.addEventListener('change', updateFilters);
  scoreFilter.addEventListener('input', updateFilters);
  search.addEventListener('input', updateFilters);
  sortJobs.addEventListener('change', updateFilters);
  resetFilters.addEventListener('click', () => {
    search.value = '';
    scoreFilter.value = '';
    sortJobs.value = 'recent';
    source.value = 'all';
    updateFilters();
    search.focus();
  });
  showMore.addEventListener('click', () => {
    const previous = shownCount;
    shownCount += jobsPerPage;
    render();
    const row = results.children[previous];
    (row?.querySelector('a') ?? row?.querySelector('input:not(:disabled)') ?? results).focus();
  });

  copy.addEventListener('click', async () => {
    const copiedCategory = category;
    const minimum = cutoff();
    const generation = inboxGeneration;
    const query = search.value;
    const sort = sortJobs.value;
    const stillCurrent = () => copiedCategory === category && generation === inboxGeneration
      && minimum === cutoff() && query === search.value && sort === sortJobs.value;
    const rows = categoryClipboardRows(filteredSource(), copiedCategory, minimum, query, sort);
    const text = rows.join('\n');
    copyText.hidden = true;
    try {
      await navigator.clipboard.writeText(text);
      if (stillCurrent()) feedback(`${countLabel(rows.length, 'job')} copied.`);
    } catch {
      if (!stillCurrent()) return;
      copyText.value = text;
      copyText.hidden = false;
      copyText.focus();
      copyText.select();
      feedback(`${countLabel(rows.length, 'job')} selected. Press Ctrl+C to copy.`);
    }
  });

  function confirmDelete(below) {
    const count = state.jobs.filter(job => job.category === category && (below == null || belowScore(job, below))).length;
    if (!count || !applicant.value || clearing || sending) return;
    deleteSelection = {category, below, applicant: applicant.value};
    setText(element('delete-score-title'), below == null ? 'Clear this category?' : 'Delete low-scoring links?');
    setText(element('delete-score-summary'), below == null
      ? `Remove all ${countLabel(count, 'link')} in ${categoryNames[category].toLowerCase()} for ${applicant.value}.`
      : `Remove ${countLabel(count, 'link')} below ${below}% in ${categoryNames[category].toLowerCase()} for ${applicant.value}. Unscored links will be kept.`);
    deleteDialog.returnValue = '';
    deleteDialog.showModal();
  }

  clear.addEventListener('click', () => confirmDelete(null));
  deleteLow.addEventListener('click', () => { if (cutoff() != null) confirmDelete(cutoff()); });
  deleteDialog.addEventListener('close', () => {
    const selection = deleteSelection;
    deleteSelection = undefined;
    if (deleteDialog.returnValue === 'delete' && selection?.applicant === applicant.value && !clearing && !sending) {
      void clearLinks(selection.category, selection.below);
    }
  });

  async function clearLinks(cleared, below = null) {
    const removed = job => job.category === cleared && (below == null || belowScore(job, below));
    clearing = true;
    renderActions();
    try {
      const result = await request('scrape-clear', {category: cleared, applicant: applicant.value,
        ...(below != null && {belowScore: below})});
      ++inboxGeneration;
      for (const job of state.jobs) {
        if (!removed(job)) continue;
        sentIds.delete(job.id);
        selected.delete(job.id);
      }
      state = {...state, revision: undefined, jobs: state.jobs.filter(job => !removed(job))};
      copyText.hidden = true;
      feedback(below == null ? `${countLabel(result.cleared, 'link')} cleared.`
        : `${countLabel(result.cleared, 'link')} below ${below}% deleted.`);
    } catch (error) {
      feedback(error.message, 'error');
    } finally {
      clearing = false;
      render();
    }
  }

  sendSelected.addEventListener('click', async () => {
    const jobs = visibleJobs();
    const jobIds = selectedJobIds(jobs, selected, category);
    if (sendSelected.disabled || jobIds.length === 0) return;
    const versions = new Map(jobs.filter(job => selected.has(job.id))
      .map(job => [job.id, sentVersion(job)]));
    sending = true;
    sendSelected.setAttribute('aria-busy', 'true');
    feedback(`Sending ${countLabel(jobIds.length, 'job')} to the queue for ${applicant.value}…`);
    element('queue-actions').classList.add('sending');
    render();
    try {
      const result = await request('scrape-send', {applicant: applicant.value, jobIds, category});
      const currentJobs = new Map(state.jobs.map(job => [job.id, sentVersion(job)]));
      for (const id of result.processedJobIds ?? (result.skipped ? [] : jobIds)) {
        if (!versions.has(id) || currentJobs.get(id) !== versions.get(id)) continue;
        selected.delete(id);
        sentIds.set(id, versions.get(id));
      }
      feedback(handoffFeedback(result));
    } catch (error) {
      feedback(error.message, 'error');
    } finally {
      sending = false;
      sendSelected.removeAttribute('aria-busy');
      element('queue-actions').classList.remove('sending');
      render();
    }
  });

  window.addEventListener('focus', () => {
    if (!pendingCollection) refreshState();
    if (!settingsLoaded) loadSettings();
    refreshApplicants();
  });
  const tabChanged = tab => {
    if (tab.windowId === windowId && !pendingCollection) void refreshState();
  };
  chrome.tabs.onActivated?.addListener(tabChanged);
  const stateTimer = window.setInterval(() => {
    if (!document.hidden && !pendingCollection) refreshState();
  }, 1800);
  const roleChanged = (changes, area) => {
    if (area === 'session' && windowId != null && changes[`offerPathBrowserRole:${windowId}`]?.newValue === 'apply') {
      location.replace(panelPage('preview.html'));
    }
  };
  chrome.storage.onChanged.addListener(roleChanged);
  window.addEventListener('unload', () => {
    chrome.tabs.onActivated?.removeListener(tabChanged);
    window.clearInterval(stateTimer);
    chrome.storage.onChanged.removeListener(roleChanged);
  }, {once: true});
  loadSettings();
  refreshApplicants().then(refreshState);
}

if (typeof document !== 'undefined') connectScrapePage();
