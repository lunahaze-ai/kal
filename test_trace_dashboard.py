import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from dashboard import Dashboard
from pilot_store import PilotStore
import trace_view
import host
from draft_rules import DEFAULT_DRAFT_RULE


def seed(store, job_id='example'):
    started = int(time() * 1000)
    key = f'{job_id}:{started}'
    revision = 'rev-1'
    question = 'How do you use AI in your daily work?'
    answer = 'I use AI to prototype retrieval workflows and evaluate results.'
    store.save_queue([{'id': job_id, 'applicant': 'Synthetic Applicant', 'mode': 'auto',
                       'canonical': 'https://job-boards.greenhouse.io/fixture/jobs/123',
                       'startedAt': started, 'updatedAt': started + 1500, 'status': 'attention',
                       'preview': {'binding': {'revision': revision},
                                   'posting': {'employer': 'Fixture Company', 'role': 'AI Engineer'}},
                       'result': {'outcomes': [{'id': 'f1', 'status': 'retained', 'elapsedMs': 240}]}}])
    info = {'f1': {'id': 'f1', 'question': question, 'type': 'textarea', 'context': '',
                   'max_length': 400, 'choices': [], 'required': True}}
    batch = store.start_codex_batch(key, revision, 'draft', 'gpt-6-luna')
    store.finish_codex_batch(batch, 'drafted', 1400, {'model': 'gpt-6-luna', 'uncached': 12000,
                                                      'cached': 0, 'output': 400}, '0.0014')
    category = {'f1': {'category': 'OPEN_ENDED', 'field_key': 'ai_usage', 'classifier_confidence': .93,
                       'model_participated': True, 'model_batch_id': batch,
                       'draft_rule': {'source': 'default', 'instruction': 'Use a confirmed example.', 'applied': True},
                       'candidates': [{'source': 'sample:18', 'excerpt': 'Prototyped retrieval workflows.',
                                       'score': .87, 'match_type': 'evidence_match'}]}}
    answers = {'f1': {'status': 'draft', 'value': answer, 'evidence': ['sample:18']}}
    store.trace_preview(key, 'draft', revision, info, category, answers)
    store.record_prompt(key, {'prompt': 'Use the supplied synthetic evidence only.',
                              'batch_id': batch, 'elapsed_ms': 1400, 'cost_usd': '0.0014'})
    return key, trace_view.observations(store, key)[0]['key']


class TraceDashboardTests(unittest.TestCase):
    def test_page_edit_scan_keeps_the_earlier_drafting_outcome_visible(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, _ = seed(store, 'abcdef12-aaaa-bbbb-cccc-0123456789ab')
            field = trace_view.observations(store, attempt)[0]['extract']
            store.trace_preview(attempt, 'draft', 'rev-1', {}, {}, {'f1': {
                'status': 'unresolved', 'value': None, 'reason': 'Codex could not support an answer from the supplied evidence.'}})
            store.trace_preview(attempt, 'single', 'rev-2', {'f2': {**field, 'id': 'f2'}}, {'f2': {'route_tier': 2}},
                                {'f2': {'status': 'unresolved', 'value': None, 'reason': trace_view.PAGE_EDIT_SCAN}})
            row, = trace_view.observations(store, attempt)
            self.assertEqual(row['field_id'], 'f2')
            self.assertEqual(row['resolve']['reason'], 'Codex could not support an answer from the supplied evidence.')
            self.assertEqual(row['resolve']['carried_from_revision'], 'rev-1')
            page = trace_view.applications(store, [], {'id': attempt})
            self.assertIn('the later scan did not draft', page)

    def test_required_question_asterisk_uses_the_recorded_field_flag(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, selection = seed(store)
            extra = {'f2': {'question': 'Optional website', 'type': 'url', 'required': False},
                     'f3': {'question': 'Older question', 'type': 'text'}}
            store.trace_preview(attempt, 'draft', 'rev-1', extra, {}, {})
            page = trace_view.applications(store, [], {'id': attempt, 'field': selection})
            marker = '<span class="required-marker" role="img" aria-label="Required">*</span>'
            required = f'How do you use AI in your daily work?&nbsp;{marker}'
            self.assertIn(f'{required}</a>', page)
            self.assertIn(f'<h2>{required}</h2>', page)
            self.assertIn('Optional website</a>', page)
            self.assertIn('Older question</a>', page)
            questions = trace_view.questions_view(store, {})
            self.assertIn(f'{required}</a>', questions)
            self.assertEqual(questions.count(marker), 1)

    def test_latest_handoff_stays_on_the_same_applicant_and_posting(self):
        from threading import Lock

        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, _ = seed(store)
            original = store.load_queue()[0]
            newer = original['startedAt'] + 1000
            store.save_queue([
                {**original, 'id': 'retry', 'startedAt': newer, 'updatedAt': newer},
                {**original, 'id': 'other-job', 'startedAt': newer + 1, 'updatedAt': newer + 1,
                 'canonical': original['canonical'].replace('/123', '/124')},
                {**original, 'id': 'other-applicant', 'startedAt': newer + 2, 'updatedAt': newer + 2,
                 'applicant': 'Different Applicant'},
            ])
            dashboard = object.__new__(Dashboard)
            dashboard.store, dashboard.lock = store, Lock()
            dashboard.origin = 'http://127.0.0.1:12345'
            dashboard.handoffs, dashboard.sessions, dashboard.drafts = {}, {}, {}
            dashboard.open_url(attempt, latest=True)
            self.assertEqual(next(iter(dashboard.handoffs.values()))[1], f'/?id=retry%3A{newer}')

    def test_topic_rule_can_be_created_without_a_recorded_question(self):
        with TemporaryDirectory() as scratch:
            workspace = Path(scratch)
            store = PilotStore(workspace / 'pilot.sqlite3')
            attempt, selection = seed(store)
            dashboard = object.__new__(Dashboard)
            dashboard.store, dashboard.workspace = store, workspace
            html = dashboard.render({'view': 'rules', 'id': attempt, 'field': selection})
            self.assertIn('name="topic"', html)
            self.assertIn('Example question', html)
            self.assertIn('value="relocation"', html)
            draft = dashboard.rule_preview({'name': 'Synthetic Applicant', 'topic': 'relocation',
                                           'scope': 'topic', 'action': 'fixed_answer', 'value': 'yes'})
            self.assertEqual((draft['field_key'], draft['label'], draft['widget'], draft['value']),
                             ('relocation', '', 'topic', 'Yes'))
            with self.assertRaises(ValueError):
                dashboard.rule_preview({**draft, 'value': 'Probably'})
            office = dashboard.rule_preview({'name': 'Synthetic Applicant', 'topic': 'office_preference',
                                           'action': 'random_choice', 'topic_name': 'Relocation outside Texas',
                                           'exclusions': 'TX'})
            self.assertEqual((office['topic_title'], office['value']), ('Relocation outside Texas', 'TX'))
            self.assertEqual(dashboard.rule_preview(office), office)
            saved = store.save_rule(*(office[key] for key in ('name', 'field_key', 'label', 'widget', 'action', 'instruction', 'value')))
            editor = dashboard.render({'view': 'rules', 'edit': saved['rule_id']})
            self.assertIn('Relocation outside Texas', editor)
            self.assertIn('name="exclusions" maxlength="400" value="TX"', editor)

    def test_custom_topic_rule_is_described_in_the_applicants_own_words(self):
        with TemporaryDirectory() as scratch:
            workspace = Path(scratch)
            store = PilotStore(workspace / 'pilot.sqlite3')
            seed(store)
            dashboard = object.__new__(Dashboard)
            dashboard.store, dashboard.workspace = store, workspace
            new = dashboard.render({'view': 'rules', 'new': '1'})
            self.assertIn('value="__custom"', new)
            self.assertIn('name="phrases"', new)
            self.assertIn('name="custom_answer"', new)
            data = {'name': 'Synthetic Applicant', 'topic': '__custom', 'topic_label': 'Prior work on a specific thing',
                    'phrases': 'have you ever worked on this...\nHave you worked with * before', 'action': 'fixed_answer',
                    'custom_answer': 'No'}
            draft = dashboard.rule_preview(data)
            self.assertTrue(draft['field_key'].startswith('custom:'))
            self.assertEqual(draft['custom_topic'], ['Prior work on a specific thing',
                                                     ['have you ever worked on', 'have you worked with * before']])
            self.assertEqual((draft['value'], draft['widget'], draft['topic_title']), ('No', 'topic', 'Prior work on a specific thing'))
            for broken in ({'phrases': '  \n '}, {'topic_label': ''}, {'custom_answer': ''}, {'action': 'random_choice'}):
                with self.assertRaises(ValueError):
                    dashboard.rule_preview({**data, **broken})
            saved = store.save_rule(*(draft[key] for key in ('name', 'field_key', 'label', 'widget', 'action', 'instruction', 'value')),
                                    custom_topic=tuple(draft['custom_topic']))
            topic, = store.custom_topics('Synthetic Applicant')
            self.assertEqual((topic['label'], topic['action'], topic['value']), ('Prior work on a specific thing', 'fixed_answer', 'No'))
            rules = trace_view.rules_view(store)
            self.assertIn('Custom topic', rules)
            self.assertIn('Questions that contain: have you ever worked on', rules)
            editor = dashboard.render({'view': 'rules', 'edit': saved['rule_id']})
            self.assertIn('value="Prior work on a specific thing"', editor)
            self.assertIn('have you worked with * before</textarea>', editor)
            edit = dashboard.rule_preview({'edit': saved['rule_id'], 'version': '1', 'topic_label': 'Prior work',
                                           'phrases': 'have you ever worked on ...', 'action': 'skip'})
            self.assertEqual((edit['field_key'], edit['action']), (draft['field_key'], 'skip'))
            store.save_rule(*(edit[key] for key in ('name', 'field_key', 'label', 'widget', 'action', 'instruction', 'value')),
                            edit_id=saved['rule_id'], expected_version=1, custom_topic=tuple(edit['custom_topic']))
            topic, = store.custom_topics('Synthetic Applicant')
            self.assertEqual((topic['label'], topic['version'], topic['action']), ('Prior work', 2, 'skip'))
            self.assertEqual(store.custom_topics('Someone Else'), [])
            with self.assertRaises(ValueError):
                dashboard.rule_preview({**data, 'name': 'Synthetic Applicant', 'topic': 'custom:unknown'})

            # Unless one applicant is chosen, a rule is for every profile.
            shared = dashboard.rule_preview({key: value for key, value in data.items() if key != 'name'})
            self.assertEqual(shared['name'], '*')
            self.assertIn('<option value="*" selected>All profiles</option>', dashboard.render({'view': 'rules', 'new': '1'}))
            everyone = store.save_rule(*(shared[key] for key in
                                         ('name', 'field_key', 'label', 'widget', 'action', 'instruction', 'value')),
                                       custom_topic=tuple(shared['custom_topic']))
            self.assertEqual([row['applicant'] for row in store.custom_topics('Someone Else')], ['*'])
            self.assertEqual([row['applicant'] for row in store.custom_topics('Synthetic Applicant')],
                             ['Synthetic Applicant', '*'])
            self.assertIn('All profiles · Custom topic', trace_view.rules_view(store))

            # An existing rule can be limited to one applicant, and opened back up.
            for version, name, others in ((1, 'Synthetic Applicant', []), (2, '*', ['*'])):
                moved = dashboard.rule_preview({'edit': everyone['rule_id'], 'version': str(version), 'name': name,
                                                'topic_label': 'Moved', 'phrases': 'have you ever worked on ...',
                                                'action': 'fixed_answer', 'custom_answer': 'No'})
                store.save_rule(*(moved[key] for key in
                                  ('name', 'field_key', 'label', 'widget', 'action', 'instruction', 'value')),
                                edit_id=everyone['rule_id'], expected_version=version,
                                custom_topic=tuple(moved['custom_topic']))
                self.assertEqual([row['applicant'] for row in store.custom_topics('Someone Else')], others)
            self.assertIn('Applies to</dt><dd>All profiles → Synthetic Applicant', trace_view.rules_view(store))

            # An applicant's own rule wins over the one for all profiles.
            store.save_rule('*', 'relocation', '', 'topic', 'fixed_answer', '', 'Yes')
            own = store.save_rule('Synthetic Applicant', 'relocation', '', 'topic', 'fixed_answer', '', 'No')
            self.assertEqual([rule['value'] for rule in
                              store.matching_rules('Synthetic Applicant', 'relocation', 'relocate', 'radio')], ['No', 'Yes'])
            self.assertEqual([rule['value'] for rule in
                              store.matching_rules('Someone Else', 'relocation', 'relocate', 'radio')], ['Yes'])
            with self.assertRaisesRegex(ValueError, 'already has its own rule'):
                store.save_rule('*', 'relocation', '', 'topic', 'fixed_answer', '', 'No',
                                edit_id=own['rule_id'], expected_version=1)

    def test_remember_save_appears_in_trace_without_a_browser_queue_update(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            job_id = 'abcdef12-aaaa-bbbb-cccc-0123456789ab'
            attempt, selection = seed(store, job_id)
            field = {**trace_view.observations(store, attempt)[0]['extract'], 'unsupported': False}
            payload = {'applicant': 'Synthetic Applicant', 'trace_attempt': attempt, 'fields': [field],
                       'binding': {'request_id': job_id, 'document_id': 'doc', 'revision': 'rev-1', 'tab_id': 1, 'frame_id': 0},
                       'posting': {'url': 'https://job-boards.greenhouse.io/fixture/jobs/123',
                                   'employer': 'Fixture Company', 'role': 'Engineer', 'description': 'Fixture job.'}}
            for tier, name in ((1, 'SQLite'), (2, 'VectorDB')):
                store.trace_preview(attempt, 'draft', 'rev-1', {}, {'f1': {'route_tier': tier}}, {})
                value = f'Synthetic evidence for tier {tier}.'
                with patch.object(host.applicant_sources, 'resolve'):
                    saved = host.save_reviewed_answer({**payload, 'value': value}, Path(scratch), store)
                page = trace_view.applications(store, [], {'id': attempt, 'field': selection})
                for label in ('Answer storage', f'Saved to {name}', value, f'record={saved["memory_id"]}'):
                    self.assertIn(label, page)
            store.trace_preview(attempt, 'single', 'rev-2', {'f2': {**field, 'id': 'f2'}},
                                {'f2': {'route_tier': 2}}, {})
            row, = trace_view.observations(store, attempt)
            self.assertEqual(row['field_id'], 'f2')
            page = trace_view.applications(store, [], {'id': attempt})
            self.assertIn(f'record={saved["memory_id"]}', page)
            self.assertIn('embedding pending', page)
            version = trace_view.answer_embedding_version(field['question'] + '\n' + value)
            source = 'Answer memory ' + saved['memory_id']
            store.save_answer_embeddings(payload['applicant'], [(source, 'stale-vector-version', bytes(trace_view.DIMENSIONS * 4))])
            previous_version = store.dashboard_version()
            store.save_answer_embeddings(payload['applicant'], [(source, version, bytes(trace_view.DIMENSIONS * 4))])
            self.assertNotEqual(previous_version, store.dashboard_version())
            self.assertIn('Indexed for semantic retrieval', trace_view.applications(store, [], {'id': attempt}))

    def test_older_attempt_links_to_the_same_questions_newer_attempt(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            old, _ = seed(store)
            latest = store.load_queue()[0]
            newer_start = latest['startedAt'] + 1000
            latest.update(startedAt=newer_start, updatedAt=newer_start)
            store.save_queue([latest])
            newer = f'example:{newer_start}'
            field = trace_view.observations(store, old)[0]['extract']
            store.trace_preview(old, 'draft', 'rev-1', {}, {}, {'f1': {
                'status': 'unresolved', 'reason': 'No confirmed answer found. Codex drafting is off.'}})
            store.trace_preview(newer, 'single', 'rev-2', {'f1': field}, {
                'f1': {'model_participated': True}}, {'f1': {
                'status': 'unresolved', 'reason': 'Codex could not support an answer from the supplied evidence.'}})
            page = trace_view.applications(store, [], {'id': old})
            newer_question = trace_view.observations(store, newer)[0]['key']
            self.assertIn(trace_view.url(applicant='Synthetic Applicant', id=newer, field=newer_question), page)
            self.assertIn('Open latest attempt', page)
            self.assertIn('Codex drafting was off for this attempt.', page)

    def test_trace_shows_sqlite_match_scope_and_candidate_rejections(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, key = seed(store)
            store.trace_preview(attempt, 'draft', 'rev-1', {}, {'f1': {'sqlite_lookup': {
                'match': {'method': 'keyword', 'scope': 'applicant'},
                'rejected': {'scope': 1, 'choices': 2, 'authorization_wording': 1},
            }}}, {'f1': {'status': 'confirmed', 'value': 'No', 'evidence': ['Answer memory fixture']}})
            page = trace_view.applications(store, [], {'id': attempt, 'field': key})
            self.assertIn('SQLite keyword match · No · Applicant scope', page)
            self.assertIn('1 SQLite candidate outside this application’s scope', page)
            self.assertIn('2 SQLite candidates with incompatible choices', page)
            self.assertIn('1 SQLite candidate with different work-authorization conditions', page)

    def test_trace_reads_actual_stages_and_does_not_misattribute_batch_cost(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, key = seed(store)
            page = trace_view.applications(store, [], {'id': attempt, 'field': key})
            for text in ('Fixture Company – AI Engineer', 'Prototyped retrieval workflows.',
                         '<span>$0.0014</span><small class="metric-scope">per batch</small>',
                         'Verified on form', 'Use the supplied synthetic evidence only.', 'Define rule',
                         'Default draft instruction', 'Use a confirmed example.', 'Included in the Codex drafting batch.'):
                self.assertIn(text, page)
            store.review(attempt, 'rev-1', 'draft', 'f1', 'approved')
            self.assertEqual(trace_view.observations(store, attempt)[0]['review'], 'approved')
            self.assertEqual(store.attempts()[0]['status'], 'attention')
            store.trace_preview(attempt, 'draft', 'rev-1', {}, {}, {'f1': {'status': 'draft', 'value': 'Revised answer'}})
            self.assertIsNone(trace_view.observations(store, attempt)[0]['review'])

    def test_ollama_batch_renders_cause_counts_usage_and_legacy_fallback(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, key = seed(store)
            batch = store.start_codex_batch(attempt, 'rev-1', 'single', 'ollama:gemma4:26b')
            store.finish_codex_batch(batch, 'partial', 42093, {'model': 'ollama:gemma4:26b', 'output': 110}, None,
                                     failure_stage='stream_eof', failure_reason='Ollama’s response ended before completion.',
                                     counts={'requested': 3, 'complete': 2, 'eligible': 1, 'held': 1})
            old = store.start_codex_batch(attempt, 'rev-0', 'single', 'ollama:gemma4:26b')
            store.finish_codex_batch(old, 'partial', 100, None, None)
            row = trace_view.observations(store, attempt)[0]
            store.trace_preview(attempt, 'draft', row['revision'], {},
                                {row['field_id']: {**row['classify'], 'model_batch_id': batch}}, {})
            self.assertIn('Partial · 2 of 3 responses received', trace_view.applications(store, [], {'id': attempt, 'field': key}))
            report = trace_view.evaluations_view(store, Path(scratch))
            self.assertIn('1 eligible · 1 held', report)
            self.assertIn('Ollama’s response ended before completion.', report)
            self.assertIn('<td>110</td>', report)
            self.assertIn('Cause unavailable', report)

    def test_trace_and_evaluations_count_each_batch_once_even_when_prompt_is_replaced(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, key = seed(store)
            new_batch = store.start_codex_batch(attempt, 'rev-2', 'draft', 'gpt-6-luna')
            store.finish_codex_batch(new_batch, 'timeout', 4500, None, None)
            store.finish_codex_batch(new_batch, 'drafted', 1000, {}, '0.0070')
            store.record_prompt(attempt, {'batch_id': new_batch, 'prompt': 'This prompt belongs to another revision.'})
            page = trace_view.applications(store, [], {'id': attempt, 'field': key})
            self.assertIn('<span>$0.0014</span><small class="metric-scope">per batch</small>', page)
            self.assertIn('<small>Est. attempt cost</small><strong>$0.0014</strong>', page)
            self.assertIn('2 calls · $0.0014 estimated · 1/2 priced', page)
            self.assertIn('Timed out', page)
            self.assertNotIn('This prompt belongs to another revision.', page)
            report = trace_view.evaluations_view(store, Path(scratch))
            self.assertIn('Codex evaluation usage · 2 calls · $0.0014 estimated · 1/2 priced', report)

    def test_attempt_total_is_independent_of_the_selected_question(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, draft_key = seed(store)
            store.trace_preview(attempt, 'draft', 'rev-1',
                                {'f2': {'id': 'f2', 'question': 'What is your name?', 'type': 'text'}},
                                {'f2': {'route_tier': 1}},
                                {'f2': {'status': 'confirmed', 'value': 'Synthetic Applicant', 'evidence': ['Profile']}})
            local_key = next(row['key'] for row in trace_view.observations(store, attempt) if row['field_id'] == 'f2')
            second = store.start_codex_batch(attempt, 'rev-2', 'single', 'gpt-6-luna')
            store.finish_codex_batch(second, 'no_drafts', 400, None, '0.0006')
            for key in (draft_key, local_key):
                page = trace_view.applications(store, [], {'id': attempt, 'field': key})
                self.assertIn('<small>Est. attempt cost</small><strong>$0.0020</strong>', page)
                self.assertIn('<small>Attempt CLI time</small><strong>1.80 s</strong>', page)
                self.assertIn('<span>$0.00</span>', page)
                self.assertIn('<span>$0.0014</span><small class="metric-scope">per batch</small>', page)

    def test_attempt_with_a_recorded_call_and_missing_telemetry_shows_unavailable(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, key = seed(store)
            with store.transaction() as db:
                db.execute('DELETE FROM codex_batches WHERE attempt_id = ?', (attempt,))
            page = trace_view.applications(store, [], {'id': attempt, 'field': key})
            self.assertIn('<small>Est. attempt cost</small><strong>Unavailable</strong>', page)
            self.assertIn('Batch data missing', page)

    def test_usage_migration_recovers_saved_metadata_without_counting_browser_totals(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            old_time = '2000-01-01T00:00:00+00:00'
            details = {'prompt': 'Expired raw prompt', 'usage': {'model': 'gpt-6-luna', 'uncached': 12000,
                                                                'cached': 0, 'output': 400}, 'cost_usd': '0.0014'}
            with store.transaction() as db:
                db.execute("DELETE FROM imports WHERE name = 'codex_usage_v1'")
                db.execute('INSERT INTO prompt_traces VALUES (?, ?, ?)', ('older:1', json.dumps(details), old_time))
                db.execute('INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                           ('older:1', 'Synthetic Applicant', 'https://jobs.ashbyhq.com/sample/role/application',
                            1, 2, 'attention', 1, '', 7, '[]'))
            self.assertEqual(store.prompt('older:1'), {})
            batches = store.codex_batches('older:1')
            self.assertEqual(len(batches), 1)
            self.assertEqual(batches[0]['usage'], details['usage'])
            self.assertNotIn('prompt', batches[0])
            self.assertEqual(len(store.codex_batches()), 1)

    def test_empty_trace_uses_empty_state_without_sample_records(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            page = trace_view.applications(store, [], {})
            self.assertIn('No field traces yet', page)
            self.assertNotIn('Fixture Company', page)

    def test_trace_shows_the_run_setting_separately_from_the_workspace_setting(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, key = seed(store)
            row = trace_view.observations(store, attempt)[0]
            identity = row['field_id']
            store.trace_preview(attempt, row['phase'], row['revision'], {},
                                {identity: {**row['classify'], 'draft_basis_check_enabled': False}}, {})
            page = trace_view.applications(store, [], {'id': attempt, 'field': key})
            self.assertIn('Draft basis check <span class="badge green">Active</span>', page)
            self.assertIn('Draft basis check for this run <span class="badge amber">Disabled</span>', page)

    @unittest.skipUnless(os.environ.get('OFFERPATH_TEST_HTTP') == '1', 'Enable loopback test outside the sandbox.')
    def test_rules_toggle_draft_basis_check(self):
        with TemporaryDirectory() as scratch:
            workspace = Path(scratch)
            store = PilotStore(workspace / 'pilot.sqlite3')
            dashboard = Dashboard(workspace, store, None)
            self.addCleanup(dashboard.server.server_close)
            self.addCleanup(dashboard.server.shutdown)
            client = build_opener(ProxyHandler({}), HTTPCookieProcessor())
            with client.open(dashboard.open_url(), timeout=4):
                pass
            path = dashboard.origin + '/rules/draft-basis-check'
            for state, enabled, next_label in (('disabled', False, 'Activate basis check'), ('active', True, 'Disable basis check')):
                request = Request(path, data=urlencode({'state': state}).encode(), headers={'Origin': dashboard.origin})
                with client.open(request, timeout=4) as response:
                    page = response.read().decode()
                self.assertIn(next_label, page)
                self.assertIn(trace_view.draft_basis_status(enabled), page)
                self.assertEqual(PilotStore(store.path).draft_basis_check_enabled(), enabled)

    def test_failed_evidence_lookup_still_shows_tier_two(self):
        row = {'classify': {'category': 'DATES', 'field_key': 'start_date_month', 'retrieval': 'unavailable'},
               'extract': {'question': 'Start date month', 'type': 'text'}, 'key': 'month',
               'resolve': {'status': 'manual', 'reason': 'The month must be confirmed.'}}
        self.assertEqual(trace_view.trace_metrics(row, {})[0], 2)
        self.assertIn('Tier 2 could not load the local evidence model.', trace_view.trace_details(row, 'attempt', {}))
        self.assertIn('Codex drafting was skipped for this question.', trace_view.trace_details(row, 'attempt', {}))

    def test_page_edit_is_saved_beside_original_resolution(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, selection = seed(store)
            job = store.load_queue()[0]
            job['preview'] = {'binding': {'revision': 'rev-1'}, 'answers': [
                {'id': 'f1', 'status': 'manual-entry', 'editor': 'page', 'value': 'Written on the real page.',
                 'pageAction': 'remembered'}]}
            job['result'] = {'outcomes': [{'id': 'f1', 'status': 'retained'}]}
            store.save_queue([job])
            row, = trace_view.observations(store, attempt)
            self.assertEqual(row['edit']['value'], 'Written on the real page.')
            self.assertEqual(row['resolve']['status'], 'draft')
            html = trace_view.applications(store, [], {'id': attempt, 'field': selection})
            self.assertIn('Edited on page', html)
            self.assertIn('Applied and remembered from the application page.', html)
            self.assertIn('Original resolution', html)
            self.assertIn('Written on the real page.', html)
            self.assertEqual(store.rule_versions(), [])

    def test_trace_links_to_actual_memory_and_reports_embedding_status(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            attempt, selection = seed(store)
            applicant = 'Synthetic Applicant'
            question = 'How do you use AI in your daily work?'
            value = 'I use AI to check edge cases.'
            payload = {'field': {'question': question, 'choices': [], 'context': ''},
                       'answer': value, 'scope': 'applicant'}
            structured = store.remember_answer(applicant, 'structured', 'structured-key', 'applicant', payload, ['edge'])
            posting = store.remember_answer(applicant, 'structured', 'structured-key', 'posting',
                                            {**payload, 'scope': 'posting', 'tenant': 'example', 'requisition': '123'}, [])
            self.assertIn('Saved for this posting only', trace_view.memory_view(store, {'record': posting}))
            semantic = store.remember_answer(applicant, 'semantic', 'semantic-key', 'applicant', payload, [])
            job = store.load_queue()[0]
            answer = {'id': 'f1', 'status': 'manual-entry', 'editor': 'page', 'value': value, 'pageAction': 'remembered',
                      'memoryKind': 'semantic', 'memoryScope': 'applicant', 'memoryId': semantic}
            job['preview'] = {'binding': {'revision': 'rev-1'}, 'answers': [answer]}
            job['result'] = {'outcomes': [{'id': 'f1', 'status': 'retained'}]}
            store.save_queue([job])
            html = trace_view.applications(store, [], {'id': attempt, 'field': selection})
            self.assertIn('VectorDB', html)
            self.assertIn('embedding pending', html)
            self.assertIn(f'record={semantic}', html)
            self.assertIn('Verified on form', html)
            retrieval_step = html[html.index('<h3>Retrieved data</h3>'):html.index('<h3>Table match</h3>')]
            for text in ('Retrieved during this attempt', 'Prototyped retrieval workflows.',
                         'Saved to VectorDB after Remember', question, value,
                         'Saved question', 'Saved answer', 'Applicant scope', 'embedding pending'):
                self.assertIn(text, retrieval_step)
            self.assertLess(retrieval_step.index('Prototyped retrieval workflows.'),
                            retrieval_step.index('Saved to VectorDB after Remember'))
            version = trace_view.answer_embedding_version(question + '\n' + value)
            store.save_answer_embeddings(applicant, [('Answer memory ' + semantic, version, bytes(trace_view.DIMENSIONS * 4))])
            self.assertIn('Indexed for semantic retrieval', trace_view.memory_view(store, {'record': semantic}))
            self.assertIn('answer_embeddings', trace_view.memory_view(store, {'record': semantic}))
            structured_page = trace_view.memory_view(store, {'record': structured})
            for text in ('SQLite', 'answer_keywords', 'edge', value):
                self.assertIn(text, structured_page)
            vector_page = trace_view.memory_view(store, {'store': 'semantic', 'q': 'check edge'})
            self.assertIn('Indexed for semantic retrieval', vector_page)
            self.assertNotIn(structured, vector_page)
            self.assertIn('No saved answers match these filters.',
                          trace_view.memory_view(store, {'store': 'semantic', 'q': 'missing phrase'}))
            changed = {**payload, 'answer': 'I use it to draft test cases.'}
            self.assertEqual(store.remember_answer(applicant, 'semantic', 'semantic-key', 'applicant', changed, []), semantic)
            self.assertIn('embedding pending', trace_view.memory_view(store, {'record': semantic}))
            updated_trace = trace_view.applications(store, [], {'id': attempt, 'field': selection})
            self.assertIn('updated since this edit', updated_trace)
            self.assertIn('Current stored answer', updated_trace)
            self.assertIn(changed['answer'], updated_trace)

    def test_dashboard_version_changes_when_a_single_attempt_is_recorded(self):
        with TemporaryDirectory() as scratch:
            store = PilotStore(Path(scratch) / 'pilot.sqlite3')
            store.attempts()
            before = store.dashboard_version()
            store.save_queue([{'id': 'speed', 'applicant': 'Fixture', 'mode': 'single',
                               'canonical': 'https://job-boards.greenhouse.io/fixture/jobs/123',
                               'startedAt': 1764955000000, 'updatedAt': 1764955000200, 'status': 'reading'}])
            after = store.dashboard_version()
            self.assertNotEqual(before, after)
            self.assertEqual(store.attempts()[0]['attempt_id'], 'speed:1764955000000')
            self.assertEqual(after, store.dashboard_version())

    @unittest.skipUnless(os.environ.get('OFFERPATH_TEST_HTTP') == '1', 'Enable loopback test outside the sandbox.')
    def test_edit_default_instruction_without_recorded_questions(self):
        with TemporaryDirectory() as scratch:
            workspace = Path(scratch)
            store = PilotStore(workspace / 'pilot.sqlite3')
            dashboard = Dashboard(workspace, store, None)
            self.addCleanup(dashboard.server.server_close)
            self.addCleanup(dashboard.server.shutdown)
            client = build_opener(ProxyHandler({}), HTTPCookieProcessor())
            with client.open(dashboard.open_url(), timeout=4):
                pass
            with client.open(dashboard.origin + '/?view=rules&edit=default', timeout=4) as response:
                editor = response.read().decode()
                self.assertIn('Edit default draft instruction', editor)
                self.assertIn('name="version" value="0"', editor)
                self.assertIn('maxlength="2000"', editor)
                self.assertIn(trace_view.h(DEFAULT_DRAFT_RULE), editor)

            def post(path, data):
                request = Request(dashboard.origin + path, data=urlencode(data).encode(), headers={'Origin': dashboard.origin})
                with client.open(request, timeout=4) as response:
                    return response.read().decode()

            first = {'edit': 'default', 'version': '0', 'instruction': 'Use one concrete example.'}
            second = {**first, 'version': '1', 'instruction': 'Keep it under 60 words. ' * 25}
            second['instruction'] = second['instruction'].strip()
            for draft in (first, second):
                preview = post('/rules/preview', draft)
                self.assertIn('applies across the workspace', preview)
                version = int(draft['version']) + 1
                self.assertIn(f'Save new version (v{version})', preview)
                self.assertEqual(len(store.default_rule_versions()), version - 1)
                token = preview.split('name="draft" value="', 1)[1].split('"', 1)[0]
                saved = post('/rules/commit', {'draft': token})
                self.assertIn(draft['instruction'], saved)
                self.assertIn(f'Rule saved as version {version}.', saved)
            with self.assertRaises(HTTPError) as stale:
                post('/rules/preview', first)
            self.assertIn('The default instruction changed.', stale.exception.read().decode())
            self.assertEqual([(row['version'], row['instruction']) for row in store.default_rule_versions()],
                             [(2, second['instruction']), (1, first['instruction'])])
            self.assertEqual(store.rule_versions(), [])

    @unittest.skipUnless(os.environ.get('OFFERPATH_TEST_HTTP') == '1', 'Enable loopback test outside the sandbox.')
    def test_dashboard_http_review_rule_and_case(self):
        with TemporaryDirectory() as scratch:
            workspace = Path(scratch)
            store = PilotStore(workspace / 'pilot.sqlite3')
            attempt, key = seed(store)
            dashboard = Dashboard(workspace, store, None)
            self.addCleanup(dashboard.server.server_close)
            self.addCleanup(dashboard.server.shutdown)
            client = build_opener(ProxyHandler({}), HTTPCookieProcessor())
            with client.open(dashboard.open_url(attempt), timeout=4) as opened:
                self.assertTrue(opened.url.endswith(f'/?id={attempt.replace(":", "%3A")}'))
                self.assertIn('How do you use AI in your daily work?', opened.read().decode())
            with client.open(dashboard.origin + '/api/dashboard-version', timeout=4) as response:
                self.assertEqual(response.read().decode(), store.dashboard_version())
            with client.open(dashboard.origin + '/?view=rules', timeout=4) as response:
                rules = response.read().decode()
                self.assertIn('Default draft instruction', rules)
                self.assertIn(trace_view.h(DEFAULT_DRAFT_RULE), rules)
                self.assertIn('No custom rules saved yet.', rules)
                self.assertIn('New rule', rules)
            with client.open(dashboard.origin + '/?view=rules&new=1', timeout=4) as response:
                page = response.read().decode()
                self.assertIn('Synthetic Applicant', page)
                self.assertIn('Select a topic', page)
            target = urlencode({'view': 'rules', 'question': f'{attempt}/{key}'})
            with client.open(dashboard.origin + '/?' + target, timeout=4) as response:
                self.assertIn('Preview rule', response.read().decode())
            query = {'attempt': attempt, 'selection': key}

            def post(path, payload, origin=None):
                request = Request(dashboard.origin + path, data=urlencode(payload).encode(),
                                  headers={'Origin': origin or dashboard.origin})
                return client.open(request, timeout=4).read().decode()

            with self.assertRaises(HTTPError) as rejected:
                post('/trace/review', {**query, 'decision': 'approved'}, 'http://example.test')
            self.assertEqual(rejected.exception.code, 403)
            self.assertIn('Approved', post('/trace/review', {**query, 'decision': 'approved'}))
            self.assertIn('Rejected', post('/trace/review', {**query, 'decision': 'rejected'}))
            self.assertIn('Synthetic Applicant', post('/trace/test', {**query, 'expected': 'draft'}))
            self.assertIn('Passed', post('/evaluations/run', {'run': '1'}))
            preview = post('/rules/preview', {**query, 'action': 'fixed_answer', 'value': 'Use local evidence.'})
            token = preview.split('name="draft" value="', 1)[1].split('"', 1)[0]
            self.assertIn('v1', post('/rules/commit', {'draft': token}))
            self.assertEqual(store.rule_versions()[0]['value'], 'Use local evidence.')
            created = store.rule_versions()[0]
            with client.open(dashboard.origin + '/?view=rules&edit=' + created['rule_id'], timeout=4) as response:
                editor = response.read().decode()
                self.assertIn('name="version" value="1"', editor)
                self.assertIn('Use local evidence.', editor)
                self.assertIn('value="fixed_answer" selected', editor)
            edit = {'edit': created['rule_id'], 'version': '1', 'action': 'fixed_answer', 'value': 'Use one verified example.'}
            preview = post('/rules/preview', edit)
            self.assertIn('Save new version (v2)', preview)
            token = preview.split('name="draft" value="', 1)[1].split('"', 1)[0]
            saved_page = post('/rules/commit', {'draft': token})
            self.assertIn('v2', saved_page)
            self.assertIn('Use one verified example.', saved_page)
            self.assertIn('Edit rule', saved_page)
            self.assertEqual([(rule['rule_id'], rule['version']) for rule in store.rule_versions()],
                             [(created['rule_id'], 2), (created['rule_id'], 1)])
            with self.assertRaises(HTTPError) as stale:
                post('/rules/preview', edit)
            self.assertIn('This rule changed.', stale.exception.read().decode())
            preview = post('/rules/preview', {**query, 'action': 'compose', 'scope': 'topic',
                                             'instruction': 'Lead with one example.'})
            token = preview.split('name="draft" value="', 1)[1].split('"', 1)[0]
            rules = post('/rules/commit', {'draft': token})
            self.assertIn('ai_usage', rules)
            self.assertIn('Lead with one example.', rules)
            self.assertIn(trace_view.h(DEFAULT_DRAFT_RULE), rules)
            self.assertNotIn('No custom rules saved yet.', rules)
            saved = store.matching_rules('Synthetic Applicant', 'ai_usage', 'how do you validate ai assisted work', 'text')
            self.assertEqual(saved[0]['instruction'], 'Lead with one example.')
            preview = post('/rules/preview', {'name': 'Synthetic Applicant', 'topic': 'relocation',
                                             'scope': 'topic', 'action': 'fixed_answer', 'value': 'Yes'})
            self.assertIn('Relocation', preview)
            token = preview.split('name="draft" value="', 1)[1].split('"', 1)[0]
            self.assertIn('Relocation', post('/rules/commit', {'draft': token}))
            relocation = store.matching_rules('Synthetic Applicant', 'relocation', 'would you be willing to relocate', 'radio')
            self.assertEqual(relocation[0]['value'], 'Yes')
            questions = client.open(dashboard.origin + '/?view=questions&q=daily', timeout=4).read().decode()
            self.assertIn('How do you use AI in your daily work?', questions)
            self.assertEqual(json.loads(store.cases()[0]['expected']), {'status': 'draft'})
