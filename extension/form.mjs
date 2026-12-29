const redirectedGreenhouseBoards = new Set(['klaviyo', 'towerresearchcapital']);

export function canonicalPostingUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (['jobs.ashbyhq.com', 'jobs.lever.co', 'jobs.eu.lever.co'].includes(url.hostname)) {
      const ashby = url.hostname === 'jobs.ashbyhq.com';
      const match = url.pathname.match(/^\/([\w][\w.-]*)\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(application|apply))?\/?$/i);
      const suffix = ashby ? 'application' : 'apply';
      return match && (!match[3] || match[3] === suffix) ? `${url.origin}/${match[1]}/${match[2].toLowerCase()}/${suffix}` : null;
    }
    const jobIds = url.searchParams.getAll('gh_jid');
    const host = url.hostname.replace(/^www\./, '');
    if (host === 'klaviyo.com') {
      const job = url.pathname.match(/^\/careers\/jobs\/(\d+)\/?$/)?.[1];
      return job && (jobIds.length === 0 || jobIds.length === 1 && jobIds[0] === job)
        ? `https://job-boards.greenhouse.io/klaviyo/jobs/${job}` : null;
    }
    if (host === 'tower-research.com') {
      return /^\/open-positions\/?$/.test(url.pathname) && jobIds.length === 1 && /^\d+$/.test(jobIds[0])
        ? `https://job-boards.greenhouse.io/towerresearchcapital/jobs/${jobIds[0]}` : null;
    }
    if (!['job-boards.greenhouse.io', 'boards.greenhouse.io'].includes(url.hostname)) return null;
    const direct = url.pathname.match(/^\/([\w-]+)\/jobs\/(\d+)\/?$/);
    if (direct) return `https://job-boards.greenhouse.io/${direct[1]}/jobs/${direct[2]}`;
    if (!/^\/embed\/job_app\/?$/.test(url.pathname)) return null;
    const board = url.searchParams.getAll('for');
    const job = url.searchParams.getAll('token');
    if (board.length !== 1 || job.length !== 1 || !/^[\w-]+$/.test(board[0]) || !/^\d+$/.test(job[0])) return null;
    return `https://job-boards.greenhouse.io/${board[0]}/jobs/${job[0]}`;
  } catch {
    return null;
  }
}

export function greenhouseEmbedUrl(canonical, sourceUrl, verifiedEmbed = false) {
  const url = new URL(canonical);
  const match = /^\/([\w-]+)\/jobs\/(\d+)$/.exec(url.pathname);
  if (url.origin !== 'https://job-boards.greenhouse.io' || !match) return null;
  const [, board, job] = match;
  if (!verifiedEmbed && !redirectedGreenhouseBoards.has(board) && greenhouseEmbedPosting(sourceUrl) !== canonical) return null;
  return `${url.origin}/embed/job_app?${new URLSearchParams({for: board, token: job})}`;
}

export function greenhouseEmbedPosting(value) {
  const canonical = canonicalPostingUrl(value);
  return canonical && /^\/embed\/job_app\/?$/.test(new URL(value).pathname) ? canonical : null;
}

// Executed in an isolated Chrome world. Keep dependencies inside the function.
export function readForm(command) {
  if (command?.mode === 'write') {
    return (async () => {
      const outcomes = [];
      for (const answer of command.answers) {
        const outcome = await readForm({mode: 'write-field', url: command.url, formKey: command.formKey,
          jobCountry: command.jobCountry, jobFamily: command.jobFamily, answer});
        if (outcome.changed) return {changed: true, outcomes};
        outcomes.push({id: answer.id, status: outcome.status});
        if (outcome.status === 'written') await new Promise(resolve => setTimeout(resolve, 0));
      }
      return {changed: false, outcomes};
    })();
  }
  const clean = text => (text || '').replace(/\s+/g, ' ').trim();
  const text = element => clean(element?.innerText || element?.textContent);
  const prosePlaceholder = (field, value) => typeof value === 'string'
    && /^(?:n\s*\/?\s*a|not applicable|none|unknown|no answer)[.!]?$/i.test(value.trim())
    && !field.choice_key && !field.choices.length && !/^(?:if (?:yes|so)|if you (?:answered|selected|said|chose)\b)/i.test(field.question)
    && (field.type === 'textarea' || field.type === 'text'
      && /^(?:please )?(?:why\b|describe\b|tell us\b|share (?:a|an|your)\b|give (?:us )?an example\b|how (?:do|did|have|would) you\b|what (?:interests you|else would you|would you|is your approach)\b)/i.test(field.question));
  // Keep invalid pay placeholders out of autofill and final validation, including older saved previews.
  const payQuestion = /\b(?:salar(?:y|ies)|compensation|remuneration|wages?|ote|on.target earnings|hourly rate|pay rate|(?:base|annual|expected|desired|target|current|previous|minimum|hourly) pay|pay (?:expectations?|range)|(?:expected|desired|target|minimum) (?:(?:hourly|daily|monthly|annual|contract|billing) )?rate|expect to earn)\b/i;
  const zeroPay = /^[+-]?\s*(?:(?:USD|CAD|AUD|EUR|GBP|INR|US\$|C\$|\$|€|£|₹)\s*)?[+-]?\s*(?:0+(?:[.,]0+)*|\.0+)(?:e[+-]?\d+)?(?:\s*[km])?(?:\s*(?:USD|CAD|AUD|EUR|GBP|INR|dollars?))?(?:\s*(?:\/|per)\s*(?:hour|hr|month|year|yr|annum))?$/i;
  const zeroCompensation = (field, value) => {
    const question = field.question.trim();
    const qualification = /^(?:amount|rate|range|number)\s*\??$/i.test(question) ? field.context : '';
    return payQuestion.test(`${question} ${qualification}`)
      && !/^(?:how many years(?: of)?|years of|number of years of)\b/i.test(question)
      && (Array.isArray(value) ? value : [value]).some(item => typeof item === 'string' && zeroPay.test(item.trim()));
  };
  const automationBan = /\b(?:no automated applications?|(?:automated|AI[- ]generated) (?:job )?applications? (?:are prohibited|are not (?:accepted|allowed|permitted)|will not be accepted))\b/i;
  const toolBan = /\b(?:do not|must not|may not|cannot) (?:use|submit|apply with)\b[^.!?]{0,100}\b(?:AI|artificial intelligence|ChatGPT|automated tools?|automation tools?|bots?)\b[^.!?]{0,100}\b(?:applications?|screening questions?|(?:your|these) answers?|(?:your|this) form)\b/i;
  const applicationGuidance = text(document.body);
  const url = new URL(location.href);
  // The applicant requested an exception for this requisition's text notice only.
  const noticeOverride = ['https://job-boards.greenhouse.io', 'https://boards.greenhouse.io'].includes(url.origin)
    && url.pathname.replace(/\/$/, '') === '/chainguard/jobs/4733549006';
  const automationRestricted = !noticeOverride && (automationBan.test(applicationGuidance) || toolBan.test(applicationGuidance));
  const employerProhibitsAutomation = automationBan.test(applicationGuidance) || toolBan.test(applicationGuidance);
  const visible = element => element && element.getClientRects().length > 0
    && getComputedStyle(element).visibility === 'visible' && !element.closest('[hidden], [inert], [aria-hidden="true"]');
  const references = (element, attribute, ignoredIds = []) => (element.getAttribute(attribute) || '').split(/\s+/)
    .filter(id => id && !ignoredIds.includes(id)).map(id => text(document.getElementById(id))).filter(Boolean).join(' ');
  const label = control => references(control, 'aria-labelledby') || clean(control.getAttribute('aria-label'))
    || [...(control.labels || [])].map(text).filter(Boolean).join(' ');
  const platform = url.hostname === 'jobs.ashbyhq.com' ? 'ashby'
    : ['jobs.lever.co', 'jobs.eu.lever.co'].includes(url.hostname) ? 'lever' : 'greenhouse';
  const surfaces = platform === 'ashby' ? document.querySelectorAll('.ashby-application-form-container') : document.forms;
  const forms = [...surfaces].filter(form => visible(form) && (platform === 'lever' ? form.id === 'application-form'
    : platform === 'ashby' ? !!form.querySelector('input#_systemfield_email, input#_systemfield_resume')
    : !!form.querySelector('input[type="file"], [name="first_name"], [name="firstName"], #first_name')));
  if (forms.length !== 1) return command ? {status: 'changed', changed: true, outcomes: []} : null;
  const form = forms[0];
  const ashbyPanel = platform === 'ashby' ? form.closest('#form[role="tabpanel"][aria-labelledby="job-application-form"]') : null;
  const formSurfaces = ashbyPanel
    ? [form, ...[...ashbyPanel.querySelectorAll('.ashby-survey-form-container .ashby-application-form-container')]
        .filter(surface => surface !== form && visible(surface))] : [form];
  const onForm = node => formSurfaces.some(surface => surface.contains(node));
  const buttonSelector = 'button, input[type="submit"]';
  const submitCandidates = ashbyPanel ? ashbyPanel.querySelectorAll(buttonSelector)
    : form.elements ?? form.querySelectorAll(buttonSelector);
  const submitButtons = [...submitCandidates].filter(control => {
    if (!control.matches(buttonSelector)) return false;
    if (platform === 'ashby' && control.matches('button.ashby-application-form-submit-button')) return true;
    const name = references(control, 'aria-labelledby') || clean(control.getAttribute('aria-label')) || text(control) || control.value;
    const applicationAction = /^(?:submit (?:my |your )?application|send (?:my |your )?application)$/i.test(name);
    if (platform === 'ashby') return applicationAction;
    return control.form === form && (applicationAction || control.type === 'submit' && /^submit$/i.test(name));
  });
  const submitControls = submitButtons.filter(visible);
  if (!command && platform === 'ashby' && submitControls.length !== 1) return null;
  const submitter = submitControls.length === 1 ? submitControls[0] : submitButtons.length === 1 ? submitButtons[0] : null;
  const routing = platform === 'greenhouse' ? [
    form.getAttribute('action'), form.getAttribute('method'),
    submitter?.getAttribute('formaction'), submitter?.getAttribute('formmethod'),
  ] : [];
  const formKey = JSON.stringify([platform, form.id, form.getAttribute('name'), ...routing]);
  const contactCombos = new Set(['country', 'candidate-location']);
  const voluntaryCombos = new Set(['gender', 'hispanic_ethnicity', 'race', 'veteran_status', 'disability_status']);
  const identityQuestions = /^(?:gender identity|what is your gender identity|race\s*\/\s*ethnicity|race and ethnicity|(?:your |preferred )?pronouns?|what are your pronouns|sexual orientation|what is your sexual orientation|how do you identify your sexual orientation)\??$/i;
  const surveyQuestions = /^(?:how would you describe your (?:gender identity|racial\/ethnic background|sexual orientation)|do you identify as transgender|do you have a disability or chronic condition\b.*|are you a veteran or active member of the united states armed forces)\??$/i;
  const SURVEY_KEYS = ['optional-survey', 'demographic-survey', 'identity-survey'];
  // A combo whose committed values render as removable chips rather than one line, such as a Greenhouse
  // "select all that apply" question. True for any key, not only the three recognised survey widgets above.
  function chipCombo(control) {
    for (let wrapper = control.parentElement; wrapper && wrapper !== form; wrapper = wrapper.parentElement) {
      if (wrapper.querySelectorAll('[role="combobox"]').length !== 1) break;
      if (wrapper.querySelector('.select__value-container--is-multi')) return true;
    }
    return false;
  }
  const ashbySurveyQuestions = /^(?:what is your (?:current age|gender identity|veteran status)|do you (?:identify as transgender|have a disability)|how do you identify your sexual orientation|which ethnicity\(ies\) do you identify with|which of the following communities do you belong to)\?(?: please select all that apply\.?)?$/i;
  const ashbyEeoLabels = {_systemfield_eeoc_gender: 'Gender', _systemfield_eeoc_race: 'Race',
    _systemfield_eeoc_veteran_status: 'Veteran Status', _systemfield_eeoc_disability_status: 'Disability Status'};
  const uploadGroup = control => {
    if (control.type !== 'file') return null;
    if (platform === 'lever') return control.closest('.application-question');
    if (platform === 'ashby') return control.closest('.ashby-application-form-field-entry');
    return control.closest('[role="group"][aria-labelledby]');
  };
  const requiredMarker = /^[*\u2217\u2731]\s*|\s*[*\u2217\u2731]$/g;
  // Keep in sync with MAX_QUESTION_LENGTH in host.py.
  const maxQuestionLength = 4_096;
  const hasAsterisk = value => /^\s*[*\u2217\u2731]|[*\u2217\u2731]\s*$/.test(value);
  const binarySelector = '.ashby-application-form-input-yesno';
  const controls = formSurfaces.flatMap(surface => [...surface.querySelectorAll('input, textarea, select, [role="combobox"], ' + binarySelector)]).filter(control =>
    (visible(control) || visible(uploadGroup(control)))
    && (!control.closest(binarySelector) || (platform === 'ashby' && control.matches(binarySelector)))
    && !control.matches(':disabled, [readonly], [aria-disabled="true"], input[type="hidden"], input[type="submit"], input[type="button"], input[type="reset"], input[type="image"]'));
  const fields = [];
  const targets = new Map();
  const signatures = {};
  const visited = new Set();
  const educationLabel = control => clean(label(control)).replace(requiredMarker, '').toLowerCase();
  const educationChoices = controls.filter(control => control.matches('input[role="combobox"]')).map(educationLabel);
  const educationKey = /^education-(?:school|degree|discipline|start-date-month|end-date-month)$/;
  const employmentMonthKey = /^employment-(?:start|end)-date-month$/;
  const employmentLabel = /^(?:company name|employer(?: name)?|title|job title|position title|(?:start|end) date (?:month|year)|current role)$/i;
  const emptyEmploymentValue = value => !value || /^(?:n\s*\/?\s*a\.?|none|not applicable|unknown|0+)$/i.test(value.trim());
  function employmentSection(control) {
    if (platform !== 'greenhouse') return null;
    const sectionSelector = '#employment-section, #employment, .employment--container, .employment--section, .employment-section';
    const marked = control.closest(sectionSelector + ', .employment--form');
    if (marked) return marked.closest(sectionSelector) || marked;
    for (let section = control.parentElement; section && section !== form; section = section.parentElement) {
      const headings = [...section.querySelectorAll('h2, h3, h4, h5, legend, [role="heading"]')].filter(visible)
        .filter(heading => /^(?:employment(?: history)?|work (?:experience|history)|education)\*?$/i.test(text(heading)));
      if (headings.length) return headings.length === 1 && /^(?:employment|work )/i.test(text(headings[0]))
        && (headings[0].compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING) ? section : null;
    }
    return null;
  }
  const employmentCompanies = controls.filter(control => /^(?:company name|employer(?: name)?)$/i.test(educationLabel(control))
    && employmentSection(control));
  function employmentRow(control, wording) {
    if (!employmentLabel.test(wording)) return null;
    const section = employmentSection(control);
    if (!section) return null;
    const companies = employmentCompanies.filter(candidate => section.contains(candidate));
    for (let block = control.parentElement; block && section.contains(block); block = block.parentElement) {
      const candidates = companies.filter(candidate => block.contains(candidate));
      if (candidates.length > 1) return null;
      if (candidates.length !== 1) continue;
      const company = candidates[0];
      const titles = controls.filter(node => block.contains(node) && /^(?:title|job title|position title)$/i.test(educationLabel(node)));
      if (titles.length === 1) return {index: employmentCompanies.indexOf(company) + 1, company, title: titles[0]};
      if (block === section) return {index: employmentCompanies.indexOf(company) + 1, company};
    }
    return null;
  }
  function inEducationSection(control) {
    // Some Greenhouse boards mark the block by class and give it no heading.
    if (platform === 'greenhouse' && control.closest('.education--container, .education--form')) return true;
    for (let parent = control.parentElement; parent && parent !== form; parent = parent.parentElement) {
      const headings = [...parent.querySelectorAll('h2, h3, h4, h5, legend, [role="heading"]')].filter(visible);
      if (headings.length) return headings.some(heading => /^education\*?$/i.test(text(heading)))
        && !headings.some(heading => /(?:employment|work experience|work history)/i.test(text(heading)));
    }
    return false;
  }
  for (const control of controls) {
    if (visited.has(control)) continue;
    const {tagName} = control;
    if (control.matches('[role="combobox"]:not(input):not(select)') && control.querySelector('input:not([type="hidden"]), select')) continue;
    const combo = control.closest('[role="combobox"]');
    const binary = platform === 'ashby' && control.matches(binarySelector);
    const kind = binary ? 'radio' : tagName === 'TEXTAREA' ? 'textarea' : tagName === 'SELECT' ? 'select' : control.type || 'unsupported';
    const ashbyGroup = platform === 'ashby'
      ? control.closest('fieldset.ashby-application-form-input-radio-group, fieldset.ashby-application-form-input-checkbox-group') : null;
    const ashbyCheckboxGroup = kind === 'checkbox' && ashbyGroup?.matches('.ashby-application-form-input-checkbox-group');
    const wrapped = ashbyGroup || control.closest(platform === 'lever' ? '.application-question' : platform === 'ashby'
      // Newer Ashby layouts mark a question only by its field path, without the entry class.
      ? '.ashby-application-form-field-entry, [data-field-path]'
      : 'fieldset, [role="group"], [role="radiogroup"]');
    const ashbyRadio = platform === 'ashby' && kind === 'radio' && wrapped;
    const grouped = (kind === 'radio' && (control.name || ashbyRadio)) || (kind === 'checkbox' && wrapped && control.name);
    const group = binary ? [...control.querySelectorAll('button.ashby-application-form-input-yesno-option[aria-pressed]')]
      .filter(option => visible(option) && !option.disabled && (!option.form || option.type === 'button'))
      : ashbyCheckboxGroup ? controls.filter(peer => peer.type === 'checkbox' && peer.closest('fieldset') === ashbyGroup)
      : grouped ? controls.filter(peer => peer.type === kind && peer.name === control.name
      && (kind === 'radio' && !ashbyRadio || wrapped.contains(peer))) : [control];
    group.forEach(peer => visited.add(peer));
    const multiple = (kind === 'select' && control.multiple) || (kind === 'checkbox' && (ashbyCheckboxGroup || group.length > 1));
    const fieldset = (kind === 'radio' || multiple) ? control.closest('fieldset, [role="group"], [role="radiogroup"]') || wrapped : null;
    const upload = uploadGroup(control);
    const fileLabel = kind === 'file' ? {resume: 'Resume/CV', 'resume-upload-input': 'Resume/CV', _systemfield_resume: 'Resume/CV',
      cover_letter: 'Cover Letter'}[control.id] : null;
    const prompt = ashbyGroup?.querySelector('.ashby-application-form-question-title')
      || (ashbyRadio && !binary ? [...wrapped.querySelectorAll('label')].find(candidate =>
      !candidate.querySelector('input, select, textarea') && !group.some(option => [...(option.labels ?? [])].includes(candidate)))
      : wrapped?.querySelector(platform === 'lever' ? '.application-label' : 'label[for]'));
    const ownsPrompt = prompt?.htmlFor && [control.id, combo?.id].includes(prompt.htmlFor);
    const promptLabel = platform !== 'greenhouse' || fieldset || ownsPrompt ? text(prompt) : '';
    // A block such as Education History puts several labelled controls under one section heading.
    let part = '';
    if (platform === 'ashby' && wrapped && !ashbyGroup
        && wrapped.querySelectorAll('label.ashby-application-form-question-title').length > 1) {
      for (let node = control.parentElement; node && node !== wrapped && !part; node = node.parentElement) {
        part = text(node.matches('label.ashby-application-form-question-title') ? node
          : node.querySelector(':scope > label.ashby-application-form-question-title'));
      }
      const unit = kind === 'select' && /^(month|year)\b/i.exec(text(control.options[0]));
      if (part && unit) {
        part += ' ' + unit[1].toLowerCase();
        if (control.closest('.ashby-application-form-input-education-entry')) part = 'Education ' + part;
      }
    }
    const groupLabel = fieldset ? text(fieldset.querySelector(':scope > legend')) || label(fieldset) || promptLabel : upload && label(upload);
    const controlLabel = label(control) || (combo && label(combo));
    const question = fileLabel || groupLabel || part
      || (kind === 'radio' && group.length !== 1 ? '' : platform === 'greenhouse' ? controlLabel || promptLabel : promptLabel || controlLabel)
      || (combo && label(combo));
    const rawChoices = kind === 'radio' || (kind === 'checkbox' && multiple) ? group.map(option => binary ? text(option) : label(option))
      : kind === 'select' ? [...control.options].filter(item => item.value && !item.matches(':disabled')).map(text) : [];
    const rawQuestion = clean(question);
    const surveySection = ashbyGroup?.closest('.ashby-application-form-section-container');
    const ashbyEeo = kind === 'radio' && ashbyGroup
      && ashbyEeoLabels[ashbyGroup.parentElement?.dataset.fieldPath] === rawQuestion;
    const ashbySurvey = ashbyEeo || (ashbySurveyQuestions.test(rawQuestion)
      && /^diversity survey$/i.test(text(surveySection?.querySelector('.ashby-application-form-section-header-title'))));
    // Ashby can render a radio with no label. Keep its control in the signature without treating it as an answer.
    const choices = ashbySurvey ? rawChoices.filter(Boolean) : rawChoices;
    const transientDescriptions = (control.getAttribute('aria-errormessage') || '').split(/\s+/);
    if (combo?.id) transientDescriptions.push(`react-select-${combo.id}-placeholder`, `react-select-${combo.id}-live-region`);
    if (platform === 'greenhouse' && control.id === 'phone' && /^phone(?: number)?$/i.test(rawQuestion.replace(requiredMarker, ''))) {
      const describedBy = (control.getAttribute('aria-describedby') || '').split(/\s+/);
      transientDescriptions.push(...describedBy.filter(id => /^phone(?: number)? is required\.?$/i.test(text(document.getElementById(id)))));
    }
    const eeocQuestion = platform === 'greenhouse' && combo?.id === 'disability_status'
      ? control.closest('.eeoc__container .eeoc__question__wrapper') : null;
    const disabilityScope = /\bForm CC[\s-]*305\b/i.test(text(eeocQuestion?.previousElementSibling))
      ? 'Voluntary Self-Identification of Disability (Form CC-305)' : '';
    const context = [...new Set([references(control, 'aria-describedby', transientDescriptions), references(control, 'aria-details'),
      fieldset ? references(fieldset, 'aria-describedby') : '',
      platform === 'ashby' ? text(wrapped?.querySelector('.ashby-application-form-question-description')) : '', disabilityScope]
      .filter(Boolean))].join(' ');
    const questionLabel = rawQuestion.replace(requiredMarker, '');
    const unsupported = !questionLabel || questionLabel.length > maxQuestionLength || (!ashbyEeo && context.length > 1000)
      || !!combo || kind === 'password' || (!!control.multiple && kind !== 'select') || choices.length > 300
      || ((['radio', 'select'].includes(kind) || multiple) && (choices.length === 0 || choices.some(choice => !choice || choice.length > 300)
        || new Set(choices.map(choice => choice.toLowerCase())).size !== choices.length));
    const required = group.some(peer => peer.required || peer.getAttribute('aria-required') === 'true')
      || [fieldset, upload, combo].some(element => element?.getAttribute('aria-required') === 'true')
      || hasAsterisk(rawQuestion) || hasAsterisk(groupLabel || '')
      || hasAsterisk(promptLabel || '')
      || (platform === 'ashby' && !!wrapped?.querySelector('label[class*="_required_"]'))
      || (kind !== 'radio' && [...(control.labels || [])].some(element => hasAsterisk(text(element))));
    const id = `f${fields.length + 1}`;
    const field = {id, question: (questionLabel || 'Unlabeled field').slice(0, maxQuestionLength),
      choices: unsupported ? [] : choices, context: context.slice(0, 1000), required,
      type: ['text', 'textarea', 'email', 'tel', 'url', 'number', 'date', 'select', 'radio', 'checkbox', 'file'].includes(kind)
        ? kind : 'unsupported', unsupported, max_length: control.maxLength > 0 ? control.maxLength : null};
    if (platform === 'greenhouse') {
      const knownId = /^(?:first_name|last_name|preferred_first_name|email|phone|resume|cover_letter|linkedin)$/.test(control.id)
        ? control.id : '';
      if (knownId) field.known_field = knownId;
    }
    if (multiple) field.multiple = true;
    if (ashbySurvey && !required && !unsupported) field.choice_key = ashbyEeo ? 'ashby-eeo-survey' : 'optional-survey';
    if (!field.choice_key && identityQuestions.test(field.question) && context.length <= 1000
        && (combo === control && control.matches('input') || !unsupported && ['select', 'radio'].includes(kind))) {
      field.choice_key = 'identity-survey';
    }
    if (ashbyCheckboxGroup && !unsupported && /^how did you hear about us\??$/i.test(field.question)) {
      field.choice_key = 'ashby-discovery-checkboxes';
    }
    const consentPrompt = /\b(?:consent|agree|authorize|permit|allow|acknowledge|read|reviewed)\b/i.test(rawQuestion)
      || /^(?:may|can) (?:we|the employer) (?:collect|use|process|disclose|share)\b/i.test(rawQuestion);
    if (consentPrompt) {
      const links = new Set([wrapped, ...(control.labels || [])].filter(Boolean)
        .flatMap(element => [...element.querySelectorAll('a[href]')])
        .filter(link => visible(link) && link.protocol === 'https:'
          && /privacy|data processing|biometric/i.test(text(link))).map(link => link.href));
      if (links.size === 1) field.policy_url = links.values().next().value;
    }
    const comboKey = combo?.id || (platform === 'ashby' ? wrapped?.getAttribute('data-field-path') : '');
    const screeningChoice = (consentPrompt || /\b(?:hear|heard|discover\w*|find|found|learn|learned|source|channel|platform|employee|work(?:ed|ing)?|employed|offices?)\b/i
      .test(rawQuestion)) && /^[a-z0-9][\w.-]{0,79}(?:\[\])?$/i.test(comboKey || '');
    if (combo && field.choice_key !== 'identity-survey' && questionLabel && questionLabel.length <= maxQuestionLength && context.length <= 1000 && !control.multiple
        && (/^question_[0-9]+(?:\[\])?$/.test(combo.id) || contactCombos.has(combo.id) || voluntaryCombos.has(combo.id) || screeningChoice)) {
      field.choice_key = comboKey;
    }
    // Every Ashby dropdown has options to read; the place and school searches below take their own keys.
    if (platform === 'ashby' && combo === control && !field.choice_key && !control.multiple && context.length <= 1000
        && control.matches('input.ashby-application-form-input-autocomplete') && questionLabel
        && questionLabel.length <= maxQuestionLength && /^[a-z0-9][\w.-]{0,79}$/i.test(comboKey || '')) {
      field.choice_key = comboKey;
    }
    if (combo && !field.choice_key && !control.multiple && context.length <= 1000
        && /^(?:which|what) (?:of (?:our|the) )?(?:offices?|office locations?|work locations?)\b/i.test(field.question)) {
      field.choice_key = 'office-preference';
    }
    if (platform === 'greenhouse' && /^(?:start|end) date year$/i.test(field.question) && inEducationSection(control)) {
      // Name it as a study date, so it cannot be mistaken for the dates of a job.
      field.question = 'Education ' + field.question.toLowerCase();
    }
    const employment = employmentRow(control, field.question);
    if (employment || employmentLabel.test(field.question) && employmentSection(control)) {
      const part = field.question.toLowerCase().replace(/^employer(?: name)?$/, 'company name')
        .replace(/^(?:job|position) title$/, 'title');
      field.question = `Employment ${employment?.index ?? 'unbound'} ${part}`;
      if (employment && combo && /^(?:start|end) date month$/.test(part)) field.choice_key = 'employment-' + part.replaceAll(' ', '-');
    }
    if (platform === 'greenhouse' && control.matches('input[role="combobox"]') && !control.multiple && context.length <= 1000) {
      const education = field.question.toLowerCase();
      if (/^(?:school|degree|discipline)$/.test(education) && educationChoices.filter(name => name === education).length === 1) {
        field.choice_key = 'education-' + education;
      }
      if (/^(?:start|end) date month$/.test(education) && educationChoices.filter(name => name === education).length === 1
          && inEducationSection(control)) {
        field.choice_key = 'education-' + education.replaceAll(' ', '-');
      }
      if (!field.required && questionLabel.length <= maxQuestionLength && surveyQuestions.test(field.question)) field.choice_key = 'optional-survey';
      // Greenhouse's Demographic Information section: employers word these freely, so place identifies them. Some
      // employers make the questions required, and those need their options read too.
      if ((!field.required || !field.choice_key) && combo === control && /^[0-9]{1,20}$/.test(control.id) && questionLabel.length <= maxQuestionLength
          && control.closest('#demographic-section, .demographic--container')) field.choice_key = 'demographic-survey';
    }
    if (platform === 'lever' && control.id === 'location-input' && control.matches('input.location-input')
        && control.closest('.application-field')?.querySelector('input#selected-location[type="hidden"]')) {
      field.choice_key = 'lever-current-location';
      field.unsupported = true;
    }
    // Any Ashby picker about a place; the companion decides which of them the profile can answer.
    const aboutPlace = wrapped?.dataset.fieldPath === '_systemfield_location'
      || /\b(?:locat(?:ed|ion)|based|liv(?:e|ing)|resid(?:e|ence|ing)|city|town|country|state|province|region|work(?:ing)? from)\b/i
        .test(field.question.replace(/\bplease state\b/i, ''))
        && !/\b(?:hear|heard|source|offices?)\b/i.test(field.question);
    if (platform === 'ashby' && field.type === 'text' && control.matches('input') && combo && context.length <= 1000 && aboutPlace
        && !['identity-survey', 'optional-survey', 'ashby-eeo-survey', 'office-preference'].includes(field.choice_key)) {
      field.choice_key = 'ashby-current-location';
      field.unsupported = true;
    }
    if (part === 'School' && combo && control.matches('input') && context.length <= 1000) {
      field.choice_key = 'ashby-school';
      field.unsupported = true;
    }
    const signature = JSON.stringify([field.question, field.type, field.choices, field.context, field.required,
      field.max_length, control.getAttribute('min'), control.getAttribute('max'), control.getAttribute('step'), control.getAttribute('pattern'),
      multiple, group.map(peer => [peer.id, peer.getAttribute('name')]), field.choice_key, field.policy_url,
      ...(ashbySurvey ? [rawChoices] : []), ...(ashbyEeo ? [context] : [])]);
    fields.push(field);
    signatures[id] = signature;
    // An ambiguous signature must never resolve to a control by position.
    targets.set(signature, targets.has(signature) ? null : {field, control, group, binary, ashbyGroup, employment});
  }
  if (!fields.length) return command ? {status: 'changed', changed: true, outcomes: []} : null;
  const route = new URL(url.origin + url.pathname);
  if (/^\/embed\/job_app\/?$/.test(route.pathname)) {
    for (const key of ['for', 'token']) {
      for (const value of url.searchParams.getAll(key)) route.searchParams.append(key, value);
    }
  }
  const description = [...document.querySelectorAll('.job__description, .job-description, #content, .posting-requirements, '
    + '.ashby-job-posting-description, .ashby-job-posting-brief-description')].find(section => visible(section) && !section.contains(form));
  if (command && (route.href !== command.url || formKey !== command.formKey)) {
    return {changed: true, outcomes: []};
  }
  if (command?.mode === 'check') {
    return {changed: false, outcomes: command.answers.map(answer => ({id: answer.id,
      status: targets.get(answer.signature) ? 'matched' : 'changed'}))};
  }
  if (command?.mode === 'focus-field') {
    const target = targets.get(command.answers[0]?.signature);
    if (!target) return {changed: true};
    const {control, group, binary, ashbyGroup} = target;
    const input = binary ? group[0] : control;
    const anchor = ashbyGroup || control.closest('.select__control') || (group.length > 1 && control.closest('fieldset, [role="radiogroup"]'))
      || (visible(input) ? input : uploadGroup(control));
    if (!anchor || !visible(anchor)) return {changed: true};
    anchor.scrollIntoView({behavior: 'instant', block: 'center', inline: 'nearest'});
    if (visible(input)) input.focus({preventScroll: true});
    anchor.animate([{outline: '2px solid #527dce', outlineOffset: '4px'}, {outline: '2px solid transparent', outlineOffset: '4px'}],
      {duration: 1600, easing: 'ease-out'});
    return {found: true};
  }
  if (!command && platform === 'lever' && submitControls.length !== 1) return null;
  const role = text(document.querySelector(platform === 'lever' ? '.posting-headline h2, h1' : 'h1'));
  let jobMetadata;
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const object = JSON.parse(script.textContent);
      if (object?.['@type'] === 'JobPosting' && clean(object.title) === role) {
        jobMetadata = object;
        break;
      }
    } catch {
      // A malformed structured-data block supplies no posting evidence.
    }
  }
  const metadataDescription = typeof jobMetadata?.description === 'string'
    ? clean(new DOMParser().parseFromString(jobMetadata.description, 'text/html').body.textContent) : '';
  const jobLocations = [jobMetadata?.jobLocation ?? []].flat();
  const applicantLocations = [jobMetadata?.applicantLocationRequirements ?? []].flat();
  const locationCountries = jobMetadata?.jobLocationType === 'TELECOMMUTE'
    ? applicantLocations.map(place => place?.['@type'] === 'Country' ? place.name : null)
    : [...jobLocations.map(place => place?.address?.addressCountry),
      ...applicantLocations.map(place => place?.['@type'] === 'Country' ? place.name : null)];
  const usOnly = locationCountries.length > 0 && locationCountries.every(country =>
    /^(?:US|USA|United States(?: of America)?)$/i.test(clean(typeof country === 'string' ? country : country?.name)));
  const jobFamily = typeof jobMetadata?.occupationalCategory === 'string' ? clean(jobMetadata.occupationalCategory) : '';
  if (command?.jobCountry === 'US' && !usOnly) return {status: 'changed', changed: true, outcomes: []};
  if (command?.jobFamily && command.jobFamily !== jobFamily) return {status: 'changed', changed: true, outcomes: []};
  const descriptionText = text(description) || metadataDescription;
  const inferredEmployer = platform === 'ashby' ? document.title.match(/ @ (.+)$/)?.[1]
    : platform === 'lever' && role && document.title.endsWith(` - ${role}`) ? document.title.slice(0, -(role.length + 3)) : '';
  const maxDescriptionLength = 24_000;
  const verificationControls = 'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="hcaptcha.com"][title*="challenge" i], iframe[title*="security challenge" i], input[autocomplete="one-time-code"], input[name="security_code" i], input[name="verification_code" i]';
  const challenge = (/verification code (?:was |has been )?sent to/i.test(document.body?.innerText || '')
    && [...document.querySelectorAll('input[maxlength="1"]')].filter(visible).length >= 4)
    || [...document.querySelectorAll(verificationControls)].some(visible)
    || [...document.querySelectorAll('h1, h2, [role="dialog"], [role="alert"]')].some(node => visible(node)
      && /^(?:verify your (?:identity|email)|human verification|enter (?:the|your) (?:one[- ]time|security|verification) code)\b/i.test(text(node)));
  const multiPage = !submitControls.length && [...form.querySelectorAll('button, input[type="button"]')].some(node =>
    visible(node) && /^(?:next|continue|next step|continue application)$/i.test(text(node) || node.value));
  const assessment = /\b(?:must|required to)\s+(?:complete|take|record)\b[^.!?]{0,100}\b(?:assessment|coding challenge|video interview)\b[^.!?]{0,80}\bbefore (?:submitting|you submit)\b/i.test(text(form));
  const observation = {fields, signatures, formKey, ...(automationRestricted ? {automationRestricted} : {}),
    ...(employerProhibitsAutomation ? {employerProhibitsAutomation} : {}), ...(challenge ? {challenge} : {}),
    ...(multiPage ? {multiPage} : {}), ...(assessment ? {assessment} : {}), posting: {url: route.href,
    employer: (text(document.querySelector('.company-name, [data-testid="company-name"], .company_name'))
      || (typeof jobMetadata?.hiringOrganization?.name === 'string' && clean(jobMetadata.hiringOrganization.name))
      || inferredEmployer || (platform === 'greenhouse' ? '' : url.pathname.split('/')[1])).slice(0, 160),
    role: role.slice(0, 240),
    ...(usOnly && {job_country: 'US'}),
    ...(jobFamily && jobFamily.length <= 120 && {job_family: jobFamily}),
    description: descriptionText.slice(0, maxDescriptionLength),
    description_complete: Boolean(descriptionText) && descriptionText.length <= maxDescriptionLength}};
  if (!command) return observation;
  const dispatchCheck = ['validate-submit', 'submit'].includes(command.mode);
  if (challenge && dispatchCheck) return {ready: false, clicked: false, reason: 'Complete the site’s verification in the job tab.'};
  if ((automationRestricted || command.automaticSubmit && (employerProhibitsAutomation || multiPage || assessment))
      && (dispatchCheck || ['write', 'write-field', 'resume-attach'].includes(command.mode))) {
    const reason = multiPage ? 'This application has another step before Submit.'
      : assessment ? 'Complete the assessment in the job tab.' : 'The employer restricts automated application assistance.';
    return {changed: true, status: 'restricted', clicked: false, reason};
  }

  const resumeId = platform === 'ashby' ? '_systemfield_resume' : platform === 'lever' ? 'resume-upload-input' : 'resume';
  function resumeState(control, group, filename) {
    const pending = [...group.querySelectorAll('[aria-busy="true"], [role="progressbar"], progress, .resume-upload-working')].some(visible)
      || group.getAttribute('aria-busy') === 'true';
    const error = control?.getAttribute('aria-invalid') === 'true' || group.getAttribute('aria-invalid') === 'true'
      || [...group.querySelectorAll('#resume-error, [role="alert"], [aria-invalid="true"]')].some(item => visible(item) && text(item))
      || /\b(?:upload failed|failed to upload|file is too large|invalid file|unsupported file|resume\/cv is required)\b/i.test(text(group));
    const selected = control?.files?.[0]?.name || '';
    if (platform === 'lever') {
      const name = text(group.querySelector('.visible-resume-upload .filename'));
      const parsed = visible(group.querySelector('.resume-upload-success')) || visible(group.querySelector('.resume-upload-failure'));
      const rejected = error || visible(group.querySelector('.resume-upload-oversize'));
      return {pending, error: rejected, selected, occupied: !!selected || !!name,
        accepted: !pending && !rejected && parsed && !!selected && name === selected && (!filename || name === filename)};
    }
    if (platform === 'ashby') {
      const items = [...group.querySelectorAll('.ashby-application-form-input-file-item')].filter(visible);
      const name = items.length === 1 ? text(items[0].querySelector('.ashby-application-form-input-file-item-name')) : '';
      const removable = items.length === 1 && visible(items[0].querySelector('.ashby-application-form-input-file-item-delete'));
      return {pending, error, selected, occupied: !!selected || items.length > 0,
        accepted: !pending && !error && removable && !!name && (!filename || name === filename) && (!selected || selected === name)};
    }
    const attachments = [...group.querySelectorAll('.file-upload__filename')].filter(visible);
    const acceptedRow = attachments.length === 1 && [...attachments[0].querySelectorAll('button')].some(item =>
      visible(item) && clean(label(item) || text(item)).toLowerCase() === 'remove file');
    const nameMatches = acceptedRow && (!filename || [...attachments[0].querySelectorAll('*')]
      .some(item => visible(item) && (text(item) === filename || item.getAttribute('title') === filename)));
    return {pending, error, selected, occupied: !!selected || attachments.length > 0,
      accepted: !pending && !error && nameMatches && (!selected || !filename || selected === filename)};
  }

  if (command.mode === 'resume-check' || command.mode === 'resume-attach') {
    const answer = command.answers[0];
    const target = targets.get(answer?.signature);
    const controls = form.querySelectorAll('#' + resumeId);
    const control = controls.length === 1 ? controls[0] : null;
    const groups = platform === 'ashby' ? form.querySelectorAll('.ashby-application-form-field-entry[data-field-path="_systemfield_resume"]')
      : platform === 'greenhouse' ? form.querySelectorAll('.file-upload[role="group"][aria-labelledby="upload-label-resume"]') : null;
    const group = groups ? (groups.length === 1 ? groups[0] : null) : control && uploadGroup(control);
    // The Greenhouse embed page has no title or company heading, so its role and employer read as empty.
    // The route and form key checks above already bind that page to the reviewed posting.
    const embedded = platform === 'greenhouse' && /^\/embed\/job_app\/?$/.test(route.pathname);
    if (!answer || !observation.posting.role && !embedded || observation.posting.role !== answer.role
        || observation.posting.employer !== answer.employer) {
      return {changed: true, status: 'changed', reason: 'The posting could not be verified for résumé upload.'};
    }
    if (!group) return {changed: true, status: 'changed', reason: 'The reviewed résumé upload control was not found.'};
    if (!visible(group) || controls.length > 1 || (control && (target?.control !== control || target.field.type !== 'file'
        || uploadGroup(control) !== group || group.querySelectorAll('input[type="file"]').length !== 1))) {
      return {status: 'unsupported'};
    }
    const emailInputs = [...form.querySelectorAll('input[type="email"], input#email, input[name="email"], input#_systemfield_email')]
      .filter(visible);
    if (emailInputs.length !== 1 || !answer.email
        || clean(emailInputs[0].value).toLowerCase() !== answer.email.toLowerCase()) return {status: 'applicant-mismatch'};
    const state = resumeState(control, group, answer.filename);
    const proofKey = '__offerPathApprovedResume';
    if (state.accepted) {
      const proof = globalThis[proofKey];
      if (answer.approvedResumeSha256 && (proof?.group !== group || proof?.digest !== answer.approvedResumeSha256)) {
        return {status: 'existing-attachment', reason: 'The existing attachment could not be tied to the approved résumé.'};
      }
      return {status: 'retained'};
    }
    if (state.pending) return {status: 'upload-pending'};
    if (state.occupied) return {status: state.error ? 'upload-rejected' : state.selected === answer.filename
      ? 'upload-unverified' : 'existing-attachment'};
    if (!control) return {status: state.error ? 'upload-rejected' : 'upload-unverified'};
    if (command.mode === 'resume-check') return {status: answer.started && state.error ? 'upload-rejected' : 'empty-attachment'};
    if (!Array.isArray(answer.chunks) || !answer.chunks.length || !/\.pdf$/i.test(answer.filename)
        || (control.accept && !control.accept.toLowerCase().split(',').map(item => item.trim())
          .some(item => ['.pdf', 'application/pdf', 'application/*', '*/*'].includes(item)))) return {status: 'unsupported'};
    const pdf = new File(answer.chunks.map(chunk => Uint8Array.from(atob(chunk), byte => byte.charCodeAt(0))),
      answer.filename, {type: 'application/pdf'});
    if (pdf.size !== answer.size || !pdf.size) return {status: 'upload-unverified'};
    const transfer = new DataTransfer();
    transfer.items.add(pdf);
    control.files = transfer.files;
    if (answer.approvedResumeSha256) {
      globalThis[proofKey]?.events?.abort();
      const events = new AbortController();
      const proof = {group, digest: answer.approvedResumeSha256, events};
      globalThis[proofKey] = proof;
      for (const type of ['click', 'change']) {
        group.addEventListener(type, event => {
          if (!event.isTrusted || globalThis[proofKey] !== proof) return;
          delete globalThis[proofKey];
          events.abort();
        }, {signal: events.signal});
      }
    }
    control.dispatchEvent(new Event('input', {bubbles: true}));
    control.dispatchEvent(new Event('change', {bubbles: true}));
    return {status: 'upload-started'};
  }

  const writeable = new Set(['text', 'textarea', 'email', 'tel', 'url', 'number', 'date', 'select', 'radio']);
  function comboSelection(control) {
    if (control.matches('input.ashby-application-form-input-autocomplete')) {
      // The committed value is restored on blur and the popup binding dropped; typed text keeps it open.
      return control.getAttribute('aria-expanded') !== 'true' && !control.hasAttribute('aria-controls')
        && control.value === control.getAttribute('value') ? control.value.trim() : '';
    }
    for (let wrapper = control.parentElement; wrapper && wrapper !== form; wrapper = wrapper.parentElement) {
      if (!wrapper.matches('[role="combobox"]') && wrapper.querySelectorAll('[role="combobox"]').length !== 1) break;
      const selected = wrapper.querySelector('.select__single-value');
      if (selected && visible(selected)) {
        if (control.id === 'country') {
          const flag = selected.querySelector('.iti__flag');
          const country = flag && [...flag.classList].find(name => /^iti__[a-z]{2}$/.test(name));
          if (country) return country.slice('iti__'.length).toUpperCase();
        }
        return text(selected);
      }
    }
    return '';
  }

  function surveySelections(control) {
    for (let wrapper = control.parentElement; wrapper && wrapper !== form; wrapper = wrapper.parentElement) {
      if (wrapper.querySelectorAll('[role="combobox"]').length !== 1) break;
      const selected = [...wrapper.querySelectorAll('.select__multi-value__label')].filter(visible).map(text).filter(Boolean);
      if (selected.length) return selected;
    }
    return [];
  }

  // "The University of Texas at Dallas" and "University of Texas - Dallas" name the same campus.
  const schoolName = label => clean(label).toLowerCase().replace(/^the\s+/, '').replace(/\s+at\s+|\s*[,–—-]\s*/g, ' ')
    .replace(/\s*&\s*/g, '&').replace(/\s+/g, ' ')
    .replace(/\bnorth carolina a&t state university\b/g, 'north carolina agricultural and technical state university');
  const degreeName = label => clean(label).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
    .replace(/^(bachelor|master)s?(?:degree)?$/, '$1sdegree');

  function educationMatchRank(answer, value) {
    const lookup = answer.lookup;
    if (clean(value).toLowerCase() === clean(answer.value).toLowerCase()) return 3;
    if (lookup?.school) return schoolName(value) === schoolName(answer.value) ? 2 : 0;
    if (lookup?.month) {
      const offered = clean(value).toLowerCase().replace(/\.$/, '');
      return lookup.match.some(label => clean(label).toLowerCase().replace(/\.$/, '') === offered) ? 2 : 0;
    }
    if (lookup?.degree) {
      const offered = degreeName(value);
      const index = lookup.match.findIndex(label => degreeName(label) === offered);
      return index < 0 ? 0 : lookup.match.length > 1 && index === lookup.match.length - 1 ? 1 : 2;
    }
    return 0;
  }

  function comboMatches(answer, value) {
    if (!answer.lookup) return value === answer.value;
    if (answer.lookup.school || answer.lookup.degree || answer.lookup.month) return educationMatchRank(answer, value) > 0;
    if (answer.lookup.exact) return clean(value).toLowerCase() === clean(answer.value).toLowerCase();
    const normalize = label => answer.lookup.query
      ? clean(label).replace(/\s*,\s*/g, ', ').replace(/, (?:United States|USA)$/i, '').toLowerCase()
      : clean(label).replace(/\u2019/g, "'").replace(/[-\u2010\u2011]/g, ' ').replace(/\.$/, '').toLowerCase();
    return answer.lookup.match.some(label => normalize(label) === normalize(value));
  }

  const normalizeLocation = value => clean(value).replace(/,\s*(?:United States(?: of America)?|USA|US)$/i, '')
    .toLowerCase().replace(/[\s.]+/g, '');

  function leverLocationSelection(control) {
    const hidden = control.closest('.application-field')?.querySelector('input#selected-location[type="hidden"]');
    try {
      const place = JSON.parse(hidden?.value);
      return typeof place?.name === 'string' && normalizeLocation(place.name) === normalizeLocation(control.value) ? place.name : '';
    } catch {
      return '';
    }
  }

  // Ashby's search pickers: the location and the school behave alike.
  function ashbyPicker(key) {
    return key === 'ashby-current-location' || key === 'ashby-school';
  }

  function ashbyLocationSelection(control) {
    const wrapper = control.closest('.ashby-application-form-field-entry, [data-field-path]');
    if (!wrapper || control.getAttribute('aria-expanded') === 'true'
        || control.getAttribute('aria-invalid') === 'true' || control.validity?.valid === false) return '';
    const label = comboSelection(control);
    if (label) return label;
    // Ashby restores the committed value on blur and drops the popup binding after selection.
    if (control.matches('.ashby-application-form-input-autocomplete[aria-expanded="false"]')
        && !control.hasAttribute('aria-controls') && control.value === control.getAttribute('value')) {
      return control.value.trim();
    }
    const hasClearControl = [...wrapper.querySelectorAll('button:not([type="submit"])')].some(button => visible(button)
      && (/^(?:×|✕)$/.test(text(button)) || /^(?:clear|remove)\b/i.test(button.getAttribute('aria-label') || '')));
    return hasClearControl ? control.value.trim() : '';
  }

  function manuallyReadable(target) {
    const {field, control} = target;
    return field.question !== 'Unlabeled field'
      && !control.matches('input[type="password"], input[type="file"], [autocomplete="one-time-code"], [autocomplete*="password"]')
      && !/\b(?:password|passcode|security answer|recovery code|one[- ]time code|api key|social security(?: number)?|ssn)\b/i
        .test(`${field.question} ${field.context}`)
      && (writeable.has(field.type) || field.type === 'checkbox');
  }

  function manualValue(target) {
    const {field, control, group, binary} = target;
    if (!manuallyReadable(target)) return undefined;
    if (field.choice_key === 'lever-current-location') {
      return leverLocationSelection(control) || (control.value.trim() ? undefined : '');
    }
    if (ashbyPicker(field.choice_key)) {
      return ashbyLocationSelection(control) || (control.value.trim() ? undefined : '');
    }
    if (control.matches('input') && control.closest('[role="combobox"]')) {
      // Input text is a search query. A rendered selected value is the commitment.
      if (control.value.trim()) return control.matches('input.ashby-application-form-input-autocomplete')
        && comboSelection(control) || undefined;
      if (SURVEY_KEYS.includes(field.choice_key) || chipCombo(control)) {
        const selected = surveySelections(control);
        if (selected.length) return selected;
      }
      return comboSelection(control);
    }
    if (field.type === 'select') {
      const values = [...control.selectedOptions].filter(option => option.value && !option.disabled).map(text);
      return field.multiple ? values : values[0] || '';
    }
    if (field.type === 'radio' || field.type === 'checkbox') {
      const values = group.filter(option => binary ? option.getAttribute('aria-pressed') === 'true' : option.checked)
        .map(option => binary ? text(option) : label(option) || (target.ashbyGroup ? '' : option.value));
      if (values.some(value => !value)) return undefined;
      if (field.type === 'checkbox' && !field.multiple) return control.checked ? 'checked' : '';
      return field.multiple ? values : values[0] || '';
    }
    return ['text', 'textarea', 'email', 'tel', 'url', 'number', 'date'].includes(field.type)
      ? control.value.trim() : undefined;
  }

  if (command.mode === 'manual-values') {
    const validation = readForm({mode: 'required', url: command.url, formKey: command.formKey,
      applicantContact: command.applicantContact});
    const completed = new Set(validation.completed);
    const edits = command.answers.flatMap(({id, signature}) => {
      const target = targets.get(signature);
      if (!target) return [];
      const value = manualValue(target);
      if (value === undefined || (Array.isArray(value)
        ? value.length > 100 || value.some(option => option.length > 300) : value.length > 2000)) return [];
      return [{id, signature, value, verified: completed.has(target.field.id)}];
    });
    return {edits, validation, matches: command.answers.length === fields.length
      && command.answers.every(({id, signature}) => signatures[id] === signature)};
  }

  if (command.mode === 'page-edit-actions') {
    const key = '__offerPathPageEditActions';
    const previous = globalThis[key] ?? new Map();
    const next = new Map();
    globalThis[key] = next;
    const feedbackKey = '__offerPathPageEditFeedback';
    const priorFeedback = globalThis[feedbackKey] ?? new Map();
    const feedback = new Map();
    globalThis[feedbackKey] = feedback;
    const anchors = new Set();
    for (const {id, signature, value, remember, saved} of command.answers) {
      const target = targets.get(signature);
      if (!target) continue;
      const liveKey = JSON.stringify(manualValue(target));
      const canApply = Boolean(value?.length && liveKey === JSON.stringify(value));
      const canRemember = remember && manuallyReadable(target);
      if (!canApply && !canRemember) continue;
      const {field, control, group, ashbyGroup} = target;
      // Place the actions outside the widget so their text and events do not become part of its label or choices.
      const anchor = ashbyGroup || (field.choice_key === 'ashby-current-location'
        && control.closest('.ashby-application-form-field-entry'))
        || (field.choice_key === 'ashby-school' && control.parentElement) || control.closest('.select__control')?.parentElement
        || (group.length > 1 && control.closest('fieldset, [role="radiogroup"]'))
        || group.at(-1)?.closest('label') || group.at(-1);
      if (!anchor || formSurfaces.includes(anchor) || !onForm(anchor) || anchors.has(anchor)) continue;
      anchors.add(anchor);
      // Keyed without the revision so a save result stays visible after a rescan renumbers fields.
      const fieldIdentity = JSON.stringify([command.jobId, signature]);
      const state = priorFeedback.get(fieldIdentity) ?? {};
      state.readValue = () => JSON.stringify(manualValue(target));
      feedback.set(fieldIdentity, state);
      if (!state.saving && state.value !== liveKey) {
        state.message = '';
        state.saved = false;
      }
      if (!state.saving && saved && JSON.stringify(saved.value) === liveKey) {
        state.value = liveKey;
        state.saved = true;
        state.message = saved.message;
      }
      const paintStatus = () => {
        const remembered = state.saved && state.value === state.readValue();
        state.node.textContent = state.saved && !remembered ? '' : state.message ?? '';
        state.node.toggleAttribute('data-saved', Boolean(remembered));
        if (state.button) {
          state.button.textContent = state.saving && state.remembering ? 'Saving…' : remembered ? 'Remembered' : 'Remember';
          state.button.toggleAttribute('data-saved', Boolean(remembered));
        }
      };
      const identity = JSON.stringify([command.revision, fieldIdentity, canApply, canRemember]);
      const old = previous.get(identity);
      if (old?.previousElementSibling === anchor) {
        while (old.nextElementSibling?.hasAttribute('data-offerpath-field-actions')) old.nextElementSibling.remove();
        next.set(identity, old);
        paintStatus();
        continue;
      }
      while (anchor.nextElementSibling?.hasAttribute('data-offerpath-field-actions')) anchor.nextElementSibling.remove();
      const host = document.createElement('div');
      host.dataset.offerpathFieldActions = '';
      const root = host.attachShadow({mode: 'open'});
      const style = new CSSStyleSheet();
      style.replaceSync(`
        :host { display: block; margin: 4px 0 8px; color-scheme: light dark; }
        div { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font: 12px system-ui, sans-serif; color: CanvasText; }
        button { border: 1px solid light-dark(#d6dee6, #515861); border-radius: 6px;
          background: light-dark(#f5f7f9, #252a30); color: light-dark(#435363, #d5dde5);
          padding: 4px 9px; min-height: 24px; cursor: pointer; font: inherit; font-weight: 500; white-space: nowrap; }
        button:enabled:hover { background: light-dark(#eaf0f4, #343b43); }
        button:focus-visible { outline: 2px solid light-dark(#46719a, #97bce2); outline-offset: 2px; }
        button:disabled { opacity: .72; cursor: default; }
        button[data-saved] { border-color: light-dark(#a6c7b1, #4d735e); background: light-dark(#eef6f0, #26372e); }
        [data-saved] { color: light-dark(#236042, #a0d5b8); font-weight: 600; }
        /* The page keeps its own background, so the message carries one too and stays readable in any theme. */
        span[role="status"]:not(:empty) { padding: 3px 8px; border-radius: 6px; line-height: 1.35;
          background: light-dark(#f5f7f9, #252a30); color: light-dark(#2f3b47, #e3e9ef);
          border: 1px solid light-dark(#d6dee6, #515861); }
      `);
      root.adoptedStyleSheets = [style];
      const actions = document.createElement('div');
      actions.setAttribute('role', 'group');
      actions.setAttribute('aria-label', `OfferPath actions for ${field.question}`);
      const status = document.createElement('span');
      status.setAttribute('role', 'status');
      state.node = status;
      const buttons = [];
      async function save(event, reuse) {
        if (!event.isTrusted || state.saving) return;
        event.preventDefault();
        event.stopPropagation();
        if (!chrome.runtime?.id) {
          // These buttons were drawn before OfferPath Bid updated, so they can no longer reach it.
          state.message = 'OfferPath Bid was updated. Select Retry in the panel to refresh these buttons.';
          paintStatus();
          return;
        }
        const live = readForm({mode: 'manual-values', url: command.url, formKey: command.formKey,
          answers: [{id, signature}]}).edits?.[0];
        if (!live?.verified || !live.value?.length) {
          state.value = JSON.stringify(live?.value);
          state.message = field.choice_key === 'ashby-current-location'
            ? 'Choose a location from the suggestions first.' : field.choice_key === 'ashby-school'
              ? 'Choose a school from the suggestions first.' : 'Enter or select an answer first.';
          state.saved = false;
          paintStatus();
          return;
        }
        const currentValue = JSON.stringify(live.value);
        if (reuse && state.saved && state.value === currentValue) return;
        if (reuse || state.value !== currentValue) state.saved = false;
        state.value = currentValue;
        state.saving = true;
        state.remembering = reuse;
        actions.setAttribute('aria-busy', 'true');
        buttons.forEach(button => { button.disabled = true; });
        state.message = 'Saving…';
        paintStatus();
        try {
          const reply = await chrome.runtime.sendMessage({action: 'page-answer-action', id: command.jobId,
            revision: command.revision, fieldId: id, signature, value: live.value, remember: reuse,
            ...(reuse && {rememberCurrent: true})});
          state.message = reply?.ok ? reply.result.message : reply?.error || 'Could not save the answer.';
          if (reuse) state.saved = Boolean(reply?.ok && reply.result.remembered);
        } catch {
          state.message = 'Could not save the answer. Try again.';
        } finally {
          state.saving = false;
          paintStatus();
          actions.removeAttribute('aria-busy');
          buttons.forEach(button => { button.disabled = false; });
        }
      }
      state.button = undefined;
      const available = [];
      if (canApply) available.push(false);
      if (canRemember) available.push(true);
      for (const reuse of available) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = reuse ? 'Remember' : 'Apply to this job';
        if (reuse) state.button = button;
        button.addEventListener('click', event => save(event, reuse));
        buttons.push(button);
        actions.append(button);
      }
      actions.append(status);
      paintStatus();
      root.append(actions);
      anchor.after(host);
      next.set(identity, host);
    }
    for (const [identity, host] of previous) {
      if (next.get(identity) !== host) host.remove();
    }
    return {shown: next.size};
  }

  if (command.mode === 'watch-page-edits') {
    const key = '__offerPathPageEditWatcher';
    globalThis[key]?.abort();
    const watcher = new AbortController();
    globalThis[key] = watcher;
    const watched = command.answers.filter(item => targets.get(item.signature) && manuallyReadable(targets.get(item.signature)));
    const index = new Map();
    for (const item of watched) {
      const target = targets.get(item.signature);
      for (const node of [target.control, ...target.group]) index.set(node, item);
    }
    const previous = new Map(watched.map(item => [item.id, JSON.stringify(manualValue(targets.get(item.signature)))]));
    const scheduled = new Map();
    let timer;
    let lastPicker;
    let rescan = false;
    let previousProgress;
    let sending = false;
    let failures = 0;
    async function flush() {
      if (sending || watcher.signal.aborted) return;
      const items = [...scheduled.values()];
      scheduled.clear();
      const checkNewFields = rescan;
      rescan = false;
      if ((!items.length && !checkNewFields) || watcher.signal.aborted) return;
      const checked = readForm({mode: 'manual-values', url: command.url, formKey: command.formKey,
        answers: items, applicantContact: command.applicantContact});
      const edits = (checked.edits ?? []).filter(edit => previous.get(edit.id) !== JSON.stringify(edit.value));
      const validated = readForm({mode: 'manual-values', url: command.url, formKey: command.formKey,
        answers: command.answers, applicantContact: command.applicantContact});
      const refresh = validated.matches === false;
      const progress = JSON.stringify([validated.validation?.fieldStates, validated.validation?.submitReady, validated.validation?.manual]);
      if (!edits.length && !refresh && progress === previousProgress) return;
      sending = true;
      try {
        const reply = await chrome.runtime.sendMessage({action: 'page-edits-observed', id: command.jobId, revision: command.revision,
          edits, validation: validated.validation, matches: validated.matches, refresh});
        if (!reply?.ok) throw new Error(reply?.error || 'The job no longer accepts page edits.');
        previousProgress = progress;
        for (const edit of edits) previous.set(edit.id, JSON.stringify(edit.value));
        failures = 0;
      } catch (error) {
        for (const item of items) scheduled.set(item.id, item);
        rescan ||= checkNewFields;
        if (++failures === 3) console.warn('OfferPath Bid could not save page edits:', error.message);
      } finally {
        sending = false;
        if (!watcher.signal.aborted && failures < 3 && (scheduled.size || rescan)) schedule();
      }
    }
    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        flush().catch(error => console.warn('OfferPath Bid could not read the edited page:', error.message));
      }, failures ? 500 * failures : 280);
    }
    function queueEdit(item, unknown = false) {
      if (!item && !unknown) return;
      if (item) scheduled.set(item.id, item);
      else rescan = true;
      if (failures >= 3) failures = 0;
      schedule();
    }
    function observe(event) {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      if (event.target.matches('input[autocomplete="one-time-code"],input[name="verification_code" i],input[name="security_code" i],input[id*="verification-code" i],input[id*="security-code" i],input[maxlength="1"]')) return;
      const inside = onForm(event.target);
      const item = index.get(event.target) || index.get(event.target.closest('button, input, textarea, select'));
      if (event.type === 'focusin') {
        if (inside && event.target.matches('[role="combobox"]')) lastPicker = item ?? 'new';
        else if (!event.target.closest('[role="option"], .select__option, .dropdown-location')) lastPicker = undefined;
        return;
      }
      const unknown = inside && event.target.matches('input, textarea, select, button[aria-pressed]');
      if (event.type === 'click' && event.target.closest('[role="option"], .select__option, .dropdown-location')) {
        queueEdit(lastPicker === 'new' ? undefined : lastPicker, lastPicker === 'new');
      } else if (event.type === 'keydown') {
        if (['Enter', 'Tab', 'Escape'].includes(event.key)) queueEdit(item, unknown);
      } else if (event.type !== 'click' || event.target.closest('button[aria-pressed]')) {
        queueEdit(item, unknown);
      }
    }
    document.addEventListener('submit', event => {
      if (event.isTrusted && event.target === form) flush().catch(error =>
        console.warn('OfferPath Bid could not read edits before submission:', error.message));
    }, {capture: true, signal: watcher.signal});
    for (const type of ['focusin', 'focusout', 'change', 'click', 'keydown']) {
      document.addEventListener(type, observe, {capture: true, signal: watcher.signal});
    }
    watcher.signal.addEventListener('abort', () => clearTimeout(timer), {once: true});
    window.addEventListener('pagehide', () => watcher.abort(), {once: true, signal: watcher.signal});
    return {watching: true};
  }

  async function selectLeverLocation(control, answer) {
    const query = answer.lookup.query;
    const allowed = new Set(answer.lookup.match.map(normalizeLocation));
    const holder = control.closest('.application-field');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const focused = document.activeElement;
    try {
      control.focus({preventScroll: true});
      if (document.activeElement !== control || control.value) return {status: 'existing'};
      setter.call(control, query);
      control.dispatchEvent(new Event('input', {bubbles: true}));
      control.dispatchEvent(new KeyboardEvent('keydown', {key: query.at(-1), bubbles: true}));
      for (let attempt = 0; attempt < 25; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
        const same = readForm({mode: 'check', url: command.url, formKey: command.formKey, answers: [answer]});
        if (!control.isConnected || same.outcomes[0]?.status !== 'matched') return {status: 'changed'};
        if (document.activeElement !== control || control.value !== query) return {status: 'existing'};
        const options = [...holder.querySelectorAll('.dropdown-results div.dropdown-location')]
          .filter(option => visible(option) && allowed.has(normalizeLocation(text(option))));
        if (options.length !== 1) continue;
        options[0].dispatchEvent(new MouseEvent('mousedown', {bubbles: true, cancelable: true}));
        return {status: allowed.has(normalizeLocation(leverLocationSelection(control))) ? 'written' : 'unverified'};
      }
      return {status: 'unverified'};
    } finally {
      if (control.isConnected && document.activeElement === control) {
        if (!leverLocationSelection(control) && control.value === query) setter.call(control, '');
        if (focused?.isConnected && focused !== control) focused.focus({preventScroll: true});
        else control.blur();
      }
    }
  }

  function pressCombo(control, key) {
    for (const type of ['keydown', 'keyup']) {
      control.dispatchEvent(new KeyboardEvent(type, {key, code: key, bubbles: true, cancelable: true}));
    }
  }

  function visibleComboOptions(control, survey = false) {
    const combo = control.closest('[role="combobox"]');
    const list = document.getElementById(control.getAttribute('aria-controls') || combo?.getAttribute('aria-controls') || '');
    if ((control.getAttribute('aria-expanded') || combo?.getAttribute('aria-expanded')) !== 'true'
        || list?.getAttribute('role') !== 'listbox' || !visible(list)) return [];
    // Only self-identification menus take a pick from a "select all that apply" list.
    if (list.getAttribute('aria-multiselectable') === 'true' && !survey) return [];
    return [...list.querySelectorAll('[role="option"]')].filter(option => visible(option)
      && option.getAttribute('aria-disabled') !== 'true');
  }

  if (command.mode === 'inspect-answer') {
    const target = targets.get(command.answers[0]?.signature);
    if (!target) return {changed: true};
    const {field, control, group, binary} = target;
    if (field.multiple) return {unsupported: true};
    if (control.matches('input') && control.closest('[role="combobox"]') && !contactCombos.has(field.choice_key) && field.choice_key) {
      if (educationKey.test(field.choice_key) || employmentMonthKey.test(field.choice_key)) {
        return control.value ? {unsupported: true} : {current: comboSelection(control), choices: []};
      }
      return (async () => {
        if (control.value) return {unsupported: true};
        const current = comboSelection(control);
        const previousFocus = document.activeElement;
        const combo = control.closest('[role="combobox"]');
        const expanded = combo.getAttribute('aria-expanded') === 'true';
        try {
          control.focus({preventScroll: true});
          if (!expanded) pressCombo(control, 'ArrowDown');
          for (let attempt = 0; attempt < 10; attempt += 1) {
            const choices = visibleComboOptions(control, SURVEY_KEYS.includes(field.choice_key) || chipCombo(control)).map(text);
            if (choices.length) return {current, choices};
            await new Promise(resolve => setTimeout(resolve, 40));
          }
          return {unsupported: true};
        } finally {
          if (!expanded && combo.getAttribute('aria-expanded') === 'true') pressCombo(control, 'Escape');
          if (previousFocus?.isConnected && previousFocus !== control) previousFocus.focus({preventScroll: true});
        }
      })();
    }
    if (field.unsupported || !['text', 'textarea', 'number', 'select', 'radio'].includes(field.type)) return {unsupported: true};
    const checked = group.find(option => binary ? option.getAttribute('aria-pressed') === 'true' : option.checked);
    const current = field.type === 'radio' ? (checked ? (binary ? text(checked) : label(checked)) : '') :
      field.type === 'select' ? (control.selectedOptions[0]?.value ? text(control.selectedOptions[0]) : '') : control.value;
    return {current, choices: field.choices};
  }

  async function selectCombo(control, answer) {
    const key = targets.get(answer.signature)?.field.choice_key;
    const education = educationKey.test(key) || employmentMonthKey.test(key);
    const monthMenu = /^(?:education|employment)-(?:start|end)-date-month$/.test(key);
    const query = monthMenu ? '' : answer.lookup?.query;
    const press = key => pressCombo(control, key);
    const stillMatches = () => {
      if (!control.isConnected) return false;
      const live = readForm({mode: 'check', url: command.url, formKey: command.formKey, answers: [answer]});
      return !live.changed && live.outcomes[0]?.status === 'matched';
    };
    const wasExpanded = control.getAttribute('aria-expanded') === 'true';
    const previousFocus = document.activeElement;
    const setInput = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const input = value => {
      setInput.call(control, value);
      control.dispatchEvent(new Event('input', {bubbles: true}));
    };
    const delay = query ? 100 : 40;
    const wait = (ms = delay) => new Promise(resolve => setTimeout(resolve, ms));
    let searched = false;
    let clicked = false;
    let ambiguous = false;
    let priorOptions;
    try {
      control.focus({preventScroll: true});
      if (document.hidden && document.activeElement !== control) return {status: 'needs-focus'};
      if (!wasExpanded) press('ArrowDown');
      if (query) {
        await wait(0);
        if (!stillMatches()) return {status: 'changed'};
        if (comboSelection(control) !== (answer.replaceCurrent ?? '') || control.value) return {status: 'existing'};
        if (document.activeElement !== control) return {status: document.hidden ? 'needs-focus' : 'unverified'};
        input(query);
        searched = true;
      }
      for (let attempt = 0; attempt < (query ? 40 : 10); attempt += 1) {
        await wait();
        if (!stillMatches()) return {status: 'changed'};
        const current = comboSelection(control);
        if ((SURVEY_KEYS.includes(key) || chipCombo(control)) && surveySelections(control).length) return {status: 'existing'};
        const selectionHiddenBySearch = searched && answer.lookup.exact && !current;
        if (!selectionHiddenBySearch && current !== (answer.replaceCurrent ?? '')) return {status: 'existing'};
        if (document.activeElement !== control || (searched ? control.value !== query : !!control.value)) {
          return {status: 'unverified'};
        }
        const options = visibleComboOptions(control, SURVEY_KEYS.includes(key) || chipCombo(control));
        // A school suggestion lists its country and web address under the name.
        const name = key === 'ashby-school'
          ? option => (option.innerText || option.textContent).split('\n')[0].trim() : text;
        const labels = options.map(name);
        const ranks = education ? labels.map(label => educationMatchRank(answer, label)) : [];
        const best = Math.max(0, ...ranks);
        const exact = options.filter((option, index) => education ? best > 0 && ranks[index] === best : comboMatches(answer, name(option)));
        if (education) {
          ambiguous = exact.length > 1;
          const snapshot = JSON.stringify(labels);
          const stable = snapshot === priorOptions;
          priorOptions = snapshot;
          if (!stable) continue;
        }
        if (exact.length === 1 && (answer.lookup || (answer.confirmedSelection && answer.choices?.includes(answer.value))
            || (labels.length === answer.choices.length
            && answer.choices.every(choice => labels.filter(label => label === choice).length === 1)))) {
          clicked = true;
          exact[0].click();
          break;
        }
      }
      if (!clicked && document.hidden && !wasExpanded && control.getAttribute('aria-expanded') !== 'true'
          && !priorOptions && !searched) return {status: 'needs-focus'};
      if (!clicked) return {status: education ? ambiguous ? 'ambiguous-options' : 'no-matching-option' : 'unsupported'};
      // The location provider resolves a clicked suggestion before the form stores it.
      for (let attempt = 0; attempt < (query ? 30 : 10); attempt += 1) {
        await wait();
        if (!stillMatches()) return {status: 'changed'};
        const selected = ashbyPicker(key) ? ashbyLocationSelection(control) : comboSelection(control);
        if (selected && comboMatches(answer, selected) && (!education || control.getAttribute('aria-invalid') !== 'true')) {
          return {status: 'written'};
        }
        if (SURVEY_KEYS.includes(key) || chipCombo(control)) {
          const selections = surveySelections(control);
          if (selections.length === 1 && comboMatches(answer, selections[0])) return {status: 'written'};
        }
      }
      return {status: education ? 'selection-not-retained' : 'unverified'};
    } finally {
      if (control.isConnected && document.activeElement === control) {
        if (searched && control.value === query && (!clicked || education && !comboSelection(control))) input('');
        if (!wasExpanded && control.getAttribute('aria-expanded') === 'true') press('Escape');
        if (previousFocus?.isConnected && previousFocus !== control) previousFocus.focus({preventScroll: true});
      }
    }
  }

  function matchingControl(answer) {
    const target = targets.get(answer.signature);
    if (!target) return null;
    const {field, control, group, binary, employment} = target;
    if (zeroCompensation(field, answer.value) || prosePlaceholder(field, answer.value)) return null;
    if (employment) {
      if (!answer.employment && typeof answer.replaceCurrent !== 'string') return null;
      if (answer.employment && [[employment.company, answer.employment.company], [employment.title, answer.employment.title]]
        .some(([peer, expected]) => peer && !emptyEmploymentValue(peer.value)
          && clean(peer.value).toLowerCase() !== clean(expected).toLowerCase())) return null;
      if (field.type === 'checkbox' && ['checked', 'unchecked'].includes(answer.value)) {
        return {control, already: control.checked === (answer.value === 'checked'), occupied: false, radio: true};
      }
      if (typeof answer.value === 'string' && emptyEmploymentValue(answer.value)) return null;
    }
    if (answer.policy === 'required-single-option' && (!field.required || field.unsupported || group.length !== 1
        || !['checkbox', 'radio'].includes(field.type))) return null;
    if (field.type === 'checkbox' && !field.multiple && answer.value === 'checked' && !field.unsupported) {
      return {control, already: control.checked, occupied: false, radio: true};
    }
    if (field.choice_key === 'lever-current-location' && platform === 'lever' && answer.lookup?.query
        && Array.isArray(answer.lookup.match)) {
      const current = leverLocationSelection(control);
      return {control, locationPicker: true, occupied: Boolean(control.value.trim()),
        already: Boolean(current && answer.lookup.match.some(item => normalizeLocation(item) === normalizeLocation(current)))};
    }
    if (ashbyPicker(field.choice_key) && answer.lookup?.exact && answer.lookup.query) {
      const current = ashbyLocationSelection(control);
      return {control, combo: true, current, already: Boolean(current && comboMatches(answer, current)),
        occupied: Boolean(current || control.value.trim())};
    }
    if (field.multiple) {
      if (field.unsupported || !Array.isArray(answer.value) || !answer.value.length
          || new Set(answer.value).size !== answer.value.length || answer.value.some(value => !field.choices.includes(value))) return null;
      const options = field.type === 'select' ? [...control.options].filter(option => option.value && !option.matches(':disabled')) : group;
      const name = field.type === 'select' ? text : label;
      const current = options.filter(option => field.type === 'select' ? option.selected : option.checked).map(name);
      return {control, already: current.length === answer.value.length && answer.value.every(value => current.includes(value)),
        occupied: current.length > 0, multiple: true, options: options.filter(option => answer.value.includes(name(option))),
        checkboxGroup: field.type === 'checkbox'};
    }
    const lookup = Array.isArray(answer.lookup?.match) && (answer.lookup.query
      ? contactCombos.has(field.choice_key) || (answer.lookup.exact && (educationKey.test(field.choice_key) || employmentMonthKey.test(field.choice_key)))
      : !field.required && voluntaryCombos.has(field.choice_key));
    if (field.choice_key && (lookup || (Array.isArray(answer.choices) && answer.choices.includes(answer.value)))
        && control.matches('input') && control.closest('[role="combobox"]')) {
      const selections = SURVEY_KEYS.includes(field.choice_key) || chipCombo(control) ? surveySelections(control) : [];
      const value = comboSelection(control) || (selections.length === 1 ? selections[0] : '');
      return {control, already: Boolean(value && comboMatches(answer, value)), occupied: !!value || !!control.value || selections.length > 0,
        current: value, combo: true};
    }
    if (field.unsupported || !writeable.has(field.type) || typeof answer.value !== 'string'
        || !answer.value.trim() || (field.max_length && answer.value.length > field.max_length)
        || (field.choices.length && !field.choices.includes(answer.value))) return null;
    if (field.type === 'radio') {
      const checked = option => binary ? option?.getAttribute('aria-pressed') === 'true' : option?.checked;
      const name = binary ? text : label;
      const active = group.find(checked);
      const option = group.find(option => name(option) === answer.value);
      const current = active ? name(active) : '';
      return {control: option, already: checked(option), occupied: !!active && !zeroCompensation(field, current), current, radio: true};
    }
    if (field.type === 'select') {
      const selected = control.selectedOptions[0];
      const option = [...control.options].find(option => text(option) === answer.value && option.value && !option.matches(':disabled'));
      if (!option) return null;
      return {control, already: selected === option, occupied: !!selected?.value && !selected.matches(':disabled')
          && !zeroCompensation(field, text(selected)),
        current: selected?.value ? text(selected) : '',
        value: option.value, setter: Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set};
    }
    if (['url', 'number', 'date'].includes(field.type)) {
      const validation = control.cloneNode(false);
      validation.value = answer.value;
      if (!validation.value || !validation.validity.valid) return null;
    }
    const prototype = field.type === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const phoneDigits = value => /^\+?[\d\s().-]+$/.test(value) ? value.replace(/\D/g, '') : null;
    const phone = field.type === 'tel' || /^phone(?: number)?$/i.test(field.question);
    const digits = phone && phoneDigits(answer.value);
    const actual = phone && phoneDigits(control.value);
    const country = control.id === 'phone' && form.querySelector('input#country[role="combobox"]');
    const usNumber = digits?.length === 11 && answer.value.startsWith('+1');
    const separateDialCode = platform === 'greenhouse' && country && usNumber;
    if (separateDialCode && !/^(?:US|United States(?:\s*\(?\+1\)?)?)$/i.test(comboSelection(country))) return null;
    const equivalentNationalNumber = separateDialCode && actual === digits.slice(1);
    const already = control.value === answer.value || (digits && digits === actual) || equivalentNationalNumber;
    return {control, already, occupied: Boolean(control.value.trim()) && !zeroCompensation(field, control.value)
        && !prosePlaceholder(field, control.value)
        && !(employment && emptyEmploymentValue(control.value)), current: control.value,
      value: separateDialCode ? digits.slice(1) : answer.value, setter: Object.getOwnPropertyDescriptor(prototype, 'value').set};
  }

  if (['required', 'validate-submit', 'submit'].includes(command.mode)) {
    const zeroFields = new Set();
    const placeholderFields = new Set();
    const incomplete = fields.filter(field => {
      const target = targets.get(signatures[field.id]);
      if (!target || target.control.getAttribute('aria-invalid') === 'true') return true;
      const {control, group, binary} = target;
      if (target.employment && !['checkbox', 'radio', 'select'].includes(field.type)
          && emptyEmploymentValue(control.closest('[role="combobox"]') ? comboSelection(control) : control.value)) return true;
      const liveValue = field.type === 'select' ? text(control.selectedOptions[0])
        : field.type === 'radio' || field.type === 'checkbox'
          ? group.filter(option => binary ? option.getAttribute('aria-pressed') === 'true' : option.checked).map(binary ? text : label)
          : control.closest('[role="combobox"]') ? comboSelection(control) : control.value;
      if (zeroCompensation(field, liveValue)) {
        zeroFields.add(field.id);
        return true;
      }
      if (prosePlaceholder(field, liveValue)) {
        placeholderFields.add(field.id);
        return true;
      }
      if (control.matches('input') && control.closest('[role="combobox"]')) {
        if (ashbyPicker(field.choice_key)) return !ashbyLocationSelection(control);
        return SURVEY_KEYS.includes(field.choice_key) || chipCombo(control)
          ? !comboSelection(control) && !surveySelections(control).length : !comboSelection(control);
      }
      if (field.choice_key === 'lever-current-location') return !leverLocationSelection(control);
      if (field.type === 'file') {
        const group = control.id === resumeId && uploadGroup(control);
        return group ? !resumeState(control, group).accepted : !control.files?.length;
      }
      // A "select all that apply" group is satisfied once any option is checked, same as radio - a required
      // attribute on one particular sibling (a platform's native-validity trick, not this field's real rule)
      // must not demand that specific option be the one checked.
      if (field.type === 'radio' || field.type === 'checkbox') return !group.some(option =>
        binary ? option.getAttribute('aria-pressed') === 'true' : option.checked
          && (!target.ashbyGroup || field.choices.includes(label(option))));
      return !control.value?.trim() || control.validity?.valid === false;
    });
    const remaining = incomplete.filter(field => field.required).map(field => field.question);
    const incompleteIds = new Set(incomplete.map(field => field.id));
    const completed = fields.filter(field => !incompleteIds.has(field.id)).map(field => field.id);
    const fieldStates = fields.map(({question, required, id}) => ({question, required, done: !incompleteIds.has(id)}));
    const requiredSignatures = fields.filter(field => field.required).map(field => signatures[field.id]);
    const progress = {completed, signatures: Object.values(signatures), requiredSignatures, fieldStates};
    const manual = challenge || [...form.querySelectorAll('iframe[title*="checkbox" i], iframe[title*="security challenge" i]')].some(visible)
      ? ['Complete the site’s verification in the job tab.'] : assessment ? ['Complete the assessment in the job tab.'] : [];
    if (fields.some(field => field.required && zeroFields.has(field.id))) {
      manual.push('Enter a valid compensation amount or range in the job tab.');
    }
    if (command.applicantContact === null) manual.push('Confirm the applicant email in Profile.');
    if (command.automaticSubmit && command.eligibilityChecks?.length) {
      const check = readForm({mode: 'verify', url: command.url, formKey: command.formKey, answers: command.eligibilityChecks});
      if (check.changed || check.outcomes?.length !== command.eligibilityChecks.length
          || check.outcomes.some(row => row.status !== 'retained')) {
        manual.push('Check availability, work authorization and visa sponsorship against the applicant profile.');
      }
    }
    if (command.automaticSubmit && command.addressChecks?.length) {
      const check = readForm({mode: 'verify', url: command.url, formKey: command.formKey, answers: command.addressChecks});
      if (check.changed || check.outcomes?.length !== command.addressChecks.length
          || check.outcomes.some(row => row.status !== 'retained')) {
        manual.push('The form address differs from the applicant profile. Check the address before submitting.');
      }
    }
    if (command.applicantContact) {
      const checked = readForm({mode: 'verify', url: command.url, formKey: command.formKey, answers: [command.applicantContact]});
      if (checked.changed || checked.outcomes[0]?.status !== 'retained') manual.push('Check the applicant email in the job tab.');
    }
    const submitButton = submitControls.length === 1 ? submitControls[0] : null;
    const omissions = [];
    const validatesInputs = submitButton && !form.noValidate && !submitButton.formNoValidate;
    let submitControlPending = false;
    if (!manual.length && !remaining.length) {
      if (!submitButton) {
        manual.push(submitControls.length ? 'The application has multiple visible Submit buttons.' : 'Open the application step with the Submit button.');
        submitControlPending = true;
      } else if (submitButton.matches(':disabled') || submitButton.closest('[aria-disabled="true"], [aria-busy="true"]')) {
        manual.push('The site’s Submit button is disabled or busy.');
        submitControlPending = true;
      } else if (validatesInputs || zeroFields.size || placeholderFields.size) {
        // Apply omissions only to visible optional fields that accept a blank value.
        for (const field of fields) {
          const target = targets.get(signatures[field.id]);
          const control = target?.control;
          const placeholder = zeroFields.has(field.id) || placeholderFields.has(field.id);
          if (field.required || !control || !visible(control)
              || !placeholder && (!validatesInputs || !control.willValidate || control.validity.valid)
              || !['text', 'textarea', 'email', 'tel', 'url', 'number', 'date', 'select'].includes(field.type)
              || field.multiple || !control.value || control.closest('[role="combobox"]')) continue;
          const blank = control.cloneNode(true);
          blank.value = '';
          if (blank.validity.valid && (field.type !== 'select' || blank.selectedOptions.length)) {
            omissions.push({control, id: field.id, value: control.value});
          }
        }
      }
    }
    if (!remaining.length && [...zeroFields].some(id => command.optionalOmitted || !omissions.some(omission => omission.id === id))) {
      manual.push('Clear the zero compensation value or enter a valid amount in the job tab.');
    }
    if (!remaining.length && [...placeholderFields].some(id => command.optionalOmitted || !omissions.some(omission => omission.id === id))) {
      manual.push('Clear the placeholder or enter a complete answer in the job tab.');
    }
    // Live alerts can announce choices or optional guidance. Required widgets and native constraints
    // report their own validity, and the site still applies its validation when Submit is clicked.
    const submitReady = remaining.length === 0 && manual.length === 0;
    if (command.mode !== 'required') {
      const [expectedSignatures, expectedAnswers, expectedResume] = command.answers;
      const expected = command.expectedRequiredSignatures ?? expectedSignatures;
      const live = command.expectedRequiredSignatures ? requiredSignatures : Object.values(signatures);
      const reviewed = new Set(expected);
      if (reviewed.size !== live.length || new Set(live).size !== live.length || live.some(signature => !reviewed.has(signature))) {
        return {clicked: false, reason: 'The form changed. Select Retry to reread it.'};
      }
      if (remaining.length || !submitReady) {
        return {clicked: false, submitControlPending, reason: manual[0] || 'Complete the open fields or check the Submit button in the job tab.'};
      }
      if (expectedAnswers?.length) {
        const checked = readForm({mode: 'verify', url: command.url, formKey: command.formKey, answers: expectedAnswers});
        if (checked.changed || checked.outcomes.some(outcome => outcome.status !== 'retained')) {
          return {clicked: false, reason: 'Check the applicant email in the job tab.'};
        }
      }
      if (expectedResume) {
        const checked = readForm({mode: 'resume-check', url: command.url, formKey: command.formKey, answers: [expectedResume]});
        if (checked.status !== 'retained') return {clicked: false, reason: 'The verified résumé attachment changed.'};
      }
      if (command.mode === 'validate-submit') {
        return {ready: true, ...progress};
      }
      if (command.retrySubmission && omissions.length) return {clicked: false};
      if (command.automaticSubmit && omissions.length && !command.optionalOmitted) {
        const omittedOptional = [];
        for (const {control, id, value} of omissions) {
          if (!control.isConnected || control.value !== value || control.required) continue;
          const prototype = control.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
            : control.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(prototype, 'value').set.call(control, '');
          control.dispatchEvent(new Event('input', {bubbles: true}));
          control.dispatchEvent(new Event('change', {bubbles: true}));
          omittedOptional.push(id);
        }
        const result = readForm({...command, optionalOmitted: true});
        return {...result, omittedOptional};
      }
      if (!submitButton.isConnected || !visible(submitButton) || submitButton.matches(':disabled')
          || submitButton.closest('[aria-disabled="true"], [aria-busy="true"]')) {
        return {clicked: false, reason: 'The site’s Submit button changed before the click.'};
      }
      const retryKey = '__offerPathSubmitRetry';
      const feedback = () => JSON.stringify([...document.querySelectorAll('h1, h2, [role="status"], [role="alert"], [role="dialog"], [aria-live]')]
        .filter(visible).map(text));
      if (command.retrySubmission) {
        const first = globalThis[retryKey];
        if (!first || first.attempt !== command.retryAttempt || first.form !== form || first.button !== submitButton
            || first.url !== location.href || performance.now() - first.time < 1000
            || first.observer.takeRecords().length || first.feedback !== feedback()) return {clicked: false};
        first.stop();
      }
      const retryAttempt = !command.retrySubmission && command.retryAttempt;
      const initialFeedback = retryAttempt && feedback();
      const clickTime = performance.now();
      let rejected;
      let clickObserved = false;
      let nativeSubmitObserved = false;
      const onClick = event => { if (event.target === submitButton) clickObserved = true; };
      const onSubmit = event => { if (event.target === form || event.submitter === submitButton) nativeSubmitObserved = true; };
      const onInvalid = event => {
        const control = event.target;
        if (control.form !== form && !onForm(control)) return;
        const name = label(control);
        rejected ??= name ? `The site blocked Submit on ${name}.` : 'The site blocked Submit during form validation.';
      };
      window.addEventListener('click', onClick, true);
      window.addEventListener('submit', onSubmit, true);
      document.addEventListener('invalid', onInvalid, true);
      try {
        submitButton.click();
      } finally {
        document.removeEventListener('invalid', onInvalid, true);
        window.removeEventListener('submit', onSubmit, true);
        window.removeEventListener('click', onClick, true);
      }
      if (!clickObserved && !rejected) return {reason: 'Chrome could not confirm that the Submit button received the click.'};
      const retryEligible = Boolean(retryAttempt && clickObserved && !rejected && !nativeSubmitObserved
        && submitButton.isConnected && !submitButton.matches(':disabled, [aria-disabled="true"]')
        && !submitButton.closest('[aria-busy="true"]') && initialFeedback === feedback());
      if (retryEligible) {
        globalThis[retryKey]?.stop();
        const controller = new AbortController();
        const observer = new MutationObserver(() => first.stop());
        const first = {attempt: retryAttempt, form, button: submitButton, url: location.href, time: clickTime,
          feedback: initialFeedback, observer, stop() {
            clearTimeout(timer);
            observer.disconnect();
            controller.abort();
            if (globalThis[retryKey] === first) delete globalThis[retryKey];
          }};
        const timer = setTimeout(() => first.stop(), 5000);
        globalThis[retryKey] = first;
        const options = {attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'aria-busy']};
        observer.observe(submitButton, {...options, childList: true, characterData: true, subtree: true});
        observer.observe(form, options);
        const stopAfterHumanAction = event => {
          if (event.isTrusted && (onForm(event.target) || submitButton.contains(event.target))) first.stop();
        };
        for (const event of ['input', 'change', 'click']) {
          document.addEventListener(event, stopAfterHumanAction, {capture: true, signal: controller.signal});
        }
        document.addEventListener('submit', event => {
          if (event.target === form || event.submitter === submitButton) first.stop();
        }, {capture: true, signal: controller.signal});
      }
      return {clicked: true, clickObserved, retryEligible, ...(rejected && {validationRejection: rejected})};
    }
    return {changed: false, remaining, ...progress, submitReady, manual};
  }

  if (command.mode === 'verify') {
    const outcomes = command.answers.map(answer => {
      if (!targets.get(answer.signature)) return {id: answer.id, status: 'changed'};
      const target = matchingControl(answer);
      // A "select all that apply" checkbox group's bound control is one representative checkbox, not the
      // group - a required attribute on that single input can read as native-invalid (valueMissing) even
      // though a different sibling is the one actually checked and already correctly re-checked the whole
      // set. Group validity has no native equivalent, so trust the set comparison, not one element's own.
      const valid = target?.combo ? target.control.getAttribute('aria-invalid') !== 'true'
        : target?.checkboxGroup ? true : target?.control?.validity.valid;
      return {id: answer.id, status: target?.already && valid ? 'retained' : 'unverified'};
    });
    return {changed: false, outcomes};
  }
  if (!targets.get(command.answer.signature)) return {status: 'changed'};
  const target = matchingControl(command.answer);
  if (!target?.control) return {status: 'unsupported'};
  if (target.already) return {status: 'unchanged'};
  if (typeof command.answer.replaceCurrent === 'string' ? target.current !== command.answer.replaceCurrent
    || (target.combo && !!target.control.value)
    : target.occupied) return {status: 'existing'};
  return writeField(target);

  async function writeField({control, combo, radio, setter, value, multiple, options, checkboxGroup, locationPicker}) {
    let highlight;
    const showUntil = performance.now() + 150;
    if (!document.hidden) {
      const wrapper = combo ? control.closest('.select__control') : radio && control.labels?.[0];
      const element = visible(wrapper) ? wrapper : control;
      element.scrollIntoView({behavior: 'instant', block: 'center', inline: 'nearest'});
      highlight = element.animate({outline: ['2px solid #466bff'], outlineOffset: ['3px']},
        {duration: 0, fill: 'both'});
    }
    try {
      if (combo) return await selectCombo(control, command.answer);
      if (locationPicker) return await selectLeverLocation(control, command.answer);
      if (multiple) {
        if (checkboxGroup) {
          for (const option of options) {
            const review = readForm({mode: 'check', url: command.url, formKey: command.formKey, answers: [command.answer]});
            if (!option.isConnected || option.disabled || review.outcomes[0]?.status !== 'matched') return {status: 'changed'};
            if (!option.checked) option.click();
          }
        } else {
          options.forEach(option => { option.selected = true; });
          control.dispatchEvent(new Event('input', {bubbles: true}));
          control.dispatchEvent(new Event('change', {bubbles: true}));
        }
      } else if (radio) {
        control.click();
      } else {
        setter.call(control, value);
        control.dispatchEvent(new Event('input', {bubbles: true}));
        control.dispatchEvent(new Event('change', {bubbles: true}));
      }
      return {status: 'written'};
    } finally {
      const remaining = showUntil - performance.now();
      if (highlight && remaining > 0 && !document.hidden) await new Promise(resolve => setTimeout(resolve, remaining));
      highlight?.cancel();
    }
  }
}

export async function formRevision(observation) {
  const bytes = new TextEncoder().encode(JSON.stringify(observation));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

export class FormChangedError extends Error {}

export function formFieldProgress(preview, result) {
  const fields = preview?.fields ?? [];
  if (Array.isArray(result?.fieldStates) && result.signatures?.length === result.fieldStates.length) {
    const reviewed = new Map();
    for (const field of fields) {
      const signature = preview.observation?.signatures?.[field.id];
      if (signature) reviewed.set(signature, reviewed.has(signature) ? null : field);
    }
    const seen = new Set();
    for (const signature of result.signatures) {
      if (seen.has(signature)) reviewed.delete(signature);
      seen.add(signature);
    }
    const rows = result.fieldStates.map(({question, required, done}, index) => ({
      field: reviewed.get(result.signatures[index]) ?? {question, required}, done,
    }));
    return {rows, requiredMeasured: true, optionalMeasured: true};
  }

  const optionalMeasured = Array.isArray(result?.completed);
  const completed = new Set(result?.completed ?? []);
  const hasRemaining = Array.isArray(result?.remaining);
  const remaining = new Map();
  for (const question of result?.remaining ?? []) remaining.set(question, (remaining.get(question) ?? 0) + 1);
  const open = new Set();
  // Match duplicate labels to incomplete IDs first when reading older snapshots.
  const ordered = [...fields].sort((left, right) => Number(completed.has(left.id)) - Number(completed.has(right.id)));
  for (const field of ordered) {
    const count = remaining.get(field.question) ?? 0;
    if (!field.required || !count) continue;
    open.add(field.id);
    remaining.set(field.question, count - 1);
  }
  const rows = fields.map(field => ({field, done: field.required && hasRemaining
    ? !open.has(field.id) : completed.has(field.id)}));
  for (const [question, count] of remaining) {
    for (let i = 0; i < count; i += 1) rows.push({field: {question, required: true}, done: false});
  }
  return {rows, requiredMeasured: hasRemaining || optionalMeasured, optionalMeasured};
}

export function canEditAnswer(field) {
  return !field.multiple && (Boolean(field.choice_key && !['country', 'candidate-location', 'lever-current-location', 'ashby-current-location', 'ashby-school'].includes(field.choice_key))
    || (!field.unsupported && ['text', 'textarea', 'number', 'select', 'radio'].includes(field.type)));
}

export function isEducationPicker(field) {
  return /^education-(?:school|degree|discipline|start-date-month|end-date-month)$/.test(field.choice_key);
}

export function isEmploymentMonthPicker(field) {
  return /^employment-(?:start|end)-date-month$/.test(field.choice_key);
}

export function canRememberAnswer(field) {
  if (/^Employment (?:\d+|unbound)\b/i.test(field.question)) return false;
  if (['text', 'textarea'].includes(field.type)
      && /^(?:preferred (?:first )?name\??|if you were referred by a current employee, what is the employee['’]s full name\?)$/i
        .test(field.question)) return true;
  const wording = `${field.question} ${field.context || ''}`;
  return !/\b(?:password|token|secret|consent|agree|certify|attest|signature|acknowledge|first name|last name|full name|legal name|email|phone|address|date of birth|social security)\b/i.test(wording);
}

export async function requestPreview({requestId, applicant, tabId, observation, useCodex, draftSettings, send, reread, observedChoices, traceAttempt, pageEditScan, onAnswer, prefilled = []}) {
  const binding = {request_id: requestId, document_id: observation.documentId, frame_id: observation.frameId,
    tab_id: tabId, revision: await formRevision(observation.result)};
  const {fields, posting} = observation.result;
  const url = canonicalPostingUrl(posting.url);
  if (!url) throw new Error('The live form does not have a supported hosted job identity.');
  let writes = Promise.resolve();
  const delivered = new Set();
  const matchesBinding = reply => Object.keys(binding).every(key => reply.binding?.[key] === binding[key]);
  const receive = onAnswer ? message => {
    const answer = message.answer;
    if (!matchesBinding(message) || answer?.status !== 'draft' || answer.review_required
        || delivered.has(answer.id) || !fields.some(field => field.id === answer.id)) return;
    delivered.add(answer.id);
    writes = writes.then(() => onAnswer({fields, posting, binding, applicant, observation: observation.result, answers: [answer]}))
      .catch(() => {}); // The normal fill will retry and report an unsuccessful early write.
  } : undefined;
  const kept = new Set(prefilled);
  const reply = await send({operation: 'preview', binding, applicant,
    fields: fields.map(field => kept.has(field.id) ? {...field, prefilled: true} : field), posting: {...posting, url}, use_codex: useCodex,
    ...(useCodex && draftSettings?.provider === 'ollama' ? {draft_provider: 'ollama', ollama_model: draftSettings.model,
      ...(draftSettings.server && {ollama_server: draftSettings.server}),
      ...(draftSettings.options && {ollama_options: draftSettings.options})} : {}),
    ...(useCodex && draftSettings?.provider === 'claude'
      ? {draft_provider: 'claude', claude_model: draftSettings.claudeModel || 'sonnet'} : {}),
    ...(traceAttempt ? {trace_attempt: traceAttempt} : {}),
    ...(pageEditScan ? {page_edit_scan: true} : {}),
    ...(observedChoices && Object.keys(observedChoices).length ? {observed_choices: observedChoices} : {})}, receive);
  await writes;
  if (!reply.ok) throw Object.assign(new Error(reply.error), {code: reply.code});
  if (!matchesBinding(reply)) {
    throw new Error('The answer response belongs to a different request.');
  }
  const current = await reread();
  if (current?.documentId !== binding.document_id || current?.frameId !== binding.frame_id
      || !current.result || await formRevision(current.result) !== binding.revision) {
    throw new FormChangedError('The form changed before the answers returned. Run the preview again.');
  }
  if (!Array.isArray(reply.answers) || reply.answers.length !== fields.length
      || !fields.every(field => reply.answers.filter(answer => answer.id === field.id).length === 1)) {
    throw new Error('The answer response did not match the form fields.');
  }
  return {fields, posting, binding, applicant, observation: observation.result, answers: reply.answers,
    modelCalls: reply.model_calls, modelStatus: reply.model_status, modelUsage: reply.model_usage,
    // Display-only details the companion may fill from the public posting. Form checks keep using `posting`.
    ...(reply.job && typeof reply.job === 'object' && {job: {employer: String(reply.job.employer ?? '').slice(0, 160),
      role: String(reply.job.role ?? '').slice(0, 240)}})};
}

// Fields the page already holds a valid value for, so no answer needs preparing. Email binds the résumé and submission,
// and checkboxes, agreements and files have their own checks, so those are still resolved. A confirmed value written
// earlier in this same run is resolved again so that it stays verified.
export function prefilledFields(observation, completed = [], earlier) {
  const confirmed = new Set(earlier?.answers?.filter(answer => answer.status === 'confirmed').map(answer => answer.id));
  const own = new Set(confirmed.size ? fillableAnswers(earlier).filter(answer => confirmed.has(answer.id))
    .map(answer => answer.signature) : []);
  const done = new Set(completed);
  return observation.fields.filter(field => done.has(field.id) && field.type !== 'file'
    && !(field.type === 'checkbox' && !field.multiple)
    && !/^(?:email|email address)$/i.test(field.question.trim())
    && !/(?:(?:i|you) (?:agree|consent|certify|attest|acknowledge|authorize|declare|affirm)|electronic signature)/i
      .test(`${field.question} ${field.context}`)
    && !own.has(observation.signatures?.[field.id])).map(field => field.id);
}

export function fillableAnswers(preview) {
  const writable = new Set(['text', 'textarea', 'email', 'tel', 'url', 'number', 'date', 'select', 'radio']);
  const byId = new Map(preview.answers.map(answer => [answer.id, answer]));
  const fields = [...preview.fields].sort((left, right) => Number(!!right.required) - Number(!!left.required));
  return fields.flatMap(field => {
    const answer = byId.get(field.id);
    if (!answer || answer.review_required || !['confirmed', 'draft'].includes(answer.status)) return [];
    const signature = preview.observation?.signatures?.[field.id];
    if (field.type === 'checkbox' && !field.multiple && signature && !field.unsupported && answer.employment
        && ['checked', 'unchecked'].includes(answer.value)) {
      return [{id: field.id, signature, value: answer.value, employment: answer.employment}];
    }
    if (field.type === 'checkbox' && !field.multiple && signature && answer.value === 'checked' && !field.unsupported) {
      return [{id: field.id, signature, value: answer.value, ...(answer.policy && {policy: answer.policy})}];
    }
    if (field.multiple) return !field.unsupported && Array.isArray(answer.value) && answer.value.length && signature
      ? [{id: field.id, signature, value: answer.value, ...(answer.policy && {policy: answer.policy})}] : [];
    if (typeof answer.value !== 'string' || !answer.value.trim() || (field.type === 'date' && answer.status !== 'confirmed')) return [];
    const select = field.choice_key && (answer.choices?.includes(answer.value) || answer.lookup);
    if (!select && (field.unsupported || !writable.has(field.type))) return [];
    return typeof signature === 'string'
      ? [{id: field.id, signature, value: answer.value, ...(answer.policy && {policy: answer.policy}),
        ...(answer.employment && {employment: answer.employment}),
        ...(select && answer.status === 'confirmed' && answer.confirmed_voluntary_selection === true && {confirmedSelection: true}),
        ...(answer.choices && select ? {choices: answer.choices} : {}),
        ...(answer.lookup && select ? {lookup: answer.lookup} : {}),
        ...(typeof answer.replaceCurrent === 'string' ? {replaceCurrent: answer.replaceCurrent} : {})}] : [];
  });
}

export function reviewedResume(preview) {
  const answers = preview.answers.filter(answer => answer.status === 'attachment' && /\.pdf$/i.test(answer.value));
  if (answers.length !== 1) return null;
  const [answer] = answers;
  const field = preview.fields.find(row => row.id === answer.id);
  const signature = preview.observation?.signatures?.[answer.id];
  if (!field || typeof signature !== 'string') return null;
  return {id: answer.id, filename: answer.value, field, signature};
}
