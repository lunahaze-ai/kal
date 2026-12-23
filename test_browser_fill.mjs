import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readForm} from './extension/form.mjs';
import {readConfirmation} from './extension/browser.mjs';

const dir = mkdtempSync(join(tmpdir(), 'auto-bid-fill-'));
const file = join(dir, 'fill.html');
const chrome = process.argv[2] || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
writeFileSync(file, `<!doctype html><h1>Test application</h1>
<div class="job__description" style="max-height: 100px; overflow: auto">${'Role details. '.repeat(190)}US annual base salary range: $140,000–$160,000.</div>
<form id="application">
<label>First name <input id="first_name" required></label>
<div style="height: 1200px" aria-hidden="true"></div>
<label><span id="why_label">Why this role?</span> <textarea id="why"></textarea></label>
<label>Location <input id="location" value="Existing answer"></label>
<label>Tool <select id="tool"><option value="">Choose</option><option value="js">JavaScript</option></select></label>
<fieldset><legend>Available?</legend><label><input type="radio" name="available" id="yes">Yes</label><label><input type="radio" name="available">No</label></fieldset>
<div role="group" aria-required="true" aria-labelledby="upload-label-resume" class="file-upload">
  <div id="upload-label-resume">Resume/CV*</div><label>Attach <input id="resume" type="file" accept=".pdf,.doc" hidden></label>
</div>
<div style="height: 1200px" aria-hidden="true"></div>
<div id="dropdown_container"><label for="question_123">Screening question</label>
<span id="react-select-question_123-placeholder">Select...</span>
<span id="react-select-question_123-live-region" aria-live="polite"></span>
<span id="screening-guidance">For roles in the United States.</span>
<input id="question_123" role="combobox" aria-expanded="false" aria-describedby="react-select-question_123-placeholder screening-guidance">
</div>
<div id="location_container"><label for="candidate-location">Location (City)</label>
<input id="candidate-location" role="combobox" aria-expanded="false" required></div>
<div role="group"><div id="country_container"><label for="country">Country</label>
<input id="country" role="combobox" aria-expanded="false" required></div>
<label for="phone">Phone</label><input id="phone" type="tel" value="(202) 555-0100" required>
<span id="phone-error" hidden>Phone is required.</span></div>
<label for="starred"><span id="starred-text">Screening response</span><span aria-hidden="true">*</span></label>
<input id="starred" aria-labelledby="starred-text">
<fieldset role="radiogroup" aria-labelledby="group-label" aria-required="true">
  <legend id="group-label">Available tomorrow?</legend>
  <label><input type="radio" name="tomorrow">Yes</label><label><input type="radio" name="tomorrow">No</label>
</fieldset>
<div role="group" aria-labelledby="cover-label"><div id="cover-label">Cover Letter</div>
  <button type="button">Attach</button><input id="cover_letter" type="file" hidden>
</div>
<label>Optional comment <input id="comment"></label>
<label>Years of Python <input id="years" type="number" min="0" max="10"></label>
<div id="veteran_container"><label for="veteran_status">Veteran Status</label>
<input id="veteran_status" role="combobox" aria-expanded="false"></div>
<div id="conditional" hidden><label>Follow-up <input></label></div>
<div id="extra-pickers" hidden>
  <h3>Education</h3>
  <div><label for="school--0">School</label><input id="school--0" role="combobox" aria-expanded="false"></div>
  <div><label for="degree--0">Degree</label><input id="degree--0" role="combobox" aria-expanded="false"></div>
  <div><label for="discipline--0">Discipline</label><div><div class="select__control"><input id="discipline--0" role="combobox" aria-expanded="false"></div></div></div>
  <div><label for="start-month--0">Start date month</label><input id="start-month--0" role="combobox" aria-expanded="false"></div>
  <div><label for="demographic-42">How would you describe your sexual orientation?</label><input id="demographic-42" role="combobox" aria-expanded="false"></div>
</div>
<button>Submit</button>
</form>
<output id="result"></output>
<script>
function report(value) {
  const output = document.getElementById('result');
  if (!output.textContent) output.textContent = encodeURIComponent(JSON.stringify(value));
}
window.addEventListener('error', event => report({error: event.error?.stack || event.message}));
</script>
<script>
const readForm = ${readForm.toString()};
let submitCount = 0;
application.addEventListener('submit', e => { e.preventDefault(); submitCount++; });
const eventNames = [];
for (const type of ['input', 'change']) first_name.addEventListener(type, () => eventNames.push(type));
const tracked = [];
function trackWrite(control) {
  const bounds = control.getBoundingClientRect();
  const style = getComputedStyle(control);
  tracked.push([control.id, bounds.top >= 0 && bounds.bottom <= innerHeight,
    control.getAnimations().length === 1 && style.outlineStyle === 'solid' && style.outlineWidth === '2px']);
}
why.addEventListener('input', () => trackWrite(why), {once: true});
question_123.addEventListener('keyup', () => trackWrite(question_123), {once: true});
const scrollTargets = [];
const scrollIntoView = Element.prototype.scrollIntoView;
Element.prototype.scrollIntoView = function (options) {
  scrollTargets.push(this.id);
  scrollIntoView.call(this, options);
};
function openMenu(input, options, onSelect) {
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-controls', 'react-select-' + input.id + '-listbox');
  const list = document.createElement('div');
  list.id = input.getAttribute('aria-controls');
  list.setAttribute('role', 'listbox');
  for (const value of options) {
    const option = document.createElement('div');
    option.setAttribute('role', 'option');
    option.textContent = value;
    option.onclick = () => {
      input.value = '';
      input.setAttribute('aria-expanded', 'false');
      list.remove();
      onSelect(value);
    };
    list.append(option);
  }
  input.parentElement.append(list);
}
function showSelection(wrapper, value) {
  const selected = document.createElement('div');
  selected.className = 'select__single-value';
  selected.innerHTML = value;
  wrapper.prepend(selected);
  return selected;
}
// Greenhouse controls the menu on keyup and reads KeyboardEvent.code.
let screeningOptions = ['Yes', 'No'];
dropdown_container.addEventListener('keyup', event => {
  if (event.code !== 'ArrowDown') return;
  openMenu(question_123, screeningOptions, value => {
    showSelection(dropdown_container, value);
    document.getElementById('react-select-question_123-live-region').textContent = value + ' selected.';
    question_123.setAttribute('aria-describedby', 'react-select-question_123-live-region screening-guidance');
  });
});
const cityInput = document.getElementById('candidate-location');
location_container.addEventListener('keyup', event => {
  if (event.code === 'ArrowDown') cityInput.setAttribute('aria-expanded', 'true');
});
cityInput.addEventListener('input', () => {
  if (cityInput.value !== 'Example City' || cityInput.getAttribute('aria-expanded') !== 'true') return;
  openMenu(cityInput, ['Example City, New York', 'Example City, Texas, United States'], value => {
    setTimeout(() => showSelection(location_container, value), 160);
  });
});
country_container.addEventListener('keyup', event => {
  if (event.code !== 'ArrowDown') return;
  openMenu(country, ['Canada +1', 'United States +1'], value => {
    const flag = value === 'United States +1' ? 'us' : 'ca';
    showSelection(country_container, '<div class="iti__flag iti__' + flag + '"></div><span>+1</span>');
  });
});
veteran_container.addEventListener('keyup', event => {
  if (event.code !== 'ArrowDown') return;
  openMenu(veteran_status, ["I don't wish to answer", "I am not a protected veteran"], value => {
    veteran_container.querySelector('.select__single-value')?.remove();
    showSelection(veteran_container, value);
  });
});
async function run() {
  const {posting, formKey, signatures, fields} = readForm();
  const description = document.querySelector('.job__description');
  const payRange = posting.description_complete && posting.description.indexOf('annual base salary range') > 2400;
  description.textContent = 'x'.repeat(24_001);
  const clippedDescription = readForm().posting;
  description.textContent = posting.description;
  const command = {formKey, url:posting.url, answers: ['Synthetic','Example paragraph','Replacement','JavaScript','Yes','example.pdf']
    .map((value, index) => ({id:'f' + (index + 1), signature:signatures['f' + (index + 1)], value}))};
  const matching = readForm({mode:'check', ...command});
  const writing = await readForm({mode:'write', ...command});
  const checked = readForm({mode:'verify', ...command});
  const dropdown = {id:'f7', signature:signatures.f7, value:'Yes', choices:['Yes','No']};
  const combo = await readForm({mode:'write', ...command, answers:[dropdown]});
  const comboVerified = readForm({mode:'verify', ...command, answers:[dropdown]});
  const city = {id:'f8', signature:signatures.f8, value:'Example City, TX',
    lookup:{query:'Example City',match:['Example City, TX','Example City, Texas']}};
  const locationWrite = await readForm({mode:'write', ...command, answers:[city]});
  const locationVerified = readForm({mode:'verify', ...command, answers:[city]});
  const countryAnswer = {id:'f9', signature:signatures.f9, value:'United States',
    lookup:{query:'United States',match:['United States','United States +1','US']}};
  const countryCommand = {...command, answers:[countryAnswer]};
  const countryWrite = await readForm({mode:'write', ...countryCommand});
  const countryVerified = readForm({mode:'verify', ...countryCommand});
  const rankedFields = fields.slice(10).map(({question, required}) => [question, required]);
  const additional = {...command, answers: [
    {id:'f11', signature:signatures.f11, value:'Use deployment tooling'},
    {id:'f14', signature:signatures.f14, value:'Optional but supported'},
    {id:'f15', signature:signatures.f15, value:'4'},
  ]};
  const focusedField = readForm({...command, mode:'focus-field', answers:[{signature:signatures.f1}]});
  if (!focusedField.found || document.activeElement !== first_name
      || !readForm({...command, mode:'focus-field', answers:[{signature:'missing-field'}]}).changed) {
    throw new Error('Go must focus the exact field and reject a stale signature.');
  }
  first_name.getAnimations().forEach(animation => animation.cancel());
  const initialValidation = readForm({mode:'required', ...command});
  const requiredBefore = initialValidation.remaining;
  const progressFromValidation = [
    initialValidation.fieldStates.filter(field => field.required && !field.done).map(field => field.question),
    initialValidation.fieldStates.find(field => field.question === 'Optional comment')?.done,
    initialValidation.fieldStates.length === initialValidation.signatures.length,
  ];
  const extraFields = await readForm({mode:'write', ...additional});
  const voluntary = {...command, answers: [{id:'f16', signature:signatures.f16, value:'Use the available decline option',
    lookup:{match:["I don't wish to answer", 'Prefer not to answer']}}]};
  const voluntaryWrite = await readForm({mode:'write', ...voluntary});
  const voluntaryVerified = readForm({mode:'verify', ...voluntary});
  const inspected = await readForm({mode:'inspect-answer', ...voluntary});
  const corrected = {...command, answers: [{id:'f16', signature:signatures.f16,
    value:'I am not a protected veteran', choices: inspected.choices, replaceCurrent: inspected.current}]};
  const correction = await readForm({mode:'write', ...corrected});
  const correctionVerified = readForm({mode:'verify', ...corrected});
  const staleCorrection = await readForm({mode:'write', ...command, answers:[{...corrected.answers[0],
    value:"I don't wish to answer", replaceCurrent:'A stale value'}]});
  const {remaining} = readForm({mode:'required', ...command});
  const email = document.createElement('input');
  email.type = 'email';
  email.id = 'email';
  email.value = 'fixture@example.test';
  application.append(email);
  const pdf = '%PDF-1.5\\n%%EOF';
  const attachment = {signature: signatures.f6, role: posting.role, employer: posting.employer,
    email: email.value, filename: 'Approved.pdf', chunks: [btoa(pdf)], size: pdf.length};
  const attach = (mode, answer = attachment) => readForm({mode, ...command, answers: [answer]});
  const resumeGroup = document.getElementById('upload-label-resume').parentElement;
  const originalInput = document.getElementById('resume');
  const error = document.createElement('p');
  error.id = 'resume-error';
  error.textContent = 'Resume/CV is required.';
  resumeGroup.append(error);
  const resumeBefore = attach('resume-check');
  const mismatch = attach('resume-attach', {...attachment, email:'different@example.test'});
  let fileMatches = false;
  originalInput.addEventListener('change', () => {
    const [file] = originalInput.files;
    fileMatches = file.name === 'Approved.pdf' && file.size === pdf.length && file.type === 'application/pdf';
    originalInput.remove();
    error.remove();
    const progress = document.createElement('div');
    progress.setAttribute('role', 'progressbar');
    progress.textContent = 'Uploading';
    resumeGroup.append(progress);
  }, {once:true});
  const started = attach('resume-attach');
  const progress = attach('resume-check', {...attachment, started:true});
  resumeGroup.querySelector('[role="progressbar"]').remove();
  const accepted = document.createElement('div');
  accepted.className = 'file-upload__filename';
  accepted.innerHTML = '<span>Approved.pdf</span><button type="button" aria-label="Remove file">X</button>';
  resumeGroup.append(accepted);
  const verifiedResume = attach('resume-check', {...attachment, started:true});
  const wrongFileKept = attach('resume-attach', {...attachment, filename:'Different.pdf'});
  const afterUpload = readForm({mode:'required', ...command}).remaining;
  const resumeUpload = [resumeBefore.status, mismatch.status, started.status, progress.status,
    verifiedResume.status, wrongFileKept.status, fileMatches, afterUpload.includes('Resume/CV'),
    document.getElementById('cover_letter').files.length];
  accepted.remove();
  resumeGroup.querySelector('label').append(originalInput);
  email.remove();
  const phone = {id:'f10', signature:signatures.f10, value:'+1-202-555-0100'};
  const phoneWrite = await readForm({mode:'write', ...command, answers:[phone]});
  const verifiedPhone = readForm({mode:'verify', ...command, answers:[phone]});
  const untouched = !scrollTargets.includes('location') && !scrollTargets.includes('phone');
  const phoneInput = document.getElementById('phone');
  phoneInput.value = '';
  phoneInput.setAttribute('aria-describedby', 'phone-error');
  phoneInput.setAttribute('aria-invalid', 'true');
  document.getElementById('phone-error').hidden = false;
  phoneInput.addEventListener('input', () => {
    phoneInput.removeAttribute('aria-describedby');
    phoneInput.removeAttribute('aria-invalid');
    document.getElementById('phone-error').hidden = true;
  }, {once:true});
  const phoneObservation = readForm();
  const phoneRequired = readForm({mode:'required', ...command});
  const blankPhoneWrite = await readForm({mode:'write', ...command, answers:[phone]});
  const filledPhone = readForm({mode:'verify', ...command, answers:[phone]});
  const splitPhone = [phoneObservation.fields[8].question, phoneObservation.fields[9].question,
    phoneObservation.fields[9].context, phoneRequired.remaining.includes('Phone'), phoneRequired.remaining.includes('Country'),
    blankPhoneWrite.outcomes[0].status, filledPhone.outcomes[0].status, phoneInput.value];
  const flag = country_container.querySelector('.iti__flag');
  if (flag) flag.className = 'iti__flag iti__ca';
  const canadianCountry = await readForm({mode:'write', ...countryCommand});
  const canadianPhone = readForm({mode:'verify', ...command, answers:[phone]});
  dropdown_container.querySelector('.select__single-value')?.remove();
  screeningOptions = ['Yes', 'No', 'Prefer not to answer'];
  const differingOptions = await readForm({mode:'write', ...command, answers:[dropdown]});
  first_name.value = '';
  why.value = '';
  tool.value = '';
  first_name.addEventListener('change', () => setTimeout(() => {
    application.prepend(conditional);
    conditional.hidden = false;
    why_label.textContent = 'A materially different question';
  }, 0), {once: true});
  const conditionalResult = await readForm({mode:'write', ...command});
  const caughtStale = await readForm({mode:'write', ...command, url:'https://different.example/'});
  document.getElementById('extra-pickers').hidden = false;
  const schoolInput = document.getElementById('school--0');
  const surveyInput = document.getElementById('demographic-42');
  let schoolQuery = 'Example University';
  let schoolOptions = ['Example University Campus', 'Example University'];
  schoolInput.addEventListener('input', () => {
    document.getElementById(schoolInput.getAttribute('aria-controls'))?.remove();
    if (schoolInput.value === schoolQuery) openMenu(schoolInput, schoolOptions, value => showSelection(schoolInput.parentElement, value));
    else schoolInput.setAttribute('aria-expanded', 'false');
  });
  const surveyChoices = ['Example option', 'Prefer not to answer'];
  surveyInput.addEventListener('keyup', event => {
    if (event.code === 'ArrowDown') openMenu(surveyInput, surveyChoices, value => showSelection(surveyInput.parentElement, value));
    if (event.code === 'Escape') {
      document.getElementById(surveyInput.getAttribute('aria-controls'))?.remove();
      surveyInput.setAttribute('aria-expanded', 'false');
    }
  });
  const extraPickers = readForm();
  const monthInput = document.getElementById('start-month--0');
  monthInput.addEventListener('keyup', event => {
    if (event.code === 'ArrowDown') openMenu(monthInput, ['July', 'August', 'September'],
      value => showSelection(monthInput.parentElement, value));
  });
  const month = extraPickers.fields.find(field => field.choice_key === 'education-start-date-month');
  const monthAnswer = {id:month.id, signature:extraPickers.signatures[month.id], value:'August',
    lookup:{query:'August', match:['August'], exact:true}};
  const monthWrite = await readForm({mode:'write', ...command, answers:[monthAnswer]});
  const monthVerified = readForm({mode:'verify', ...command, answers:[monthAnswer]});
  const pickedFields = extraPickers.fields.filter(field => ['education-school', 'education-degree', 'optional-survey'].includes(field.choice_key));
  const school = {id:pickedFields[0].id, signature:extraPickers.signatures[pickedFields[0].id], value:'Example University',
    lookup:{query:'Example University',match:['Example University'],exact:true}};
  const survey = {id:pickedFields[2].id, signature:extraPickers.signatures[pickedFields[2].id], value:surveyChoices[1], choices:surveyChoices};
  const schoolEditor = await readForm({mode:'inspect-answer', ...command, answers:[school]});
  const surveyEditor = await readForm({mode:'inspect-answer', ...command, answers:[survey]});
  const pickerWrite = await readForm({mode:'write', ...command, answers:[school, survey]});
  const pickerVerify = readForm({mode:'verify', ...command, answers:[school, survey]});
  const schoolCommitted = readForm({mode:'manual-values', ...command, answers:[school]}).edits[0];
  schoolInput.value = 'A search with no match';
  const schoolTyping = readForm({mode:'manual-values', ...command, answers:[school]}).edits;
  schoolInput.value = '';
  const oldName = first_name.value;
  first_name.value = 'Manually entered';
  const editedText = readForm({mode:'manual-values', ...command, answers:[{id:'f1', signature: signatures.f1}]}).edits[0];
  first_name.value = oldName;
  const manualRead = [schoolCommitted?.value, schoolCommitted?.verified, schoolTyping.length, editedText?.value];
  schoolInput.parentElement.querySelector('.select__single-value').remove();
  schoolQuery = 'North Carolina A&T State University';
  schoolOptions = ['North Carolina A & T State University, Other Campus', 'North Carolina A & T State University'];
  const formalName = 'North Carolina Agricultural and Technical State University';
  const schoolDraft = {...school, value: formalName, lookup: {query: schoolQuery, match: [formalName], exact: true, school: true}};
  const similarSchool = await readForm({mode:'write', ...command, answers:[schoolDraft]});
  const similarVerified = readForm({mode:'verify', ...command, answers:[schoolDraft]});
  schoolInput.parentElement.querySelector('.select__single-value').remove();
  schoolOptions = ['North Carolina A & T State University', 'The North Carolina A & T State University'];
  const ambiguousSchool = await readForm({mode:'write', ...command, answers:[schoolDraft]});
  const educationSearch = [similarSchool.outcomes[0].status, similarVerified.outcomes[0].status,
    ambiguousSchool.outcomes[0].status, schoolInput.value];
  const disciplineInput = document.getElementById('discipline--0');
  const discipline = extraPickers.fields.find(field => field.choice_key === 'education-discipline');
  const inline = {mode: 'page-edit-actions', ...command, jobId: 'fixture', revision: 'inline',
    answers: [{id: discipline.id, signature: extraPickers.signatures[discipline.id], value: 'Computer Science', remember: true}]};
  const emptyActions = readForm(inline).shown;
  disciplineInput.value = 'Computer Science';
  const typingActions = readForm(inline).shown;
  disciplineInput.value = '';
  showSelection(disciplineInput.parentElement, 'Computer Science');
  const selectedActions = readForm(inline).shown;
  const actions = disciplineInput.closest('.select__control').parentElement.nextElementSibling;
  const buttons = [...actions.shadowRoot.querySelectorAll('button')];
  buttons[0].click();
  const status = actions.shadowRoot.querySelector('[role="status"]').textContent;
  const stableSignature = readForm().signatures[discipline.id] === inline.answers[0].signature;
  disciplineInput.parentElement.querySelector('.select__single-value').remove();
  readForm(inline);
  const inlineActions = [emptyActions, typingActions, selectedActions, buttons.map(button => [button.type, button.textContent]),
    status, stableSignature, actions.isConnected];
  surveyInput.parentElement.querySelector('.select__single-value')?.remove();
  const chip = document.createElement('span');
  chip.className = 'select__multi-value__label';
  chip.textContent = 'Example option';
  surveyInput.before(chip);
  const capturedChips = readForm({mode:'manual-values', ...command, answers:[survey]}).edits[0];
  const savedSurvey = {...inline, answers: [{id: survey.id, signature: survey.signature, remember: true,
    saved: {value: ['Example option'], message: 'Saved to SQLite'}}]};
  readForm(savedSurvey);
  const surveyActions = () => surveyInput.nextElementSibling.shadowRoot;
  const savedNotice = surveyActions().querySelector('[role="status"]').textContent;
  const rememberLabel = () => [...surveyActions().querySelectorAll('button')].at(-1).textContent;
  const savedLabel = rememberLabel();
  readForm({...savedSurvey, answers: [{...savedSurvey.answers[0], value: ['Example option']}]});
  const noticeAfterRerender = surveyActions().querySelector('[role="status"]').textContent;
  const labelAfterRerender = rememberLabel();
  chip.textContent = 'Different option';
  readForm(savedSurvey);
  const rememberedChips = [capturedChips?.value, capturedChips?.verified, savedNotice, noticeAfterRerender,
    savedLabel, labelAfterRerender, rememberLabel(), surveyActions().querySelector('[role="status"]').textContent];
  const office = document.createElement('section');
  office.innerHTML = '<label for="fixture-office">Which of our offices would you prefer to work from?</label>'
    + '<div role="combobox" aria-expanded="false"><input id="fixture-office"></div>';
  application.append(office);
  const officeInput = office.querySelector('input');
  officeInput.addEventListener('keyup', event => {
    if (event.code === 'ArrowDown') openMenu(officeInput.parentElement, ['Austin, TX', 'Boston, MA'],
      value => showSelection(officeInput.parentElement, value));
  });
  const officeForm = readForm();
  const officeFields = officeForm.fields.filter(field => field.question === 'Which of our offices would you prefer to work from?');
  const officeField = officeFields[0];
  const officeCommand = {...inline, answers: [{id: officeField.id, signature: officeForm.signatures[officeField.id], remember: true}]};
  const officeChoices = await readForm({...officeCommand, mode: 'inspect-answer'});
  const officeAnswer = {...officeCommand.answers[0], choices: officeChoices.choices, value: 'Boston, MA'};
  const officeWrite = await readForm({...officeCommand, mode: 'write', answers: [officeAnswer]});
  readForm(officeCommand);
  readForm(officeCommand);
  const officePicker = [officeFields.length, officeField.choice_key, officeChoices.choices, officeWrite.outcomes[0].status,
    office.querySelectorAll('[data-offerpath-field-actions]').length];
  office.remove();
  const identity = document.createElement('div');
  identity.innerHTML = '<label for="identity-choice">Gender Identity</label><span><input id="identity-choice" role="combobox" aria-expanded="false"></span>';
  application.append(identity);
  const identityInput = identity.querySelector('input');
  const liveIdentityChoices = ['Option A', 'Option B', 'Decline'];
  identityInput.addEventListener('keyup', event => {
    if (event.code === 'ArrowDown') openMenu(identityInput, liveIdentityChoices, value => {
      const chip = document.createElement('span');
      chip.className = 'select__multi-value__label';
      chip.textContent = value;
      identityInput.parentElement.prepend(chip);
    });
    if (event.code === 'Escape') {
      document.getElementById(identityInput.getAttribute('aria-controls'))?.remove();
      identityInput.setAttribute('aria-expanded', 'false');
    }
  });
  const observedIdentity = readForm();
  const identityField = observedIdentity.fields.find(field => field.question === 'Gender Identity');
  const identityAnswer = {id: identityField.id, signature: observedIdentity.signatures[identityField.id]};
  const identityOptions = await readForm({...command, mode: 'inspect-answer', answers: [identityAnswer]});
  Object.assign(identityAnswer, {choices: identityOptions.choices, value: 'Option A', confirmedSelection: true});
  liveIdentityChoices.push('Another choice');
  const identityWrite = await readForm({...command, mode: 'write', answers: [identityAnswer]});
  const identityCheck = readForm({...command, mode: 'verify', answers: [identityAnswer]});
  const identityReplacement = await readForm({...command, mode: 'write', answers: [{...identityAnswer, value: 'Option B'}]});
  const identityPicker = [identityField.choice_key, identityOptions.choices, identityWrite.outcomes[0].status,
    identityCheck.outcomes[0].status, identityReplacement.outcomes[0].status];
  identity.remove();
  const extraPickerResults = [pickedFields.map(field => field.choice_key), schoolEditor, surveyEditor,
    pickerWrite.outcomes.map(row => row.status), pickerVerify.outcomes.map(row => row.status)];
  return {matches:matching.outcomes.filter(row => row.status === 'matched').length, dropdown:fields[6], remaining,
    payRange, clipped: !clippedDescription.description_complete && clippedDescription.description.length === 24_000,
    tracked, untouched,
    highlightCleared: why.getAnimations().length === 0 && question_123.getAnimations().length === 0,
    rankedFields, requiredBefore, progressFromValidation, extra: extraFields.outcomes.map(row => row.status), optional: comment.value,
    voluntaryWrite:voluntaryWrite.outcomes[0].status, voluntaryVerified:voluntaryVerified.outcomes[0].status,
    inspected, correction:correction.outcomes[0].status, correctionVerified:correctionVerified.outcomes[0].status,
    staleCorrection:staleCorrection.outcomes[0].status, resumeUpload,
    combo:combo.outcomes[0].status, comboVerified:comboVerified.outcomes[0].status,
    differingOptions:differingOptions.outcomes[0].status,
    locationWrite:locationWrite.outcomes[0].status, locationVerified:locationVerified.outcomes[0].status,
    countryWrite:countryWrite.outcomes[0].status, countryVerified:countryVerified.outcomes[0].status,
    canadianCountry:canadianCountry.outcomes[0].status, canadianPhone:canadianPhone.outcomes[0].status,
    phoneWrite:phoneWrite.outcomes[0].status, phoneVerified:verifiedPhone.outcomes[0].status, splitPhone, extraPickerResults, manualRead, inlineActions, rememberedChips, officePicker,
    educationMonth: [monthWrite.outcomes[0].status, monthVerified.outcomes[0].status], educationSearch, identityPicker,
    statuses:writing.outcomes.map(row => row.status), verification:checked.outcomes.map(row => row.status),
    location:document.getElementById('location').value, choice:tool.value, radio:yes.checked,
    nextAnswer:why.value, conditional:conditionalResult.outcomes[1].status === 'changed'
      && conditionalResult.outcomes[3].status === 'written',
    stale:caughtStale.changed && !caughtStale.outcomes.length, firstEvents:eventNames.slice(0,2), submitCount};
}
async function disabilityFixture() {
  const section = document.createElement('div');
  section.className = 'eeoc__container';
  section.innerHTML = '<div><h2>Voluntary Self-Identification of Disability</h2><p>Form CC-305</p></div>'
    + '<div class="eeoc__question__wrapper"><label for="disability_status">Disability Status</label>'
    + '<input id="disability_status" role="combobox" aria-expanded="false"></div>';
  application.append(section);
  const disability = section.querySelector('input');
  const wrapper = disability.parentElement;
  const selected = 'Yes, I have or have previously had a disability';
  const choices = [selected, 'No, I have never had a disability', 'I do not want to answer'];
  wrapper.addEventListener('keyup', event => {
    if (event.code === 'ArrowDown') openMenu(disability, choices, value => showSelection(wrapper, value));
  });
  const observed = readForm();
  const field = observed.fields.find(item => item.question === 'Disability Status');
  const command = {formKey:observed.formKey, url:observed.posting.url,
    answers:[{id:field.id, signature:observed.signatures[field.id], value:selected, choices, replaceCurrent:''}]};
  const live = await readForm({...command, mode:'inspect-answer'});
  const written = await readForm({...command, mode:'write'});
  const retained = readForm({...command, mode:'verify'});
  section.remove();
  return {choiceKey:field.choice_key, context:field.context, live, written:written.outcomes[0].status,
    retained:retained.outcomes[0].status};
}

async function hostedFixture(location, platform, detached = false) {
  const read = (${readForm.toString()});
  const fixture = document.createElement('section');
  const ashby = platform === 'ashby';
  fixture.innerHTML = ashby ? [
    '<h1>Fixture Engineer</h1><div class="ashby-application-form-container">',
    '<div class="ashby-application-form-field-entry"><label for="_systemfield_email">Email</label><input id="_systemfield_email" type="email" required></div>',
    '<div class="ashby-application-form-field-entry" data-field-path="_systemfield_resume"><label for="_systemfield_resume">Resume</label><input id="_systemfield_resume" type="file" hidden required></div>',
    '<div class="ashby-application-form-field-entry"><label class="_required_demo_1" for="question">Are you comfortable working onsite?</label>',
    '<div class="ashby-application-form-input-yesno"><button class="ashby-application-form-input-yesno-option" aria-pressed="false">Yes</button>',
    '<button class="ashby-application-form-input-yesno-option" aria-pressed="false">No</button><input type="checkbox" name="question" hidden></div></div>',
    '<button class="ashby-application-form-submit-button">Submit Application</button></div>',
  ].join('') : [
    '<div class="posting-headline"><h2>Fixture Engineer</h2></div><form id="application-form">',
    '<div class="application-question"><label><div class="application-label">Email</div><input name="email" type="email" required></label></div>',
    '<div class="application-question"><div class="application-label">Resume/CV✱</div><a class="visible-resume-upload"><span class="filename"></span>',
    '<input id="resume-upload-input" name="resume" type="file" hidden></a><span class="resume-upload-success" hidden>Success!</span></div>',
    '<div class="application-question"><div class="application-label">Which tools have you used?✱</div>',
    '<label><input name="tools" type="checkbox">Python</label><label><input name="tools" type="checkbox">SQL</label></div>',
    '<div class="application-question"><div class="application-label">Current location✱</div><div class="application-field">',
    '<input class="location-input" id="location-input" type="text" required><input id="selected-location" type="hidden">',
    '<div class="dropdown-results"></div></div></div>',
    '<button type="submit">Submit application</button></form>',
  ].join('');
  document.body.prepend(fixture);
  if (detached) {
    const panel = document.createElement('div');
    panel.id = 'form';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'job-application-form');
    const form = fixture.querySelector('.ashby-application-form-container');
    const submit = form.querySelector('.ashby-application-form-submit-button');
    fixture.append(panel);
    panel.append(form, submit);
    const duplicate = submit.cloneNode(true);
    panel.append(duplicate);
    if (read() !== null) throw new Error('Ambiguous detached Submit buttons must block discovery.');
    duplicate.remove();
    panel.removeAttribute('aria-labelledby');
    if (read() !== null) throw new Error('Detached Submit must belong to the Ashby application panel.');
    panel.setAttribute('aria-labelledby', 'job-application-form');
    const footer = document.createElement('footer');
    panel.append(footer);
    footer.append(submit);
    submit.setAttribute('aria-label', 'Submit Application');
    submit.className = '';
    submit.innerHTML = '<span aria-hidden="true">Send icon</span>';
    if (!read()) throw new Error('The nested accessible Ashby Submit was missed.');
    submit.className = 'ashby-application-form-submit-button';
    form.querySelector('#_systemfield_resume').removeAttribute('required');
    form.querySelector('label[for="_systemfield_resume"]').className = '_required_demo_1';
    const metadata = document.createElement('script');
    metadata.type = 'application/ld+json';
    panel.append(metadata);
    const posting = {'@type': 'JobPosting', title: 'Fixture Engineer',
      jobLocation: [{address: {addressCountry: 'US'}}]};
    metadata.textContent = JSON.stringify(posting);
    const scoped = read();
    if (scoped.posting.job_country !== 'US') throw new Error('Expected the posting country from structured job metadata.');
    posting.jobLocation.push({address: {addressCountry: 'CA'}});
    metadata.textContent = JSON.stringify(posting);
    if (read().posting.job_country) throw new Error('Multiple posting countries must leave country-relative rules unresolved.');
    const stale = await read({mode: 'write', url: scoped.posting.url, formKey: scoped.formKey, jobCountry: 'US',
      answers: [{id: 'f1', signature: scoped.signatures.f1, value: 'fixture@example.test'}]});
    if (!stale.changed || form.querySelector('#_systemfield_email').value) throw new Error('An answer must not be written after the posting scope changes.');
    posting.jobLocationType = 'TELECOMMUTE';
    posting.jobLocation = [{address: {addressCountry: 'US'}}];
    metadata.textContent = JSON.stringify(posting);
    if (read().posting.job_country) throw new Error('A remote posting without applicant location requirements has no verified country.');
    metadata.remove();
  }
  const initial = read();
  const upload = fixture.querySelector('input[type="file"]');
  const email = fixture.querySelector('input[type="email"]');
  const resume = initial.fields.find(field => field.type === 'file');
  const question = initial.fields.find(field => field.choices.length > 0);
  let changed = 0;
  upload.addEventListener('change', () => {
    changed++;
    const [file] = upload.files;
    if (ashby) {
      const item = document.createElement('div');
      item.className = 'ashby-application-form-input-file-item';
      item.innerHTML = '<span class="ashby-application-form-input-file-item-name"></span><button class="ashby-application-form-input-file-item-delete">Delete</button>';
      item.firstChild.textContent = file.name;
      upload.parentElement.append(item);
    } else {
      fixture.querySelector('.filename').textContent = file.name;
      fixture.querySelector('.resume-upload-success').hidden = false;
    }
  });
  const boolean = fixture.querySelector('.ashby-application-form-input-yesno-option');
  boolean?.addEventListener('click', () => boolean.setAttribute('aria-pressed', 'true'));
  const locationInput = fixture.querySelector('#location-input');
  locationInput?.addEventListener('keydown', () => {
    const results = fixture.querySelector('.dropdown-results');
    for (const name of ['Example City, New York, United States', 'Example City, Texas, USA']) {
      const option = document.createElement('div');
      option.className = 'dropdown-location';
      option.textContent = name;
      option.addEventListener('mousedown', () => {
        locationInput.value = name;
        fixture.querySelector('#selected-location').value = JSON.stringify({name});
        results.replaceChildren();
      });
      results.append(option);
    }
  }, {once:true});
  const command = {formKey: initial.formKey, url:initial.posting.url};
  const emailAddress = 'fixture@example.test';
  const answers = [{id:'f1', signature:initial.signatures.f1, value:emailAddress},
    {id:question.id, signature:initial.signatures[question.id], value:ashby ? 'Yes' : ['Python', 'SQL']}];
  if (locationInput) {
    const place = initial.fields.find(field => field.choice_key === 'lever-current-location');
    answers.push({id:place.id, signature:initial.signatures[place.id], value:'Example City, TX',
      lookup:{query:'Example City', match:['Example City, TX','Example City, Texas']}});
  }
  const before = read({...command, mode:'required'});
  await read({...command, mode:'write', answers});
  const checks = read({...command, mode:'verify', answers}).outcomes.map(row => row.status);
  const asset = {id:resume.id, signature:initial.signatures[resume.id], email:emailAddress, filename:'Approved.pdf',
    employer:initial.posting.employer, role:initial.posting.role, size:4, chunks:[btoa('%PDF')]};
  const attached = read({...command, mode:'resume-attach', answers:[asset]}).status;
  const retained = read({...command, mode:'resume-check', answers:[asset]}).status;
  const after = read({...command, mode:'required'});
  const submit = fixture.querySelector(ashby ? '.ashby-application-form-submit-button' : '[type="submit"]');
  let clicks = 0;
  submit.addEventListener('click', event => { event.preventDefault(); clicks++; });
  const submitCommand = {...command, answers:[Object.values(initial.signatures), answers, asset]};
  const ready = read({...submitCommand, mode:'validate-submit'}).ready;
  email.value = 'different@example.test';
  const stale = read({...submitCommand, mode:'submit'}).clicked;
  email.value = emailAddress;
  const notice = document.createElement('p');
  notice.textContent = 'By clicking Submit, I agree to the employer terms.';
  notice.setAttribute('role', 'alert');
  submit.before(notice);
  if (!read({...command, mode:'required'}).submitReady || !read({...submitCommand, mode:'validate-submit'}).ready) {
    throw new Error('An informational form alert must leave the application ready.');
  }
  submit.disabled = true;
  if (read({...submitCommand, mode:'submit'}).clicked !== false) throw new Error('A disabled Submit must block the click.');
  submit.disabled = false;
  const agreement = read({...submitCommand, mode:'submit'}).clicked;
  notice.textContent = 'Do not use AI tools to complete this application.';
  const restrictionDetected = read().automationRestricted;
  const restricted = read({...submitCommand, mode:'submit'}).clicked;
  const restrictedFill = await read({...command, mode:'write', answers});
  notice.remove();
  const dispatched = read({...submitCommand, mode:'submit'}).clicked;
  const summary = [initial.posting.role, initial.fields.map(field => field.question), before.remaining.length, checks,
    attached, retained, after.remaining, after.submitReady, changed, email.value,
    [ready, stale, agreement, restrictionDetected, restricted, restrictedFill.changed, dispatched, clicks]];
  if (ashby && !detached) {
    // Check with the complete reviewed form before adding another required field.
    submit.setAttribute('aria-hidden', 'true');
    const hiddenSubmit = read({...submitCommand, mode:'validate-submit'});
    submit.removeAttribute('aria-hidden');
    if (hiddenSubmit.ready || hiddenSubmit.clicked !== false || !hiddenSubmit.submitControlPending) {
      throw new Error('Submit validation must still require a visible Submit button.');
    }
    const location = document.createElement('div');
    location.className = 'ashby-application-form-field-entry';
    location.innerHTML = '<label for="ashby-location-fixture">Location</label>'
      + '<input id="ashby-location-fixture" role="combobox" aria-expanded="false" aria-controls="ashby-location-options" required>'
      + '<div id="ashby-location-options" role="listbox" hidden></div>';
    submit.before(location);
    const input = location.querySelector('input');
    const list = location.querySelector('[role="listbox"]');
    const observed = read();
    const field = observed.fields.find(item => item.question === 'Location');
    const value = 'Example City, Texas, United States';
    const answer = {id:field.id, signature:observed.signatures[field.id], value,
      lookup:{query:value, match:[value], exact:true}};
    const binding = {formKey:observed.formKey, url:observed.posting.url, answers:[answer]};
    input.value = value;
    const typed = read({...binding, mode:'manual-values'});
    input.value = '';
    const setLocationPopup = open => {
      input.setAttribute('aria-expanded', String(open));
      list.hidden = !open;
      if (open) {
        submit.setAttribute('aria-hidden', 'true');
        submit.setAttribute('data-aria-hidden', 'true');
      } else {
        submit.removeAttribute('aria-hidden');
        submit.removeAttribute('data-aria-hidden');
      }
    };
    input.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown') setLocationPopup(true);
      if (event.key === 'Escape') setLocationPopup(false);
    });
    input.addEventListener('input', () => {
      if (input.value !== value) return;
      setLocationPopup(true);
      const option = document.createElement('div');
      option.setAttribute('role', 'option');
      option.textContent = value;
      list.replaceChildren(option);
      option.addEventListener('click', () => {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.textContent = '×';
        location.append(clear);
        setLocationPopup(false);
      });
    });
    const filled = await read({...binding, mode:'write'});
    if (!location.querySelector('button')) throw new Error('Ashby location not selected: ' + filled.outcomes[0]?.status);
    const selected = read({...binding, mode:'manual-values'}).edits[0];
    read({...binding, mode:'page-edit-actions', jobId:'ashby', revision:'location',
      answers:[{id:field.id, signature:answer.signature, remember:true}]});
    const remember = location.nextElementSibling.shadowRoot.querySelector('button');
    summary.push([field.choice_key, typed.edits.length, filled.outcomes[0].status, selected?.value,
      selected?.verified, remember.disabled]);
    input.value = '';
    const label = location.querySelector('label');
    input.addEventListener('keydown', () => { label.textContent = 'Different location question'; }, {once: true});
    const changedLocation = await read({...binding, mode:'write'});
    if (changedLocation.outcomes[0]?.status !== 'changed' || input.value) {
      throw new Error('A location question that changes while the picker opens must block the write.');
    }
    location.dataset.fieldPath = '_systemfield_location';
    location.querySelector('label').textContent = 'From which country will you work?';
    location.querySelector('button').remove();
    input.className = 'ashby-application-form-input-autocomplete';
    input.removeAttribute('aria-controls');
    input.value = 'United States';
    const workForm = read();
    const workField = workForm.fields.find(item => item.question === 'From which country will you work?');
    const workActions = [{id:workField.id, signature:workForm.signatures[workField.id], remember:true}];
    const captureWorkLocation = () => read({...binding, mode:'manual-values', answers:workActions}).edits;
    if (workField.choice_key !== 'ashby-current-location' || captureWorkLocation().length) {
      throw new Error('Ashby work location must recognize the picker and reject uncommitted text.');
    }
    input.setAttribute('value', 'United States');
    const workAnswer = captureWorkLocation()[0];
    if (workAnswer?.value !== 'United States' || !workAnswer.verified) throw new Error('Ashby must capture a committed country.');
    location.dataset.fieldPath = 'residence-region';
    location.querySelector('label').textContent = 'Which state, province, or region do you currently live in?';
    input.value = value;
    const regionForm = read();
    const region = regionForm.fields.find(item => item.question.includes('state, province, or region'));
    const resume = regionForm.fields.find(item => item.type === 'file');
    const regionAction = {id: region.id, signature: regionForm.signatures[region.id], remember: true};
    const captureRegion = () => read({...binding, mode: 'manual-values', answers: [regionAction]}).edits;
    if (region.choice_key !== 'ashby-current-location' || captureRegion().length) {
      throw new Error('The Ashby residence picker must be recognized and reject text typed without a selection.');
    }
    input.setAttribute('value', value);
    if (captureRegion()[0]?.value !== value || !captureRegion()[0]?.verified) {
      throw new Error('The Ashby residence picker must capture the selected suggestion.');
    }
    const regionActions = read({...binding, mode: 'page-edit-actions', jobId: 'ashby', revision: 'region',
      answers: [regionAction, {id: resume.id, signature: regionForm.signatures[resume.id], remember: false}]});
    const regionButton = location.nextElementSibling?.shadowRoot?.querySelector('button');
    if (regionActions.shown !== 1 || regionButton?.textContent !== 'Remember' || regionButton.disabled) {
      throw new Error('Remember must be actionable for the region selection, with no disabled button on the résumé.');
    }
    const screening = document.createElement('div');
    screening.dataset.fieldPath = 'work-auth';
    const question = 'Are you currently authorized to work in the United States on a full-time basis without the need for sponsorship now or in the future?';
    screening.innerHTML = '<fieldset class="ashby-application-form-input-radio-group">'
      + '<label class="ashby-application-form-question-title _required_fixture" for="work-auth">' + question + '</label>'
      + '<div><span><input type="radio" id="work-auth-yes" name="work-auth" checked></span><label for="work-auth-yes">Yes</label></div>'
      + '<div><span><input type="radio" id="work-auth-no" name="work-auth"></span><label for="work-auth-no">No - I would need sponsorship</label></div></fieldset>';
    submit.before(screening);
    const live = read();
    const screeningField = live.fields.find(item => item.question === question);
    const expectedChoices = ['Yes', 'No - I would need sponsorship'];
    if (!screeningField?.required || screeningField.type !== 'radio' || screeningField.unsupported
        || JSON.stringify(screeningField.choices) !== JSON.stringify(expectedChoices)) {
      throw new Error('Ashby radio groups must capture the separate question label and both choices.');
    }
    const action = [{id:screeningField.id, signature:live.signatures[screeningField.id], remember:true}];
    const captured = read({...command, mode:'manual-values', answers:action}).edits[0];
    read({...command, mode:'page-edit-actions', jobId:'ashby', revision:'screening', answers:action});
    const rememberRadio = screening.querySelector('[data-offerpath-field-actions]')?.shadowRoot.querySelector('button');
    if (captured?.value !== 'Yes' || !captured.verified || rememberRadio?.disabled !== false) {
      throw new Error('Remember must be available for the verified Ashby work authorization selection.');
    }
  }
  if (detached) {
    const form = fixture.querySelector('.ashby-application-form-container');
    const choiceGroup = (id, type, question, choices, selected) => {
      const group = document.createElement('fieldset');
      group.className = 'ashby-application-form-input-' + type + '-group';
      group.innerHTML = '<label class="ashby-application-form-question-title" for="' + id + '">' + question + '</label>'
        + choices.map((choice, index) => {
          const option = id + '-' + index;
          return '<div style="display:flex"><span style="width:24px"><input type="' + type + '" id="' + option
            + '" name="' + (type === 'checkbox' ? option : id) + '"' + (selected.includes(index) ? ' checked' : '')
            + '></span><label for="' + option + '">' + choice + '</label></div>';
        }).join('');
      return group;
    };
    const discovery = choiceGroup('source', 'checkbox', 'How did you hear about us?', ['Company Website', 'LinkedIn', 'Other'], [0, 1]);
    const survey = document.createElement('div');
    survey.className = 'ashby-application-form-container';
    survey.innerHTML = '<section class="ashby-application-form-section-container">'
      + '<h2 class="ashby-application-form-section-header-title">Diversity Survey</h2></section>';
    const gender = choiceGroup('gender', 'radio', 'What is your gender identity?', ['Female', 'Male', 'Other'], [1]);
    const ethnicity = choiceGroup('ethnicity', 'checkbox',
      'Which ethnicity(ies) do you identify with? Please select all that apply.', ['Asian', 'White', 'Decline to specify'], [0]);
    const disability = choiceGroup('disability', 'radio', 'Do you have a disability?', ['Yes', 'No', ''], [1]);
    const communitiesQuestion = 'Which of the following communities do you belong to? Please select all that apply.';
    const communities = choiceGroup('communities', 'checkbox', communitiesQuestion, ['Parent', 'I prefer not to answer'], [1]);
    const careerQuestion = 'What best describes your experience operating high-scale production systems?';
    const role = choiceGroup('production', 'radio', careerQuestion, ['Moderate scale', 'High throughput'], [1]);
    role.querySelector('.ashby-application-form-question-title').classList.add('_required_fixture');
    const eeo = document.createElement('div');
    eeo.className = 'ashby-application-form-container';
    const raceWrapper = document.createElement('div');
    raceWrapper.dataset.fieldPath = '_systemfield_eeoc_race';
    const race = choiceGroup('race', 'radio', 'Race', ['Example label', 'Decline to self-identify'], [1]);
    const guidance = document.createElement('p');
    guidance.className = 'ashby-application-form-question-description';
    guidance.textContent = 'Lengthy employer definitions. '.repeat(50);
    race.append(guidance);
    raceWrapper.append(race);
    eeo.append(raceWrapper);
    survey.firstElementChild.append(gender, ethnicity, disability, communities);
    const surveyWrapper = document.createElement('div');
    surveyWrapper.className = 'ashby-survey-form-container';
    surveyWrapper.append(survey, eeo);
    form.append(discovery, role);
    form.after(surveyWrapper);
    const inventory = read();
    const expected = [
      [discovery, 'How did you hear about us?', ['Company Website', 'LinkedIn', 'Other'], ['Company Website', 'LinkedIn'], 'ashby-discovery-checkboxes'],
      [gender, 'What is your gender identity?', ['Female', 'Male', 'Other'], 'Male', 'optional-survey'],
      [ethnicity, 'Which ethnicity(ies) do you identify with? Please select all that apply.',
        ['Asian', 'White', 'Decline to specify'], ['Asian'], 'optional-survey'],
      [disability, 'Do you have a disability?', ['Yes', 'No'], 'No', 'optional-survey'],
      [communities, communitiesQuestion, ['Parent', 'I prefer not to answer'], ['I prefer not to answer'], 'optional-survey'],
      [race, 'Race', ['Example label', 'Decline to self-identify'], 'Decline to self-identify', 'ashby-eeo-survey'],
      [role, careerQuestion, ['Moderate scale', 'High throughput'], 'High throughput', undefined, true]
    ];
    const actions = expected.map(([group, question, choices, value, key, required = false]) => {
      const field = inventory.fields.find(item => item.question === question);
      if (!field || field.required !== required || field.unsupported || field.choice_key !== key
          || Boolean(field.multiple) !== Array.isArray(value) || JSON.stringify(field.choices) !== JSON.stringify(choices)) {
        throw new Error('Incorrect Ashby group inventory for ' + question);
      }
      return {id: field.id, signature: inventory.signatures[field.id], remember: true};
    });
    if (inventory.fields.length !== initial.fields.length + expected.length) throw new Error('An Ashby option was parsed as a question.');
    const capture = () => read({...command, mode: 'manual-values', answers: actions}).edits;
    const edits = capture();
    read({...command, mode: 'page-edit-actions', jobId: 'ashby', revision: 'survey', answers: actions});
    expected.forEach(([group, question, , value], index) => {
      if (!edits[index]?.verified || JSON.stringify(edits[index].value) !== JSON.stringify(value)
          || group.querySelector('[data-offerpath-field-actions]')
          || group.nextElementSibling?.shadowRoot?.querySelector('button')?.disabled !== false) {
        throw new Error('Expected one usable Remember action after the Ashby question ' + question);
      }
    });
    disability.querySelector('input:last-of-type#disability-2').checked = true;
    if (capture().some(edit => edit.id === actions[3].id)) throw new Error('Unlabeled Ashby options must not produce an answer.');
    read({...command, mode: 'page-edit-actions', answers: []});
    surveyWrapper.remove();
    discovery.remove();
    role.remove();
    const privacy = document.createElement('div');
    privacy.innerHTML = '<label><input type="checkbox" required>I acknowledge the <a href="https://employer.example/privacy">applicant privacy notice</a></label>'
      + '<fieldset><legend>Do you consent to processing your voiceprint?</legend>'
      + '<label><input type="radio" name="voiceprint" required>Yes</label><label><input type="radio" name="voiceprint">No</label></fieldset>';
    form.append(privacy);
    const inspected = read();
    const noticeField = inspected.fields.find(field => field.policy_url === 'https://employer.example/privacy');
    const voiceprint = inspected.fields.find(field => field.question.includes('voiceprint'));
    const policyAnswers = [
      {id: noticeField.id, signature: inspected.signatures[noticeField.id], value: 'checked', policy: 'privacy-acknowledgment'},
      {id: voiceprint.id, signature: inspected.signatures[voiceprint.id], value: 'No', policy: 'sensitive-decline'}
    ];
    await read({...command, mode:'write', answers:policyAnswers});
    const outcomes = read({...command, mode:'verify', answers:policyAnswers}).outcomes;
    if (outcomes.some(row => row.status !== 'retained')) throw new Error('Consent policy selections must be retained.');
    privacy.querySelector('a').href = 'https://employer.example/changed-privacy';
    const changed = read({...command, mode:'verify', answers:policyAnswers}).outcomes;
    if (changed[0].status !== 'changed') throw new Error('A changed privacy notice must invalidate its answer.');
  }
  if (ashby) {
    const field = document.createElement('div');
    field.className = 'ashby-application-form-field-entry';
    field.innerHTML = '<label for="long-prompt">Long question</label><textarea id="long-prompt" required></textarea>';
    fixture.querySelector('.ashby-application-form-container').append(field);
    const prompt = 'We work in small teams and value clear communication. '.repeat(35)
      + 'How would you structure your week to keep the team aligned?';
    field.querySelector('label').textContent = prompt;
    const scanned = read();
    const parsed = scanned.fields.find(row => row.question === prompt);
    if (!parsed || parsed.unsupported) throw new Error('Ashby must preserve and support the complete long prompt.');
    const filled = await read({mode: 'write', url: scanned.posting.url, formKey: scanned.formKey,
      answers: [{id: parsed.id, signature: scanned.signatures[parsed.id], value: 'I would plan my week with the team.'}]});
    if (filled.outcomes[0]?.status !== 'written') throw new Error('Ashby must fill a supported long-prompt textarea.');
    field.querySelector('label').textContent = 'A'.repeat(4097);
    const oversized = read().fields.find(row => row.question === 'A'.repeat(4096));
    if (!oversized?.unsupported) throw new Error('Prompts beyond the supported length must be held for review.');
  }
  fixture.remove();
  return summary;
}
function verifyNoticeOverride(location, expectedRestricted) {
  const read = (${readForm.toString()});
  return Boolean(read()?.automationRestricted) === expectedRestricted;
}
async function verifyAshbyReceipt(url) {
  const panel = document.createElement('section');
  panel.id = 'form';
  panel.setAttribute('role', 'tabpanel');
  document.body.append(panel);
  application.hidden = true;
  const reviewed = url + '?jr_id=fixture';
  const phrase = 'Thank you for applying to Abaka AI! We will follow up on your application shortly.';
  const scan = (location, waitMs = 0) => (${readConfirmation.toString()})(url, reviewed, waitMs);
  const insertReceipt = () => { panel.innerHTML = '<div><strong>Success</strong><p>' + phrase + '</p></div>'; };
  try {
    panel.innerHTML = '<button>Submit Application</button>';
    const waiting = scan({href: reviewed}, 1000);
    setTimeout(insertReceipt, 25);
    if (await waiting !== true) throw new Error('Ashby custom confirmation was missed after the form changed.');
    if (scan({href: reviewed}) !== true) throw new Error('Ashby custom confirmation was missed on a recheck.');
    if (scan({href: reviewed.replace('/fixture/', '/different-company/')}) === true) {
      throw new Error('The confirmation should belong to the original posting.');
    }
    panel.hidden = true;
    if (scan({href: reviewed}) === true) throw new Error('Hidden confirmation was accepted.');
    panel.hidden = false;
    panel.append(Object.assign(document.createElement('button'), {textContent: 'Submit Application'}));
    if (scan({href: reviewed}) === true) throw new Error('A form with a live Submit button was treated as submitted.');
    panel.innerHTML = '<div>Success Your application was successfully submitted. We’ll contact you if there are next steps.</div>';
    if (scan({href: reviewed}) !== true) throw new Error('Ashby standard confirmation regressed.');
    panel.innerHTML = "<div><strong>Success</strong><p>Your application was successfully submitted. We'll be in touch soon!</p></div>";
    if (scan({href: reviewed}) !== true) throw new Error('Ashby be-in-touch confirmation was missed.');
  } finally {
    application.hidden = false;
    panel.remove();
  }
}

function verifyConditionalSubmit() {
  const original = document.getElementById('application');
  const fixture = document.createElement('form');
  fixture.innerHTML = '<label>First name <input id="first_name" required value="Fixture"></label>'
    + '<label>Mailing address <input id="mailing" required value="1 Main St, Austin, TX 78701"></label>'
    + '<div hidden><label>Conditional follow-up <input class="conditional-answer" required></label></div>'
    + '<label>Optional identifier <input class="optional-answer" pattern="[a-z]+" value="INVALID"></label>'
    + '<button type="submit">Submit application</button>';
  original.hidden = true;
  document.body.append(fixture);
  let clicks = 0;
  let submitted = 0;
  const hidden = fixture.querySelector('.conditional-answer');
  fixture.querySelector('button').addEventListener('click', () => { clicks++; });
  fixture.addEventListener('submit', event => { event.preventDefault(); submitted++; });
  try {
    const preview = readForm();
    const binding = {url: preview.posting.url, formKey: preview.formKey, automaticSubmit: true};
    const command = {...binding, expectedRequiredSignatures: preview.fields.filter(field => field.required).map(field => preview.signatures[field.id]),
      answers: [Object.values(preview.signatures), []]};
    const required = readForm({...binding, mode: 'required'});
    if (required.remaining.length || !required.submitReady) throw new Error('An inactive native field blocked readiness.');
    if (!readForm({...command, mode: 'validate-submit'}).ready) throw new Error('An optional field blocked Auto preflight.');
    const mailing = preview.fields.find(f => /mailing address/i.test(f.question));
    const addressChecks = [{id: mailing.id, signature: preview.signatures[mailing.id], value: '1 Main St, Austin, TX 78701'}];
    if (!readForm({...command, addressChecks, mode: 'validate-submit'}).ready) throw Error('Address should match.');
    fixture.querySelector('#mailing').value = 'Wrong address';
    const conflict = readForm({...command, addressChecks, mode: 'validate-submit'});
    if (conflict.ready || !/address/.test(conflict.reason) || clicks) throw Error('Address conflict missed.');
    fixture.querySelector('#mailing').value = addressChecks[0].value;
    const rejected = readForm({...command, mode: 'submit'});
    if (!rejected.clicked || !/Conditional follow-up/.test(rejected.validationRejection) || submitted || clicks !== 1 || !hidden.required) {
      throw new Error('Auto must click once and report actual native validation without changing hidden controls.');
    }
    hidden.disabled = true;
    const extra = document.createElement('input');
    extra.setAttribute('aria-label', 'New optional question');
    fixture.prepend(extra);
    if (!readForm({...command, mode: 'submit'}).clicked || submitted !== 1) throw new Error('An added optional field blocked submission.');
    extra.required = true;
    if (readForm({...command, mode: 'submit'}).clicked || clicks !== 2) throw new Error('A new required field did not stop submission.');
  } finally {
    fixture.remove();
    original.hidden = false;
  }
}
async function verifyGreenhouseMultiSelectDiscovery() {
  // Greenhouse's "select all that apply" questions commit each pick as a chip, not a single rendered value, and
  // their combo id ends in "[]". One pick must still be read, written and counted as answering the question.
  const container = document.createElement('div');
  container.innerHTML = '<label for="question_19515534008[]">How did you hear about Seven Research?</label>'
    + '<div class="select__control"><div class="select__value-container select__value-container--is-multi">'
    + '<input id="question_19515534008[]" role="combobox" aria-expanded="false" aria-required="true"></div></div>';
  application.append(container);
  const input = container.querySelector('input');
  const choices = ['Online - Seven Research website or careers page', 'Referred by a Seven Research employee', 'Other'];
  container.addEventListener('keyup', event => {
    if (event.code !== 'ArrowDown') return;
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-controls', 'discovery-listbox');
    const list = document.createElement('div');
    list.id = 'discovery-listbox';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-multiselectable', 'true');
    for (const value of choices) {
      const option = document.createElement('div');
      option.setAttribute('role', 'option');
      option.textContent = value;
      option.onclick = () => {
        input.value = '';
        input.setAttribute('aria-expanded', 'false');
        list.remove();
        const chip = document.createElement('span');
        chip.className = 'select__multi-value__label';
        chip.textContent = value;
        input.parentElement.prepend(chip);
      };
      list.append(option);
    }
    input.parentElement.append(list);
  });
  try {
    const observed = readForm();
    const discovery = observed.fields.find(row => row.choice_key === 'question_19515534008[]');
    const command = {formKey: observed.formKey, url: observed.posting.url};
    if (!discovery || discovery.type !== 'text' || !discovery.unsupported || !discovery.required) {
      throw new Error('The bracketed multi-select combo was not recognised as a choice field.');
    }
    const inspected = await readForm({...command, mode: 'inspect-answer',
      answers: [{signature: observed.signatures[discovery.id]}]});
    if (!Array.isArray(inspected.choices) || inspected.choices.length !== choices.length) {
      throw new Error('The "select all that apply" options were not read.');
    }
    const answer = {id: discovery.id, signature: observed.signatures[discovery.id], value: choices[0], choices: inspected.choices};
    const written = await readForm({...command, mode: 'write', answers: [answer]});
    const checked = readForm({...command, mode: 'verify', answers: [answer]});
    if (written.outcomes[0]?.status !== 'written' || checked.outcomes[0]?.status !== 'retained') {
      throw new Error('A single pick on a "select all that apply" combo was not written and verified.');
    }
    const remaining = readForm({...command, mode: 'required'}).remaining;
    if (remaining.includes(discovery.question)) {
      throw new Error('A single chip selection was not recognised as answering the required question.');
    }
  } finally {
    container.remove();
  }
}

async function verifyGreenhouseRequiredCheckboxGroup() {
  // Greenhouse marks a "select all that apply" checkbox required on whichever sibling happens to be rendered
  // first, not on the one the applicant actually checks - checking a different sibling must still count.
  const container = document.createElement('div');
  container.innerHTML = '<fieldset><legend>How did you hear about this opportunity? (select all that apply)</legend>'
    + '<label><input name="source" type="checkbox" required>Company Website</label>'
    + '<label><input name="source" type="checkbox">LinkedIn</label></fieldset>';
  application.append(container);
  try {
    const observed = readForm();
    const source = observed.fields.find(row => row.question.startsWith('How did you hear about this opportunity'));
    if (!source?.multiple) throw new Error('The checkbox group was not recognised as a multi-select field.');
    const command = {formKey: observed.formKey, url: observed.posting.url};
    const answer = {id: source.id, signature: observed.signatures[source.id], value: ['LinkedIn']};
    const written = await readForm({...command, mode: 'write', answers: [answer]});
    const checked = readForm({...command, mode: 'verify', answers: [answer]});
    if (written.outcomes[0]?.status !== 'written' || checked.outcomes[0]?.status !== 'retained') {
      throw new Error('Checking a non-required sibling in a required checkbox group was not verified as retained.');
    }
    const remaining = readForm({...command, mode: 'required'}).remaining;
    if (remaining.includes(source.question)) {
      throw new Error('Checking a non-required sibling in a required checkbox group still counted as open.');
    }
  } finally {
    container.remove();
  }
}

async function verifyRequiredSingleOptions() {
  const container = document.createElement('div');
  container.innerHTML = '<label><input id="required-notice" type="checkbox" required aria-describedby="notice-explanation">Acknowledge/Confirm</label>'
    + '<p id="notice-explanation">Read the Personal Information Protection Notice.</p>'
    + '<label><input id="required-radio" type="radio" name="only-confirmation" required>Confirm the notice</label>'
    + '<label><input id="optional-notice" type="checkbox">Optional notice</label>';
  application.append(container);
  try {
    const observed = readForm();
    const answer = (observation, question, value) => {
      const field = observation.fields.find(row => row.question === question);
      return {id: field.id, signature: observation.signatures[field.id], value, policy: 'required-single-option'};
    };
    const command = {formKey: observed.formKey, url: observed.posting.url};
    const answers = [answer(observed, 'Acknowledge/Confirm', 'checked'), answer(observed, 'Confirm the notice', 'Confirm the notice')];
    const written = await readForm({...command, mode: 'write', answers});
    const checked = readForm({...command, mode: 'verify', answers});
    if (written.outcomes.length !== 2 || written.outcomes.some(row => row.status !== 'written')
        || checked.outcomes.some(row => row.status !== 'retained')) throw new Error('Required singleton selections were not retained');
    const optional = await readForm({...command, mode: 'write', answers: [answer(observed, 'Optional notice', 'checked')]});
    if (optional.outcomes[0]?.status !== 'unsupported') throw new Error('The required-option rule touched an optional checkbox');

    const radio = container.querySelector('#required-radio');
    radio.checked = false;
    const group = document.createElement('fieldset');
    group.innerHTML = '<legend>Notice preference</legend><label><input name="only-confirmation" type="radio">Decline</label>';
    group.append(radio.parentElement);
    container.append(group);
    const updated = readForm();
    const multiple = await readForm({mode: 'write', formKey: updated.formKey, url: updated.posting.url,
      answers: [answer(updated, 'Notice preference', 'Confirm the notice')]});
    if (multiple.outcomes[0]?.status !== 'unsupported' || radio.checked) throw new Error('A radio group gained a second option');
  } finally {
    container.remove();
  }
}

async function verifyRememberedRacePicker() {
  const container = document.createElement('div');
  container.innerHTML = '<label for="race">Please identify your race</label>'
    + '<input id="race" role="combobox" aria-expanded="false" aria-controls="race-menu">';
  application.append(container);
  const input = container.querySelector('input');
  const choices = ['Asian', 'White', 'Decline To Self Identify'];
  let liveChoices = choices;
  container.addEventListener('keyup', event => {
    if (event.code === 'ArrowDown') openMenu(input, liveChoices, value => showSelection(container, value));
  });
  try {
    const observed = readForm();
    const race = observed.fields.find(field => field.choice_key === 'race');
    const answer = {id: race.id, signature: observed.signatures[race.id], value: choices[0], choices};
    const command = {formKey: observed.formKey, url: observed.posting.url, answers: [answer]};
    const written = await readForm({...command, mode: 'write'});
    const checked = readForm({...command, mode: 'verify'});
    if (written.outcomes[0]?.status !== 'written' || checked.outcomes[0]?.status !== 'retained') {
      throw new Error('The saved choice was not selected and retained on the live form.');
    }
    container.querySelector('.select__single-value').remove();
    showSelection(container, choices[1]);
    const occupied = await readForm({...command, mode: 'write'});
    if (occupied.outcomes[0]?.status !== 'existing' || container.querySelector('.select__single-value').textContent !== choices[1]) {
      throw new Error('An existing answer must be left in place.');
    }
    container.querySelector('.select__single-value').remove();
    liveChoices = [...choices, 'Another choice'];
    const mismatch = await readForm({...command, mode: 'write'});
    if (mismatch.outcomes[0]?.status !== 'unsupported' || container.querySelector('.select__single-value')) {
      throw new Error('A changed set of offered choices must be held for review.');
    }
  } finally {
    container.remove();
  }
}
run().then(async value => {
  const notice = document.createElement('p');
  notice.textContent = 'Do not use AI tools to complete this application.';
  document.body.prepend(notice);
  if (!verifyNoticeOverride({href:'https://job-boards.greenhouse.io/chainguard/jobs/4733549006?source=fixture'}, false)
      || !verifyNoticeOverride({href:'https://boards.greenhouse.io/chainguard/jobs/4733549006/'}, false)
      || !verifyNoticeOverride({href:'https://job-boards.greenhouse.io/chainguard/jobs/4733549007'}, true)
      || !verifyNoticeOverride({href:'https://job-boards.greenhouse.io/another/jobs/4733549006'}, true)) {
    throw new Error('The notice override must match only the selected requisition.');
  }
  notice.remove();
  const id = 'b74f87bc-59ad-49cf-a6c5-9361e3bbb19b';
  value.disability = await disabilityFixture();
  value.ashby = await hostedFixture({href:'https://jobs.ashbyhq.com/fixture/' + id + '/application'}, 'ashby');
  value.ashbyDetached = await hostedFixture({href:'https://jobs.ashbyhq.com/fixture/' + id + '/application?jr_id=fixture'}, 'ashby', true);
  value.lever = await hostedFixture({href:'https://jobs.lever.co/fixture/' + id + '/apply'}, 'lever');
  await verifyAshbyReceipt('https://jobs.ashbyhq.com/fixture/' + id + '/application');
  verifyConditionalSubmit();
  await verifyRememberedRacePicker();
  await verifyGreenhouseMultiSelectDiscovery();
  await verifyGreenhouseRequiredCheckboxGroup();
  await verifyRequiredSingleOptions();
  report(value);
}).catch(error => report({error: error.stack || String(error)}));
</script>`);

const run = spawnSync(chrome, ['--headless', '--no-first-run', '--disable-background-networking',
  '--user-data-dir=' + join(dir, 'Chrome'), '--virtual-time-budget=18000', '--dump-dom', pathToFileURL(file).href],
{encoding: 'utf8', timeout: 20_000});
assert.equal(run.status, 0, run.error?.message || run.stderr);
const payload = run.stdout.match(/<output id="result">([^<]*)<\/output>/)?.[1];
assert.ok(payload, 'Chrome exited before the fixture reported a result. ' + run.stderr);
const result = JSON.parse(decodeURIComponent(payload));
assert.ifError(result.error);
assert.deepEqual(result.ashbyDetached, result.ashby.slice(0, -1));
delete result.ashbyDetached;
assert.deepEqual(result, {matches: 6, dropdown: {id: 'f7', question: 'Screening question', choices: [],
  context: 'For roles in the United States.', required: false, type: 'text', unsupported: true,
  max_length: null, choice_key: 'question_123'},
  combo:'written', comboVerified:'retained', differingOptions:'unsupported',
  payRange: true, clipped: true,
  tracked: [['why', true, true], ['question_123', true, true]], untouched: true, highlightCleared: true,
  locationWrite:'written', locationVerified:'retained', remaining:['Resume/CV', 'Available tomorrow?'],
  rankedFields: [['Screening response', true], ['Available tomorrow?', true], ['Cover Letter', false],
    ['Optional comment', false], ['Years of Python', false], ['Veteran Status', false]],
  requiredBefore: ['Resume/CV', 'Screening response', 'Available tomorrow?'],
  progressFromValidation: [['Resume/CV', 'Screening response', 'Available tomorrow?'], false, true],
  extra: ['written', 'written', 'written'], optional: 'Optional but supported',
  voluntaryWrite:'written', voluntaryVerified:'retained',
  inspected:{current:"I don't wish to answer", choices:["I don't wish to answer", 'I am not a protected veteran']},
  correction:'written', correctionVerified:'retained', staleCorrection:'existing',
  resumeUpload:['empty-attachment', 'applicant-mismatch', 'upload-started', 'upload-pending', 'retained',
    'existing-attachment', true, false, 0],
  countryWrite:'written', countryVerified:'retained', canadianCountry:'existing', canadianPhone:'unverified',
  phoneWrite:'unchanged', phoneVerified:'retained',
  splitPhone:['Country', 'Phone', '', true, false, 'written', 'retained', '2025550100'],
  extraPickerResults:[['education-school', 'education-degree', 'optional-survey'], {current:'', choices:[]},
    {current:'', choices:['Example option', 'Prefer not to answer']}, ['written', 'written'], ['retained', 'retained']],
  manualRead: ['Example University', true, 0, 'Manually entered'],
  inlineActions: [1, 1, 1, [['button', 'Apply to this job'], ['button', 'Remember']], '', true, false],
  rememberedChips: [['Example option'], true, 'Saved to SQLite', 'Saved to SQLite', 'Remembered', 'Remembered', 'Remember', ''],
  officePicker: [1, 'office-preference', ['Austin, TX', 'Boston, MA'], 'written', 1],
  educationMonth: ['written', 'retained'],
  educationSearch: ['written', 'retained', 'ambiguous-options', ''],
  identityPicker: ['identity-survey', ['Option A', 'Option B', 'Decline'], 'written', 'retained', 'existing'],
  statuses: ['written', 'written', 'existing', 'written', 'written', 'unsupported'],
  verification: ['retained', 'retained', 'unverified', 'retained', 'retained', 'unverified'],
  location: 'Existing answer', choice: 'js', radio: true, nextAnswer: '', conditional: true, stale: true,
  firstEvents: ['input', 'change'], submitCount: 0,
  disability: {choiceKey:'disability_status', context:'Voluntary Self-Identification of Disability (Form CC-305)',
    live:{current:'', choices:['Yes, I have or have previously had a disability', 'No, I have never had a disability', 'I do not want to answer']},
    written:'written', retained:'retained'},
  ashby: ['Fixture Engineer', ['Email', 'Resume/CV', 'Are you comfortable working onsite?'], 3, ['retained', 'retained'],
    'upload-started', 'retained', [], true, 1, 'fixture@example.test', [true, false, true, true, false, true, true, 2],
    ['ashby-current-location', 0, 'written', 'Example City, Texas, United States', true, false]],
  lever: ['Fixture Engineer', ['Email', 'Resume/CV', 'Which tools have you used?', 'Current location'], 4, ['retained', 'retained', 'retained'],
    'upload-started', 'retained', [], true, 1, 'fixture@example.test', [true, false, true, true, false, true, true, 2]]});
console.log('Chrome verified autofill without submitting, plus one scoped click after a passing submission guard.');
