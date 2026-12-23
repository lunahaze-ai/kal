import assert from 'node:assert/strict';
import test from 'node:test';
import {canEditAnswer, canRememberAnswer, canonicalPostingUrl, fillableAnswers, formFieldProgress, prefilledFields, requestPreview} from './extension/form.mjs';

const observation = {documentId: 'doc-a', frameId: 0, result: {
  posting: {url: 'https://job-boards.greenhouse.io/example/jobs/1', role: 'Engineer'},
  fields: [{id: 'f1', question: 'Why this role?'}],
}};

test('drafts retained for review are omitted from automatic form writes', () => {
  const preview = {fields: [{id: 'f1', type: 'textarea'}, {id: 'f2', type: 'textarea'}],
    observation: {signatures: {f1: 'first', f2: 'second'}},
    answers: [{id: 'f1', status: 'draft', value: 'Draft pending review.', review_required: true},
      {id: 'f2', status: 'draft', value: 'Eligible draft.'}]};
  assert.deepEqual(fillableAnswers(preview), [{id: 'f2', signature: 'second', value: 'Eligible draft.'}]);
});

test('a bound draft reaches the extension before the final reply', async () => {
  let finish;
  let received;
  const delivered = new Promise(resolve => { received = resolve; });
  const answer = {id: 'f1', value: 'I am interested in this role.', status: 'draft'};
  const run = requestPreview({requestId: 'a', applicant: 'Synthetic A', tabId: 1, observation,
    onAnswer: partial => received(partial.answers),
    send: (request, progress) => new Promise(resolve => {
      progress({binding: {...request.binding, document_id: 'other-tab'}, answer: {...answer, value: 'Wrong tab'}});
      progress({binding: request.binding, answer: {...answer, review_required: true, value: 'Held draft'}});
      progress({binding: request.binding, answer});
      finish = () => resolve({ok: true, binding: request.binding, answers: [answer]});
    }), reread: async () => observation});
  assert.deepEqual(await delivered, [answer]);
  finish();
  assert.deepEqual((await run).answers, [answer]);
});

test('preview sends the saved Ollama server and inference settings to the companion', async () => {
  const draftSettings = {provider: 'ollama', server: 'http://192.168.2.230:11440',
    model: 'gemma4:26b', options: {temperature: 0.2, num_ctx: 8192, num_predict: 256}};
  await requestPreview({requestId: 'ollama', applicant: 'Synthetic A', tabId: 1, observation,
    useCodex: true, draftSettings, reread: async () => observation, send: async request => {
      assert.equal(request.draft_provider, 'ollama');
      assert.equal(request.ollama_server, draftSettings.server);
      assert.equal(request.ollama_model, draftSettings.model);
      assert.deepEqual(request.ollama_options, draftSettings.options);
      return {ok: true, binding: request.binding, answers: [{id: 'f1', value: 'Synthetic reply'}]};
    }});
});

test('legal name corrections can be applied without saving a reusable answer', () => {
  const field = {question: 'Legal First Name', type: 'textarea'};
  assert.equal(canEditAnswer(field), true);
  assert.equal(canRememberAnswer(field), false);
  assert.equal(canRememberAnswer({...field, question: 'Legal Name'}), false);
  assert.equal(canRememberAnswer({...field, type: 'text', question: 'Preferred First Name'}), true);
  assert.equal(canRememberAnswer({...field, type: 'text', question: 'First Name'}), false);
  assert.equal(canRememberAnswer({...field, question: 'Which tools do you use?'}), true);
});

test('checks supported URL shape and exact host', () => {
  assert.equal(canonicalPostingUrl(observation.result.posting.url), observation.result.posting.url);
  assert.equal(canonicalPostingUrl('https://job-boards.greenhouse.io.example.test/example/jobs/1'), null);
  assert.equal(canonicalPostingUrl('https://klaviyo.com/careers/jobs/78618700003?gh_jid=78618700003'),
    'https://job-boards.greenhouse.io/klaviyo/jobs/78618700003');
  assert.equal(canonicalPostingUrl('https://klaviyo.com/careers/jobs/123?gh_jid=456'), null);
  assert.equal(canonicalPostingUrl('https://tower-research.com/open-positions/?gh_jid=123&gh_jid=456'), null);
  assert.equal(canonicalPostingUrl('https://tower-research.com.example.test/open-positions/?gh_jid=123'), null);
  assert.equal(canonicalPostingUrl('https://boards.greenhouse.io/example/jobs/2?src=test'),
    'https://job-boards.greenhouse.io/example/jobs/2');
});

test('resolves embedded Greenhouse links to the exact employer and requisition', () => {
  const embed = 'https://job-boards.greenhouse.io/embed/job_app';
  assert.equal(canonicalPostingUrl(`${embed}?for=whitewatermidstream&token=5316134007&jr_id=tracking`),
    'https://job-boards.greenhouse.io/whitewatermidstream/jobs/5316134007');
  assert.equal(canonicalPostingUrl(`${embed}?for=example&token=100&token=101`), null);
  assert.equal(canonicalPostingUrl(`${embed}?for=example&for=other&token=100`), null);
  assert.equal(canonicalPostingUrl(`${embed}?for=%2Fother&token=100`), null);
});

test('routes public Ashby and Lever listing links to their own hosted application', () => {
  const id = 'b74f87bc-59ad-49cf-a6c5-9361e3bbb19b';
  for (const [host, suffix] of [['jobs.ashbyhq.com', 'application'], ['jobs.lever.co', 'apply'], ['jobs.eu.lever.co', 'apply']]) {
    const base = `https://${host}/example.org/${id}`;
    assert.equal(canonicalPostingUrl(base), `${base}/${suffix}`);
    assert.equal(canonicalPostingUrl(`${base}/${suffix}?source=original`), `${base}/${suffix}`);
    assert.equal(canonicalPostingUrl(`${base}/other`), null);
    assert.equal(canonicalPostingUrl(`https://${host}.example.org/example/${id}`), null);
  }
});

test('out-of-order replies stay with their originating job', async () => {
  const replies = new Map();
  const send = request => new Promise(resolve => replies.set(request.binding.request_id, () => resolve({
    ok: true, binding: request.binding, answers: [{id: 'f1', value: request.binding.request_id}], model_calls: 1,
  })));
  const first = requestPreview({requestId: 'a', applicant: 'Synthetic A', tabId: 1, observation, send,
    reread: async () => observation});
  const secondObservation = {...observation, documentId: 'doc-b'};
  const second = requestPreview({requestId: 'b', applicant: 'Synthetic B', tabId: 2, observation: secondObservation, send,
    reread: async () => secondObservation});
  while (replies.size < 2) await new Promise(resolve => setImmediate(resolve));
  replies.get('b')();
  assert.equal((await second).answers[0].value, 'b');
  replies.get('a')();
  assert.equal((await first).answers[0].value, 'a');
});

test('rejects reply after same-document form changes', async () => {
  await assert.rejects(requestPreview({requestId: 'a', applicant: 'Synthetic A', tabId: 1, observation,
    send: async request => ({ok: true, binding: request.binding, answers: [{id: 'f1'}]}),
    reread: async () => ({...observation, result: {...observation.result, fields: [{id: 'f1', question: 'Changed'}]}}),
  }), /form changed/);
});

test('rejects replies from another tab even if field IDs agree', async () => {
  await assert.rejects(requestPreview({requestId: 'a', applicant: 'Synthetic A', tabId: 1, observation,
    send: async request => ({ok: true, binding: {...request.binding, tab_id: 2}, answers: [{id: 'f1'}]}),
    reread: async () => observation,
  }), /different request/);
});

test('sends canonical identity from an open embedded form', async () => {
  const embedded = {...observation, result: {...observation.result, posting: {
    ...observation.result.posting, url: 'https://job-boards.greenhouse.io/embed/job_app?for=example&token=1',
  }}};
  const result = await requestPreview({requestId: 'a', applicant: 'Synthetic A', tabId: 1, observation: embedded,
    send: async request => {
      assert.equal(request.posting.url, observation.result.posting.url);
      return {ok: true, binding: request.binding, answers: [{id: 'f1'}]};
    },
    reread: async () => embedded,
  });
  assert.equal(result.answers.length, 1);
});

test('limits form writes to supported, reviewed answers', () => {
  const fields = [{id: 'f1', type: 'text'}, {id: 'f2', type: 'file'}, {id: 'f3', type: 'checkbox'},
    {id: 'f4', type: 'text', unsupported: true}, {id: 'f5', type: 'radio'}, {id: 'f6', type: 'textarea'}];
  const answers = fields.map(({id}) => ({id, status: 'confirmed', value: 'Example'}));
  answers[4].status = 'unresolved';
  answers[5].status = 'draft';
  const observation = {signatures: Object.fromEntries(fields.map(field => [field.id, 'signature-' + field.id]))};
  assert.deepEqual(fillableAnswers({fields, answers, observation}), [
    {id: 'f1', signature: 'signature-f1', value: 'Example'}, {id: 'f6', signature: 'signature-f6', value: 'Example'},
  ]);
});
test('required and optional progress use the same live inventory as the open lists', () => {
  const fields = [{id: 'f1', question: 'Disappeared', required: true},
    {id: 'f2', question: 'Existing value', required: true}, {id: 'f3', question: 'Optional', required: false}];
  const progress = formFieldProgress({fields, observation: {signatures: {f1: 'old', f2: 'existing', f3: 'optional'}}},
    {signatures: ['existing', 'new', 'optional'], fieldStates: [
      {question: 'Existing value', required: true, done: true},
      {question: 'New required field', required: true, done: false},
      {question: 'Optional', required: false, done: true}], completed: ['f1', 'f3']});
  assert.deepEqual(progress.rows.map(row => [row.field.question, row.field.id, row.done]), [
    ['Existing value', 'f2', true], ['New required field', undefined, false], ['Optional', 'f3', true]]);
  assert.equal(progress.requiredMeasured, true);
  assert.equal(progress.optionalMeasured, true);
});

test('older progress snapshots reconcile required completion with live open labels', () => {
  const fields = Array.from({length: 12}, (_, index) => ({id: `f${index + 1}`, question: `Required ${index + 1}`, required: true}));
  fields.push({id: 'f13', question: 'Optional complete', required: false},
    {id: 'f14', question: 'Optional open', required: false});
  const progress = formFieldProgress({fields}, {completed: [...fields.slice(0, 8).map(row => row.id), 'f13'],
    remaining: ['Required 11', 'Required 12']});
  assert.equal(progress.rows.filter(row => row.field.required && row.done).length, 10);
  assert.deepEqual(progress.rows.filter(row => !row.done).map(row => row.field.question),
    ['Required 11', 'Required 12', 'Optional open']);
});


// A confirmed single checkbox is written whether or not it carries a policy tag; an unsupported one never is.
{
  const box = (id, required, unsupported = false) => ({id, type: 'checkbox', required, unsupported});
  const tick = (id, policy) => ({id, status: 'confirmed', value: 'checked', ...(policy && {policy})});
  assert.deepEqual(fillableAnswers({fields: [box('f1', true), box('f2', false), box('f3', true, true)],
    answers: [tick('f1', 'required-agreement'), tick('f2'), tick('f3')],
    observation: {signatures: {f1: 'a', f2: 'b', f3: 'c'}}}),
  [{id: 'f1', signature: 'a', value: 'checked', policy: 'required-agreement'},
   {id: 'f2', signature: 'b', value: 'checked'}]);
  // The user's own privacy rule ticks its box whether or not the form requires it.
  assert.deepEqual(fillableAnswers({fields: [box('f1', false)], answers: [tick('f1', 'rule-acknowledgment')],
    observation: {signatures: {f1: 'a'}}}),
  [{id: 'f1', signature: 'a', value: 'checked', policy: 'rule-acknowledgment'}]);
}

test('values already on the page are skipped, except the ones submission checks depend on', () => {
  const field = (id, question, type = 'text') => ({id, question, type, context: ''});
  const page = {signatures: {f1: 'a', f2: 'b', f3: 'c', f4: 'd', f5: 'e', f6: 'f'}, fields: [field('f1', 'First Name'),
    field('f2', 'Email'), field('f3', 'Resume/CV', 'file'), field('f4', 'I agree to the terms', 'checkbox'),
    field('f5', 'Why this role?', 'textarea'), field('f6', 'Phone')]};
  const filled = ['f1', 'f2', 'f3', 'f4', 'f5'];
  assert.deepEqual(prefilledFields(page, filled), ['f1', 'f5']);
  assert.deepEqual(prefilledFields(page, undefined), []);
  // A confirmed value written earlier in this run stays verified. A draft is not prepared twice.
  const earlier = {fields: page.fields, observation: page, answers: [{id: 'f1', status: 'confirmed', value: 'Alex'},
    {id: 'f5', status: 'draft', value: 'Because.'}]};
  assert.deepEqual(prefilledFields(page, filled, earlier), ['f5']);
});
