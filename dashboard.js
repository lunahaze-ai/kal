for (const control of document.querySelectorAll('[data-refresh], [data-applicant]')) {
  control.addEventListener('change', () => {
    if (control.hasAttribute('data-applicant')) control.form.querySelector('[name=id]').value = '';
    control.form.requestSubmit();
  });
}

for (const form of document.querySelectorAll('[data-topic-rule]')) {
  const topic = form.elements.topic;
  const action = form.elements.action;
  function updateTopicActions() {
    const kind = topic.selectedOptions?.[0]?.dataset.answerKind || form.dataset.topicRule;
    const custom = kind === 'custom';
    const allowed = kind === 'office' ? ['random_choice', 'disable']
      : kind === 'binary' ? ['fixed_answer', 'disable']
        : custom ? ['fixed_answer', 'compose', 'skip', 'disable'] : ['compose', 'disable'];
    if (!allowed.includes(action.value)) action.value = allowed[0];
    for (const option of action.options) option.disabled = !allowed.includes(option.value);
    const fixed = action.value === 'fixed_answer';
    form.querySelector('[data-topic-value]').hidden = !fixed || custom;
    form.querySelector('[data-custom-topic]').hidden = !custom;
    form.querySelector('[data-custom-value]').hidden = !fixed || !custom;
    form.elements.topic_label.required = custom;
    form.elements.phrases.required = custom;
    form.elements.custom_answer.required = fixed && custom;
    form.querySelector('[data-topic-instruction]').hidden = action.value !== 'compose';
    form.querySelector('[data-office-name]').hidden = kind !== 'office';
    form.querySelector('[data-office-exclusions]').hidden = action.value !== 'random_choice';
    form.elements.value.required = fixed && !custom;
    form.elements.instruction.required = action.value === 'compose';
  }
  topic.addEventListener('change', updateTopicActions);
  action.addEventListener('change', updateTopicActions);
  updateTopicActions();
}

const questions = document.querySelector('.questions .scroller');
if (questions) {
  questions.addEventListener('click', (event) => {
    const link = event.target.closest('tbody a');
    if (link) link.hash = 'selected-trace';
  });
}

const view = document.querySelector('[data-dashboard-version]');
if (view) {
  let checking = false;
  let changed = false;
  const indicator = document.querySelector('#dashboard-changed');
  document.querySelector('#refresh-dashboard').addEventListener('click', () => location.reload());

  async function checkForAttemptChanges() {
    if (document.hidden || checking || changed) return;
    checking = true;
    try {
      const reply = await fetch('/api/dashboard-version', {cache: 'no-store'});
      if (!reply.ok || await reply.text() === view.dataset.dashboardVersion) return;
      if (document.querySelector('main details[open], main :focus:is(input, select, textarea)')) {
        changed = true;
        indicator.hidden = false;
      } else {
        location.reload();
      }
    } catch {
      // A companion restart may briefly interrupt the local connection.
    } finally {
      checking = false;
    }
  }

  window.setInterval(checkForAttemptChanges, 3000);
  window.addEventListener('focus', checkForAttemptChanges);
  document.addEventListener('visibilitychange', checkForAttemptChanges);
}
