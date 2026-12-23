export function importSummary(total, {skipped = 0, duplicates = 0}) {
  const added = Math.max(0, total - skipped - duplicates);
  return {
    title: added ? `${added} ${added === 1 ? 'job' : 'jobs'} added` : 'No new jobs',
    detail: [`${total} checked`, duplicates && `${duplicates} already listed`, skipped && `${skipped} unsupported`]
      .filter(Boolean).join(' · '),
  };
}

// Only send counts and an opaque batch ID. Fast local checks can finish in one frame.
export function importReporter(batchId, send, now = Date.now) {
  let last = -Infinity;
  return (stage, checked) => {
    if (!batchId || stage === 'checking' && now() - last < 150) return;
    last = now();
    send({type: 'queue-import-progress', batchId, stage, checked}).catch(() => {});
  };
}

export function createImportStatus(element) {
  const panel = element('import-status');
  const counter = element('import-count');
  const bar = element('import-progress');
  const icon = element('import-icon');
  let active, timer;
  function display(state, title, detail) {
    panel.hidden = false;
    panel.dataset.state = state;
    element('import-title').textContent = title;
    element('import-detail').textContent = detail;
    icon.classList.toggle('run-spinner', state === 'busy');
    icon.textContent = state === 'busy' ? '' : state === 'done' ? '✓' : '!';
    counter.hidden = bar.hidden = state !== 'busy';
  }
  function progress({batchId, checked, stage}) {
    if (!active || active.batchId !== batchId || checked < active.checked || active.saving) return;
    active.checked = checked;
    active.saving = stage === 'saving';
    const {total, saving} = active;
    display('busy', saving ? 'Saving to queue' : 'Checking links',
      saving ? 'Checking for duplicates and saving new jobs.' : `Checking link ${Math.min(checked + 1, total)} for ${active.applicant}`);
    counter.textContent = `${checked} / ${total}`;
    bar.max = total;
    if (saving) bar.removeAttribute('value');
    else bar.value = checked;
    bar.setAttribute('aria-label', saving ? 'Saving jobs' : 'Links checked');
    clearTimeout(timer);
    timer = setTimeout(() => {
      element('import-detail').textContent = saving ? 'Waiting for the companion to save your jobs.'
        : `Still checking link ${checked + 1}. Some employer pages take longer to open.`;
    }, 8000);
  }
  return {
    progress,
    start(total, applicant) {
      const batchId = crypto.randomUUID();
      active = {batchId, total, applicant, checked: 0};
      progress({batchId, checked: 0, stage: 'checking'});
      return batchId;
    },
    finish(result, error) {
      clearTimeout(timer);
      if (!active) return;
      const {total} = active;
      active = null;
      if (error) return display('error', 'Import not confirmed', error);
      const {title, detail} = importSummary(total, result);
      display('done', title, detail);
    },
    reset() {
      if (!active) panel.hidden = true;
    },
  };
}
