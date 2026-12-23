"""Server-rendered Answer Trace dashboard views."""

from collections import defaultdict
from datetime import datetime
from decimal import Decimal, InvalidOperation
from hashlib import sha256
from html import escape
import json
from urllib.parse import urlencode, urlsplit

from application_decisions import decision_scope
from answer_memory import REGISTRY
from classification import OFFICE_PREFERENCE, WORK_ARRANGEMENT_TOPICS, normalize
from draft_rules import ALL_PROFILES, CUSTOM_TOPIC, DEFAULT_DRAFT_RULE, DEFAULT_DRAFT_RULE_MAX_LENGTH, rule_topics
from retrieval import DIMENSIONS, MODEL, answer_embedding_version

# The reason host.py records when a page-edit scan rebinds the form without drafting.
PAGE_EDIT_SCAN = "Page edits were scanned without requesting new drafts."


def _requested_provider(requested_model):
    """The drafting provider's display name from host.py's "claude:<model>"/"ollama:<model>"/plain-Codex label."""
    requested_model = requested_model or ""
    if requested_model.startswith("claude:"):
        return "Claude"
    if requested_model.startswith("ollama:"):
        return "Ollama"
    return "Codex"


LABELS = {"confirmed": "Confirmed", "draft": "Needs review", "attachment": "Attachment",
          "unresolved": "Unresolved", "manual": "Needs attention", "skipped": "Skipped",
          "approved": "Approved", "rejected": "Rejected", "retained": "Verified on form",
          "no-matching-option": "No matching option", "ambiguous-options": "Multiple options matched",
          "selection-not-retained": "Selection not retained",
          "page-edited": "Edited on page", "panel-edited": "Edited in panel", "cleared": "Cleared"}

ICONS = {
    "applications": '<rect x="3" y="7" width="18" height="14" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13a19 19 0 0 0 18 0M12 13v2"/>',
    "questions": '<path d="M6 3h12a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-7l-5 3v-3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM10 8a2 2 0 1 1 3 1.7c-.7.4-1 1-1 1.8M12 14v.1"/>',
    "rules": '<path d="m13 2-9 12h7l-1 8 10-12h-7z"/>',
    "evaluations": '<rect x="5" y="5" width="14" height="16" rx="2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="m9 14 2 2 4-4"/>',
    "applicants": '<circle cx="10" cy="7" r="3"/><path d="M4 20v-2a6 6 0 0 1 12 0v2M17 4a3.5 3.5 0 0 1 0 7m2 2a5 5 0 0 1 2 4v3"/>',
    "chevron": '<path d="m9 6 6 6-6 6"/>',
    "person": '<circle cx="12" cy="7" r="3.5"/><path d="M5 20v-1a7 7 0 0 1 14 0v1"/>',
    "tier": '<path d="m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"/>',
    "retrieved": '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
    "table": '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 10v10"/>',
    "cost": '<circle cx="12" cy="12" r="9"/><path d="M15 8h-4a2 2 0 0 0 0 4h2a2 2 0 0 1 0 4H9m3-10v2m0 8v2"/>',
    "time": '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    "plus": '<path d="M5 12h14M12 5v14"/>',
}

NAVIGATION = (
    ("Workspace", (("applications", "Applications"), ("questions", "Questions"))),
    ("Management", (("rules", "Rules"), ("memory", "Answer Memory"), ("evaluations", "Evaluations"), ("applicants", "Applicants"))),
)


def icon(name):
    if name == "memory":
        name = "retrieved"
    return ('<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" '
            f'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{ICONS[name]}</svg>')


def h(value):
    return escape(str(value)) if value is not None else ""


def question_label(field):
    label = h(field['question'])
    if field.get('required') is True:
        return f'{label}&nbsp;<span class="required-marker" role="img" aria-label="Required">*</span>'
    return label


def url(**parts):
    return "/?" + h(urlencode({key: value for key, value in parts.items() if value}))


def field_key(row):
    return sha256(json.dumps([row["field_id"], row["revision"], row["phase"]]).encode()).hexdigest()[:24]


def observations(store, attempt):
    groups, verified, edits, receipts, latest = {}, {}, {}, {}, {}
    for row in store.trace_rows(attempt):
        key = row['revision'], row['phase'], row['field_id']
        if row['stage'] == 'verify':
            verified[(row['revision'], row['field_id'])] = json.loads(row['payload'])
            continue
        if row['stage'] == 'answer_edit':
            edits[(row['revision'], row['field_id'])] = json.loads(row['payload'])
            continue
        if row['stage'] == 'remember':
            receipts[(row['revision'], row['field_id'])] = json.loads(row['payload'])
            continue
        group = groups.setdefault(key, {**row, 'key': field_key(row)})
        group[row['stage']] = json.loads(row['payload'])
    reviews = store.reviews(attempt)
    remembered = {}
    identities, fields_by_revision = {}, defaultdict(set)
    for key, group in groups.items():
        if field := group.get('extract'):
            identity = (normalize(field['question']), field.get('choice_key') or field['type'], field.get('context', ''))
            identities[key] = identity
            fields_by_revision[(group['revision'], identity)].add(group['field_id'])
    repeated = {identity for (_, identity), field_ids in fields_by_revision.items() if len(field_ids) > 1}
    for key, group in groups.items():
        if key not in identities:
            continue
        identity = identities[key]
        identifier = (*identity, group['revision'], group['field_id']) if identity in repeated else identity
        slot = group['revision'], group['field_id']
        group['verify'] = verified.get(slot, {})
        group['edit'] = edits.get(slot)
        if slot in receipts:
            remembered[identifier] = receipts[slot]
        elif group['edit'] and group['edit'].get('memory_kind'):
            remembered[identifier] = group['edit']
        group['remember'] = remembered.get(identifier)
        group['review'] = reviews.get(key)
        earlier = latest.get(identifier)
        if (earlier and group.get('resolve', {}).get('reason') == PAGE_EDIT_SCAN
                and earlier.get('resolve', {}).get('reason') != PAGE_EDIT_SCAN):
            # A page-edit scan never drafts. Keep the earlier revision's drafting outcome visible.
            group['resolve'] = {**earlier['resolve'], 'carried_from_revision': earlier['revision']}
            if 'classify' in earlier:
                group['classify'] = earlier['classify']
        latest[identifier] = group
    return list(latest.values())


def badge(status):
    style = ('green' if status in {'approved', 'confirmed', 'retained', 'page-edited', 'panel-edited'} else 'red' if status == 'rejected'
             else 'amber' if status in {'draft', 'unresolved', 'manual', 'uncertain', 'attention', 'cleared', 'unverified',
                                       'no-matching-option', 'ambiguous-options', 'selection-not-retained'} else 'neutral')
    return f'<span class="badge {style}">{h(LABELS.get(status, status.replace("_", " ").capitalize()))}</span>'


def display_status(row):
    if edit := row.get('edit'):
        return f'{edit["editor"]}-edited' if edit['outcome'] == 'retained' else edit['outcome']
    status = row.get('verify', {}).get('status')
    if row.get('resolve', {}).get('lookup') and status in {'no-matching-option', 'ambiguous-options', 'selection-not-retained'}:
        return status
    return row.get('review') or row.get('resolve', {}).get('status', 'unresolved')


def layout(content, view='applications', title='Answer Trace', subtitle='', message=''):
    nav = ''
    for group, links in NAVIGATION:
        nav += f'<div class="nav-group"><div class="nav-label">{group}</div>'
        for key, label in links:
            current = ' aria-current="page"' if key == view else ''
            nav += f'<a href="{url(view=key)}"{current}>{icon(key)}{label}</a>'
        nav += '</div>'
    sub = f'<p class="workspace-description">{h(subtitle)}</p>' if subtitle else ''
    return f'''<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>{h(title)} · OfferPath Bid</title>
<link rel="icon" href="/icons/auto-bid-48.png">
<link rel="stylesheet" href="/offerpath.css"><link rel="stylesheet" href="/dashboard.css">
<script src="/dashboard.js" defer></script></head>
<body><header class="dashboard-header"><a class="brand" href="/"><span class="brand-mark" aria-hidden="true"></span>
<strong>Offer<span>Path</span></strong><span class="bid">Bid</span></a>
<div class="breadcrumb"><span>Workspace</span>{icon('chevron')}<h1 id="page-title">{h(title)}</h1></div></header>
<aside class="sidebar"><nav aria-label="Bid workspace">{nav}</nav></aside>
<main aria-labelledby="page-title" tabindex="0">
<div class="workspace-frame">{sub}<div class="page-content">{message}{content}</div></div></main></body></html>'''


def job_label(attempt):
    if attempt.get('employer') and attempt.get('role'):
        return f"{attempt['employer']} – {attempt['role']}"
    if attempt.get('role'):
        return attempt['role']
    path = urlsplit(attempt['posting_url']).path.strip('/').split('/')
    return f'{path[0]} – Job {path[-1]}' if len(path) >= 3 else attempt['posting_url']


def duration(value):
    return f'{value / 1000:.2f} s' if type(value) is int else '—'


def quantity(count, noun):
    return f'{count} {noun if count == 1 else noun + "s"}'


def cost_amount(value):
    try:
        amount = Decimal(value)
        return amount if amount.is_finite() and amount >= 0 else None
    except (InvalidOperation, ValueError, TypeError):
        return None


def batch_cost(value):
    amount = cost_amount(value)
    if amount is None:
        return 'Unavailable'
    if 0 < amount < Decimal('0.0001'):
        return '$' + f'{amount:.8f}'.rstrip('0')
    return f'${amount:.4f}'


def usage_estimate(batches):
    priced = [amount for batch in batches if (amount := cost_amount(batch.get('cost_usd'))) is not None]
    return sum(priced) if priced else None, len(priced)


def ollama_batch_diagnostic(batch):
    parts = []
    counts = batch.get('counts', {})
    if 'requested' in counts:
        parts.append(f'{counts["complete"]} of {counts["requested"]} responses received')
        parts.append(f'{counts["eligible"]} eligible · {counts["held"]} held')
    if reason := batch.get('failure_reason'):
        parts.append(reason)
    elif batch.get('status') in {'partial', 'failed', 'timeout'}:
        parts.append('Cause unavailable')
    if done_reason := batch.get('done_reason'):
        parts.append(f'Stop reason {done_reason}')
    return ' · '.join(parts)


def codex_usage_panel(batches, title='Codex usage', legacy_prompt=None, usage_missing=False):
    total, priced = usage_estimate(batches)
    priced_label = f'{priced}/{len(batches)} priced'
    estimate = f'{batch_cost(total)} estimated' if total is not None else 'Estimate unavailable'
    summary = f'{title} · {quantity(len(batches), "call")} · {estimate} · {priced_label}' if batches else title
    rows = ''
    for batch in batches[:25]:
        usage = batch.get('usage') or {}
        tokens = [f'{usage[key]:,}' if type(usage.get(key)) is int else '—' for key in ('uncached', 'cached', 'output')]
        status = {'drafted': 'Drafted', 'partial': 'Partial', 'drafts_held': 'Drafts held for review', 'no_drafts': 'No drafts', 'failed': 'Failed', 'timeout': 'Timed out',
                  'usage_limit': 'Usage limit reached', 'unavailable': 'Provider unavailable',
                  'probe_complete': 'Probe completed'}.get(batch.get('status'))
        status = status or ('Recorded' if batch.get('finished_at') else 'No completion recorded')
        model = usage.get('model') or batch.get('requested_model') or 'Unknown'
        mode = {'draft': 'Auto', 'single': 'Single', 'probe': 'Diagnostic'}.get(batch.get('phase'), 'Historical')
        cells = ''.join(f'<td>{h(value)}</td>' for value in (*tokens, duration(batch.get('elapsed_ms')), batch_cost(batch.get('cost_usd'))))
        diagnostic = ollama_batch_diagnostic(batch) if model.startswith('ollama:') else batch.get('failure_reason')
        detail = f'<br><small class="muted">{h(diagnostic)}</small>' if diagnostic else ''
        rows += f'<tr><th scope="row">{h(model)}</th><td>{h(mode)}</td><td class="usage-result">{h(status)}{detail}</td>{cells}</tr>'
    table = ('<div class="scroller"><table><thead><tr><th>Model</th><th>Mode</th><th>Result</th><th>Uncached input</th>'
             '<th>Cached input</th><th>Output</th><th>CLI time</th><th>Estimated USD</th></tr></thead>'
             f'<tbody>{rows}</tbody></table></div>') if rows else (
                 '<p>Codex ran, but no batch data is available.</p>' if usage_missing else '<p>No recorded CLI batches.</p>')
    scope = '<p>Showing the latest 25 calls. Totals include all recorded calls.</p>' if len(batches) > 25 else ''
    legacy = ('<p>Recovered history contains the last saved batch per older attempt. Earlier usage may be missing.</p>'
              if any(batch['batch_id'].startswith('legacy:') for batch in batches) else '')
    prompt = (f'<details class="prompt"><summary>View last saved historical prompt</summary><pre>{h(legacy_prompt)}</pre></details>'
              if legacy_prompt else '')
    pricing = '<p>Estimates use configured token rates. Calls with missing usage or rates are excluded from the estimate.</p>' if batches else ''
    return f'<details class="panel usage"><summary>{h(summary)}</summary>{pricing}{legacy}{scope}{table}{prompt}</details>'


def trace_metrics(row, model):
    classification = row.get('classify', {})
    answer = row.get('resolve', {})
    source_ids = {item.get('source') for item in classification.get('candidates', [])}
    used_retrieval = bool(source_ids.intersection(answer.get('evidence', [])))
    tier = classification.get('route_tier')
    if tier is None and row.get('extract'):
        tier = (2 if used_retrieval or classification.get('resolved_tier') == 2 or classification.get('model_participated')
                or classification.get('retrieval') in {'ready', 'empty', 'unavailable', 'invalid_index', 'timed_out'}
                else 1)
    model_used = classification.get('model_participated') or answer.get('status') == 'draft'
    if model_used:
        cost, time = batch_cost(model.get('cost_usd')), duration(model.get('elapsed_ms'))
        cost = f'{cost} / batch' if cost != 'Unavailable' else cost
        time = f'{time} / batch' if time != '—' else time
    else:
        cost = '$0.00' if answer else '—'
        time = duration(row.get('verify', {}).get('elapsedMs'))
    match_count = len(answer.get('evidence', [])) if tier == 1 and answer.get('status') in {'confirmed', 'attachment'} else 0
    rule_count = int(bool(answer.get('rule_id') or classification.get('draft_rule', {}).get('applied')))
    return tier, cost, time, match_count, rule_count


def field_inputs(attempt, key):
    return f'<input type="hidden" name="attempt" value="{h(attempt)}"><input type="hidden" name="selection" value="{h(key)}">'


def draft_basis_status(enabled):
    label, color = ('Active', 'green') if enabled else ('Disabled', 'amber')
    return f'<span class="badge {color}">{label}</span>'


def answer_value(value):
    if isinstance(value, list):
        return ', '.join(map(str, value))
    return str(value) if value is not None else 'No answer recorded.'


def applications(store, people, params):
    attempts = store.attempts()
    names = sorted(set(people) | {row['applicant'] for row in attempts}, key=str.casefold)
    requested = next((row for row in attempts if row['attempt_id'] == params.get('id')), None)
    applicant = params.get('applicant') if 'applicant' in params else (requested or (attempts[0] if attempts else {})).get('applicant', '')
    filtered = [row for row in attempts if not applicant or row['applicant'] == applicant]
    attempt = requested if requested in filtered else next(iter(filtered), None)
    current = attempt['attempt_id'] if attempt else ''
    people_options = '<option value="">All applicants</option>' + ''.join(
        f'<option value="{h(name)}" {"selected" if name == applicant else ""}>{h(name)}</option>' for name in names)
    jobs = ''.join(f'<option value="{h(item["attempt_id"])}" {"selected" if item == attempt else ""}>'
                   f'{h(job_label(item))} · {h(datetime.fromtimestamp(item["started_ms"] / 1000).strftime("%b %d %H:%M"))}</option>'
                   for item in filtered)
    picker = f'''<form method="get" class="picker"><label>{icon('person')}Applicant
<select name="applicant" data-applicant>{people_options}</select></label>
<label>{icon('applications')}Job <select name="id" data-refresh>{jobs or '<option value="">No recorded attempts</option>'}</select></label>
<a class="quiet" href="{url(view='rules')}#draft-basis-check">Draft basis check {draft_basis_status(store.draft_basis_check_enabled())}</a>
<noscript><button>Show</button></noscript></form>'''
    records = observations(store, current) if current else []
    selected = next((row for row in records if row['key'] == params.get('field')), next(iter(records), None))
    newer = next((item for item in filtered if attempt and item['started_ms'] > attempt['started_ms']
                  and item['applicant'] == attempt['applicant'] and item['posting_url'] == attempt['posting_url']), None)
    attempt_notice = ''
    if newer:
        next_attempt = newer['attempt_id']
        next_question = next((row['key'] for row in observations(store, next_attempt)
                              if selected and row['extract']['question'] == selected['extract']['question']
                              and row['extract'].get('context') == selected['extract'].get('context')
                              and row['extract']['type'] == selected['extract']['type']), None)
        latest_link = url(applicant=applicant, id=next_attempt, field=next_question)
        attempt_notice = ('<p class="panel empty">You’re viewing an earlier attempt for this job. '
                          f'<a class="quiet" href="{latest_link}">Open latest attempt</a></p>')
    batches = store.codex_batches(current) if current else []
    batches_by_id = {batch['batch_id']: batch for batch in batches}
    prompt = store.prompt(current) if current else {}

    def model_for(row):
        batch_id = row.get('classify', {}).get('model_batch_id')
        batch = batches_by_id.get(batch_id, {})
        return {**batch, 'prompt': prompt.get('prompt')} if batch and prompt.get('batch_id') == batch_id else batch

    model = model_for(selected or {})
    tier, _, _, count, rules = trace_metrics(selected or {}, model)
    total, priced = usage_estimate(batches)
    times = [value for batch in batches if type(value := batch.get('elapsed_ms')) is int and value >= 0]
    usage_missing = bool(attempt and not batches and (attempt.get('model_calls') or any(
        row.get('classify', {}).get('model_participated') or row.get('resolve', {}).get('status') == 'draft' for row in records)))
    attempt_cost = batch_cost(total) if batches or usage_missing else '$0.00' if attempt else '—'
    cost_scope = (f'{priced}/{len(batches)} calls priced' if batches else
                  'Batch data missing' if usage_missing else 'No Codex calls' if attempt else '')
    cli_time = duration(sum(times)) if times else 'Unavailable' if batches or usage_missing else '—'
    time_scope = f'{len(times)}/{len(batches)} calls timed' if batches and len(times) < len(batches) else ''
    retrieved = len((selected or {}).get("classify", {}).get("candidates", []))
    metrics = [('tier', 'Tier', f'Tier {tier}' if tier else '—', ''),
               ('retrieved', 'Retrieved data', quantity(retrieved, 'record'), ''),
               ('table', 'Table match', f'{count} matched', ''), ('rules', 'Rule match', f'{rules} applied', ''),
               ('cost', 'Est. attempt cost', attempt_cost, cost_scope), ('time', 'Attempt CLI time', cli_time, time_scope)]
    cards = ''
    for symbol, label, value, scope in metrics:
        qualifier = f'<small class="stat-scope">{h(scope)}</small>' if scope else ''
        cards += f'<div class="stat">{icon(symbol)}<div><small>{label}</small><strong>{h(value)}</strong>{qualifier}</div></div>'
    rows = ''
    for row in records:
        rt, rc, tm, _, _ = trace_metrics(row, model_for(row))
        status = display_status(row)
        link = url(applicant=applicant, id=current, field=row['key'])
        active = row is selected
        current_link = ' aria-current="true"' if active else ''
        row_style = ' class="active-row"' if active else ''
        cells = ''
        for value in (rc, tm):
            amount, _, scope = value.partition(' / ')
            qualifier = '<small class="metric-scope">per batch</small>' if scope else ''
            cells += f'<td class="metric-value"><span>{h(amount)}</span>{qualifier}</td>'
        memory_kind = (row.get('remember') or row.get('edit') or {}).get('memory_kind')
        storage = {'structured': 'SQLite', 'semantic': 'VectorDB'}.get(memory_kind)
        storage_badge = f'<span class="badge neutral">Saved to {h(storage)}</span>' if storage else ''
        rows += (f'<tr{row_style}><th scope="row"><a href="{link}"{current_link}>'
                 f'{question_label(row["extract"])}</a></th><td>{f"Tier {rt}" if rt else "—"}</td>'
                 f'<td>{badge(status)}{storage_badge}</td>{cells}</tr>')
    empty = '<p class="empty">No field traces yet. Recorded pilot attempts appear here.</p>'
    table = ('<div class="scroller" role="region" aria-labelledby="questions-title" tabindex="0">'
             '<table><thead><tr><th>Question</th><th>Tier</th><th>Status</th><th>Est. cost</th><th>Time</th>'
             f'</tr></thead><tbody>{rows}</tbody></table></div>') if rows else empty
    memory = memory_for_edit(store, attempt, selected) if selected and attempt else None
    detail = trace_details(selected, current, model, memory) if selected else '<p class="empty">Select a recorded question to inspect its answer.</p>'
    queue_rows = [job for job in store.load_queue() if not applicant or job.get('applicant') == applicant]
    queue_html = ''.join(f'<li>{h(job.get("canonical"))} {badge(job.get("status") or "queued")}</li>' for job in queue_rows)
    queue = f'<details class="panel queue"><summary>Queue · {quantity(len(queue_rows), "job")}</summary>{f"<ul>{queue_html}</ul>" if queue_html else "<p>No queued jobs.</p>"}</details>'
    batch_providers = {_requested_provider(batch.get('requested_model')) for batch in batches}
    usage_title = f'{batch_providers.pop()} usage for this attempt' if len(batch_providers) == 1 else 'Model usage for this attempt'
    usage = codex_usage_panel(batches, usage_title,
                              prompt.get('prompt') if not prompt.get('batch_id') else None, usage_missing) if attempt else ''
    return (picker + attempt_notice + f'<section class="metrics" aria-label="Selected answer and attempt metrics">{cards}</section>{usage}'
            + f'<div class="workspace"><section class="panel questions" aria-labelledby="questions-title"><h2 id="questions-title">Questions</h2>{table}</section>'
            f'<section class="panel trace" id="selected-trace" tabindex="-1">{detail}</section></div>{queue}')


def trace_details(row, attempt, model, memory=None):
    classification, answer = row.get('classify', {}), row.get('resolve', {})
    draft_value = answer.get('draft_value')
    recorded_value = draft_value if draft_value is not None else answer.get('value', None)
    if recorded_value is None:
        recorded_value = answer.get('saved_value')
    reason = answer.get('reason')
    if reason == 'No confirmed answer found. Codex drafting is off.':
        reason = 'No confirmed answer found. Codex drafting was off for this attempt.'
    if answer.get('carried_from_revision'):
        reason = f"{reason or ''} Shown from the form version before page edits; the later scan did not draft.".strip()
    data = classification.get('candidates', [])
    evidence = answer.get('evidence', [])
    rules = classification.get('rule_matches', [])
    match = (f'<table><thead><tr><th>Source</th><th>Field</th><th>Matched value</th></tr></thead><tbody>'
             + ''.join(f'<tr><td>{h(item)}</td><td>{h(classification.get("field_key") or row["extract"]["type"])}</td>'
                       f'<td>{h(answer_value(answer.get("value")))}</td></tr>' for item in evidence) + '</tbody></table>'
             if evidence and answer.get('status') in {'confirmed', 'attachment'} and not answer.get('rule_id') else '<p>No direct source match recorded.</p>')
    sqlite_lookup = classification.get('sqlite_lookup', {})
    if selected := sqlite_lookup.get('match'):
        method = 'keyword match' if selected['method'] == 'keyword' else 'exact match'
        label = f'SQLite {method} · {answer_value(answer.get("value"))} · {selected["scope"].capitalize()} scope'
        if selected.get('reused_posting_fact'):
            label += ' · Reused confirmed U.S. work authorization from another posting'
        match = f'<p>{h(label)}</p>' + match
    rejected = sqlite_lookup.get('rejected', {})
    for reason_key, description in (('scope', 'outside this application’s scope'), ('choices', 'with incompatible choices'),
                                    ('authorization_wording', 'with different work-authorization conditions')):
        if count := rejected.get(reason_key):
            match += f'<p>{h(quantity(count, "SQLite candidate") + " " + description)}.</p>'
    if sqlite_lookup.get('conflict'):
        match += '<p>Applicable confirmed SQLite answers conflict.</p>'
    if memory_lookup := classification.get('confirmed_answer_lookup'):
        verified_status = row.get('verify', {}).get('status')
        filled = memory_lookup.get('filled') or ('retained' if verified_status == 'retained'
                 else f'failed:{verified_status}' if verified_status else 'Pending')
        status = (('Key', memory_lookup.get('field_key') or 'Unclassified'), ('Parameter', memory_lookup.get('param') or '—'),
                  ('Method', memory_lookup['method']), ('Confidence', memory_lookup['confidence']), ('Alias', memory_lookup['alias']),
                  ('Found', memory_lookup['found']), ('Store', memory_lookup.get('store')), ('Scope', memory_lookup.get('scope')),
                  ('Answer ID', memory_lookup.get('answer_id')), ('Applicable', memory_lookup['applicable']),
                  ('Adapted', memory_lookup['adapted']), ('Filled', filled))
        match += '<dl class="memory-data">' + ''.join(f'<dt>{h(label)}</dt><dd>{h(value)}</dd>'
                                                        for label, value in status if value is not None) + '</dl>'
    items = ''.join(f'<li><div>{h(item.get("excerpt") or item.get("source"))}</div>'
                    f'<small>{h(item.get("source"))} · '
                    + ('Confirmed SQLite answer' if item.get('retrieval_source') == 'SQLite' else
                       f'{h(item.get("score"))} · {h(item.get("match_type", "").replace("_", " "))}')
                    + '</small></li>' for item in data)
    retrieval_status = {
        'ready': 'Tier 2 searched the applicant’s evidence and returned no excerpts.',
        'empty': 'Tier 2 found no indexed applicant evidence to search.',
        'unavailable': 'Tier 2 could not load the local evidence model.',
        'invalid_index': 'Tier 2 could not read the applicant’s evidence index.',
        'timed_out': 'Tier 2 did not finish within the lookup budget.',
        'ineligible': 'This field requires a confirmed fact, a document, or a manual control.',
    }.get(classification.get('retrieval'), 'No retrieved excerpts recorded.')
    retrieval = f'<ul class="records">{items}</ul>' if items else f'<p>{h(retrieval_status)}</p>'
    edit = row.get('edit')
    saved = row.get('remember') or edit
    saved_to_vector = saved and saved.get('memory_kind') == 'semantic'
    if saved_to_vector:
        retrieval = (f'<h4 class="retrieval-heading">Retrieved during this attempt</h4>{retrieval}'
                     + vector_save_details(saved, row['extract']['question'], memory))
    rules_html = ''.join(f'<span class="badge neutral">{h(item["rule_id"][:10])} · v{h(item["version"])} · '
                         f'{"Applied" if item["rule_id"] == answer.get("rule_id") else h(item["action"])}</span> ' for item in rules)
    if not rules_html and answer.get('rule_id'):
        rules_html = f'<span class="badge neutral">{h(answer["rule_id"][:10])} · v{h(answer.get("rule_version"))} · Applied</span>'
    if draft_rule := classification.get('draft_rule'):
        label = {'exact': 'Exact question instruction', 'topic': 'Topic instruction'}.get(draft_rule.get('source'), 'Default draft instruction')
        state = 'Applied' if draft_rule.get('applied') else 'Selected · drafting did not run'
        version = f' · v{draft_rule["version"]}' if draft_rule.get('version') else ''
        rules_html += (f'<span class="badge neutral">{h(label + version)} · {h(state)}</span>'
                       f'<p>{h(draft_rule.get("instruction"))}</p>')
    model_used = classification.get('model_participated') or answer.get('status') == 'draft'
    provider = _requested_provider(model.get('requested_model'))
    drafting = (f'<p>Included in the {provider} drafting batch.</p>' if model_used else
                f'<p>{provider} drafting was skipped for this question.</p>'
                if trace_metrics(row, model)[0] == 2 and answer else '')
    if classification.get('instruction_only'):
        drafting = '<p>Drafting requested with the default instruction and no applicant evidence.</p>'
    if 'draft_basis_check_enabled' in classification:
        drafting += f'<p>Draft basis check for this run {draft_basis_status(classification["draft_basis_check_enabled"])}</p>'
    if model_used and provider == 'Ollama' and (diagnostic := ollama_batch_diagnostic(model)):
        drafting += f'<p>{"Partial · " if model.get("status") == "partial" else ""}{h(diagnostic)}</p>'
    has_prompt = model.get('prompt') and model_used
    prompt = f'<details class="prompt"><summary>View prompt</summary><pre>{h(model["prompt"])}</pre></details>' if has_prompt else ''
    controls = field_inputs(attempt, row['key'])
    review = row.get('review')
    verified = row.get('verify', {}).get('status')
    verification = (badge(verified) if verified else '<p>Browser verification unavailable.</p>')
    if str(row.get('extract', {}).get('choice_key', '')).startswith('education-') and answer.get('lookup'):
        picker_status = {
            'retained': 'The form retained a matching option.',
            'no-matching-option': 'The dropdown was searched. None of its options matched this answer.',
            'ambiguous-options': 'Multiple options matched this answer. The field was left for review.',
            'selection-not-retained': 'A matching option was selected, but the form did not retain it.',
        }.get(verified, 'An answer was prepared for the dropdown. No verified selection was recorded.')
        verification += f'<p>{h(picker_status)}</p>'
    if verify_reason := row.get('verify', {}).get('reason'):
        verification += f'<p>{h(verify_reason)}</p>'
    verification += badge(review) if review else '<p>No reviewer decision recorded.</p>'
    edit_label = {'applied': 'Applied to this job on the application page.',
                  'remembered': 'Applied and remembered from the application page.'}.get((edit or {}).get('page_action'))
    if edit and not edit_label:
        edit_label = 'Edited on the application page.' if edit['editor'] == 'page' else 'Edited in the side panel.'
    if edit and edit.get('memory_kind'):
        description = ('Saved as evidence for similar questions.' if edit['memory_kind'] == 'semantic'
                       else structured_memory_status(edit.get('memory_scope')) + '.')
        scope = {'applicant': 'Applicant', 'employer': 'Employer', 'posting': 'Posting'}.get(edit.get('memory_scope'), '')
        edit_label = f'{description} Scope {scope}.' if scope else description
    if answer.get('value') is not None and not edit:
        verification += (f'<form class="actions" method="post" action="/trace/review">{controls}'
                         '<button name="decision" value="approved" class="approve">✓ Approve</button>'
                         '<button name="decision" value="rejected" class="reject">× Reject</button></form>')
    classification_label = classification.get('topic_label') or ' / '.join(
        str(classification[key]).replace('_', ' ').capitalize()
        for key in ('category', 'field_key') if classification.get(key)) or 'General application question'
    classifier_source = classification.get('classifier_source')
    rating = ("New topic learned" if classifier_source == "new_topic" else
              "Topic matching pending" if classifier_source == "topic_pending" else
              "Matched a learned topic" if classifier_source == "topic_exact" else
              f'Topic similarity {classification["classifier_confidence"]:.2f}' if classifier_source == "topic_similarity" else
              f'Confidence {classification.get("classifier_confidence", "—")}')
    held = '<span class="badge amber">Held for review</span>' if draft_value is not None else ''
    resolution = (f'{held}<div class="answer">{h(answer_value(recorded_value))}</div>'
                  + (f'<p>{h(reason)}</p>' if reason else ''))
    resolution_title = 'Recorded answer'
    if not edit:
        if answer.get('status') == 'draft' or draft_value is not None:
            resolution_title = 'Generated answer'
        elif model_used:
            resolution_title = 'Drafting outcome'
    stages = [('Classification', f'<div class="classification"><b>{h(classification_label)}</b>'
               f'<span class="badge neutral">{h(rating)}</span></div>'),
              ('Retrieved data', retrieval), ('Table match', match), ('Rule match', rules_html or '<p>No rule match recorded.</p>'),
              (resolution_title,
               (f'<div class="answer">{h(answer_value(edit["value"]) or "Cleared")}</div>'
                f'<p>{h(edit_label)}</p>'
                + (f'<p>{h(edit["reason"])}</p>' if edit.get('reason') else '')
                + f'<details><summary>Original resolution</summary>{resolution}</details>'
                if edit else resolution) + drafting + prompt), ('Verification', verification)]
    if saved and not saved_to_vector:
        stages.insert(-1, ('Answer storage', memory_edit_details(saved, memory)))
    timeline = ''.join(f'<li><span class="step">{index}</span><h3>{label}</h3><div class="stage-body">{body}</div></li>'
                       for index, (label, body) in enumerate(stages, 1))
    rule_link = url(view='rules', id=attempt, field=row['key'])
    gap = ''
    if classification.get('confirmed_answer_lookup', {}).get('method') == 'unclassified':
        candidates = classification['confirmed_answer_lookup'].get('candidates', ())
        suggestions = ''.join(f'<li>{h(item["key"])} · {item["score"]:.2f} · {h(item["alias"])}</li>' for item in candidates)
        options = ''.join(f'<option value="{h(key)}">{h(key.replace("_", " "))}</option>'
                          for key, (_, risk, _, param) in sorted(REGISTRY.items()) if not param and risk != 'knockout')
        gap = (f'<details><summary>Classify this wording</summary><ul>{suggestions}</ul><form action="/memory/alias" method="post">{controls}'
               f'<label>Existing key <select name="map_key">{options}</select></label>'
               '<button name="action" value="map">Map alias</button>'
               '<label>New key <input name="proposal" maxlength="80"></label>'
               '<button name="action" value="propose">Propose key</button>'
               '<button name="action" value="approve">Approve pending proposal</button></form></details>')
    return (f'<small class="caption">Selected question</small><h2>{question_label(row["extract"])}</h2><ol class="timeline">{timeline}</ol>'
            f'<div class="footer-actions"><a class="quiet" href="{url(view="evaluations", id=attempt, field=row["key"])}">{icon("plus")}Add test case</a>'
            f'<a class="primary" href="{rule_link}">{icon("rules")}Define rule</a></div>{gap}')


def memory_for_edit(store, attempt, row):
    edit = row.get("remember") or row.get("edit") or {}
    if not edit.get("memory_kind"):
        return None
    identity = edit.get("memory_id", "")
    route = urlsplit(attempt["posting_url"])
    parts = route.path.strip("/").split("/")
    platform = {"jobs.ashbyhq.com": "ashby", "jobs.lever.co": "lever", "jobs.eu.lever.co": "lever"}.get(route.hostname, "greenhouse")
    posting = {"employer": attempt.get("employer") or "", "platform": platform,
               "tenant": parts[0], "requisition": (parts[2] if platform == "greenhouse" and len(parts) >= 3
                                                  else parts[1] if len(parts) >= 2 else "").lower()}
    matches = [record for record in store.memory_records(attempt["applicant"], identity) if record["kind"] == edit["memory_kind"]
               and (identity or (record["payload"]["scope"] == edit.get("memory_scope")
                    and decision_scope(record["payload"], posting) is not None
                    and record["payload"]["answer"] == edit["value"]
                    and normalize(record["payload"]["field"]["question"]) == normalize(row["extract"]["question"])
                    and record["payload"]["field"]["context"] == row["extract"].get("context", "")))]
    return matches[0] if len(matches) == 1 else None


def memory_edit_details(edit, record):
    if edit.get("page_action") != "remembered" and not edit.get("memory_kind"):
        return ('<p class="muted">Applied to this job only.</p>' if edit.get("page_action") == "applied"
                else '<p class="muted">No remember action recorded for this edit.</p>')
    label = {"structured": "SQLite", "semantic": "VectorDB"}.get(edit.get("memory_kind"))
    scope = edit.get("memory_scope") or ""
    header = f'<p><b>Saved to {h(label)}</b>{f" · {h(scope.capitalize())} scope" if scope else ""}</p>' if label else ''
    saved_value = f'<p class="answer">{h(answer_value(edit.get("value")))}</p>'
    if record is None:
        return header + saved_value + '<p class="muted">No unique current database record is linked to this save.</p>'
    updated = '<p>The stored answer has been updated since this edit.</p>' if record["payload"]["answer"] != edit["value"] else ''
    return (f'{header}{saved_value}<p>{h(memory_status(record))}</p>{updated}'
            f'<a href="{url(view="memory", record=record["memory_id"])}">View database record</a>')


def vector_save_details(saved, question, record):
    scope = saved.get('memory_scope')
    index_status = 'Index status unavailable'
    record_link = ''
    newer = ''
    if record:
        payload = record['payload']
        question = payload['field']['question']
        index_status = memory_status(record)
        if payload['answer'] != saved['value']:
            newer = ('<p>The stored answer has been updated since this edit.</p>'
                     f'<dl><dt>Current stored answer</dt><dd>{h(answer_value(payload["answer"]))}</dd></dl>')
        record_link = f'<a href="{url(view="memory", record=record["memory_id"])}">View database record</a>'
    scope_label = f'{h(scope.capitalize())} scope · ' if scope else ''
    return ('<section class="trace-vector-save" aria-label="Answer storage">'
            '<h4>Saved to VectorDB after Remember</h4>'
            f'<p class="muted">{scope_label}{h(index_status)}</p>'
            f'<dl><dt>Saved question</dt><dd>{h(question)}</dd>'
            f'<dt>Saved answer</dt><dd>{h(answer_value(saved["value"]))}</dd></dl>'
            f'{newer}{record_link}</section>')


def structured_memory_status(scope):
    return {"posting": "Saved for this posting only", "employer": "Saved for this employer only",
            "applicant": "Saved as a reusable answer"}.get(scope, "Saved in Answer Memory")


def memory_status(record):
    if record["kind"] == "structured":
        return structured_memory_status(record["payload"].get("scope"))
    payload = record["payload"]
    expected = answer_embedding_version(payload["field"]["question"] + "\n" + payload["answer"])
    if record["embedding_version"] == expected and record["embedding_bytes"] == DIMENSIONS * 4:
        return "Indexed for semantic retrieval"
    return "Saved · embedding pending"


MEMORY_COLLECTIONS = {"structured": ("SQLite", "Reusable answers matched by question and scope."),
                      "semantic": ("VectorDB", "Saved examples that can inform answers to similar questions.")}


def memory_view(store, params):
    applicant, selected, query = (params.get(key, "") for key in ("applicant", "record", "q"))
    records = store.memory_records()
    current = next((row for row in records if row["memory_id"] == selected), None)
    kind = current["kind"] if current else params.get("store", "structured")
    if kind not in MEMORY_COLLECTIONS:
        kind = "structured"
    label, description = MEMORY_COLLECTIONS[kind]
    people = sorted({row["applicant"] for row in records})
    scoped = [row for row in records if not applicant or row["applicant"] == applicant]
    counts = {name: sum(row["kind"] == name for row in scoped) for name in MEMORY_COLLECTIONS}
    collection = [row for row in scoped if row["kind"] == kind]
    tabs = ''.join(
        f'<a href="{url(view="memory", store=name, applicant=applicant)}" '
        f'{"aria-current=page" if name == kind else ""}>{h(title)} <span>{counts[name]}</span></a>'
        for name, (title, _) in MEMORY_COLLECTIONS.items())
    applicants = ''.join(f'<option {"selected" if name == applicant else ""}>{h(name)}</option>' for name in people)
    filters = ('<form method="get" class="memory-filters"><input type="hidden" name="view" value="memory">'
               f'<input type="hidden" name="store" value="{h(kind)}">'
               f'<label>Search answers <input type="search" name="q" value="{h(query)}" placeholder="Question, answer, or keyword"></label>'
               f'<label>Applicant <select name="applicant"><option value="">All applicants</option>{applicants}</select></label>'
               '<button type="submit">Filter</button>'
               + (f'<a class="quiet" href="{url(view="memory", store=kind)}">Clear</a>' if query or applicant else '')
               + '</form>')
    term = normalize(query)
    visible = [row for row in collection if all(word in normalize(" ".join(
        [row["payload"]["field"]["question"], answer_value(row["payload"]["answer"]), *row["keywords"]])) for word in term.split())]
    counts_text = quantity(len(visible), "answer")
    if kind == "semantic" and collection:
        indexed = sum(memory_status(row) == "Indexed for semantic retrieval" for row in collection)
        counts_text += f" · {indexed} indexed · {len(collection) - indexed} pending"
    header = (f'<div class="memory-header"><nav class="memory-tabs" aria-label="Answer storage">{tabs}</nav>'
              f'<h2>{h(label)}</h2><p>{h(description)}</p>{filters}<p class="muted">{h(counts_text)}</p></div>')
    if applicant and (review := store.answer_migration_review(applicant)):
        items = ''.join(f'<li><a href="{url(view="memory", applicant=applicant, record=row["memory_id"])}">'
                        f'{h(json.loads(row["question_key"])[0])}</a> · {h(row["reason"])}</li>' for row in review)
        header += f'<details class="panel"><summary>Migration review · {len(review)}</summary><ul>{items}</ul></details>'
    if current and current not in visible:
        visible.insert(0, current)
    if not visible:
        if query or applicant:
            message = "No saved answers match these filters."
        elif kind == "semantic":
            message = "No Tier 2 answers saved yet. Use Remember on a Tier 2 question to add one."
        else:
            message = "No reusable answers saved yet. Use Apply and remember on an eligible form answer to add one."
        return header + f'<section class="panel memory-empty"><p>{h(message)}</p></section>'
    current = current or visible[0]
    entries = []
    for row in visible:
        payload = row["payload"]
        identity = row["memory_id"]
        link = url(view="memory", store=kind, applicant=applicant, q=query, record=identity)
        active = ' aria-current="true"' if row is current else ''
        entries.append(f'<li><a href="{link}#memory-record"{active}><strong>{h(payload["field"]["question"])}</strong>'
                       f'<span>{h(answer_value(payload["answer"]))}</span><small>{h(row["applicant"])} · {h(memory_scope_label(payload))}</small>'
                       '</a></li>')
    return (header + '<div class="memory-browser"><section class="panel memory-list" aria-label="Saved answers">'
            f'<ul>{"".join(entries)}</ul></section>{memory_record_view(current)}</div>')


def memory_scope_label(payload):
    scope = payload["scope"].capitalize()
    if payload["scope"] == "employer":
        scope += f' · {payload["employer"]}'
    elif payload["scope"] == "posting":
        scope += f' · {payload["tenant"]} / {payload["requisition"]}'
    return scope


def memory_record_view(record):
    payload = record["payload"]
    field = payload["field"]
    scope = memory_scope_label(payload)
    semantic = record["kind"] == "semantic"
    status = memory_status(record)
    color = "amber" if status.endswith("pending") else "green"
    index = (f'<dt>Vector index</dt><dd><code>answer_embeddings</code></dd><dt>Embedding model</dt>'
             f'<dd>{h(MODEL)} · {DIMENSIONS} dimensions</dd>'
             if semantic else '<dt>Keyword index</dt><dd><code>answer_keywords</code></dd>')
    tags = ''.join(f'<span class="badge neutral">{h(word)}</span>' for word in record["keywords"]
                   if not word.startswith("question:"))
    keywords = f'<h3>Indexed keywords</h3><div class="memory-keywords">{tags}</div>' if tags else ''
    raw_keywords = (f'<dt>Stored keyword keys</dt><dd>{h(", ".join(record["keywords"]))}</dd>'
                    if record["keywords"] else '')
    return (f'<article class="panel memory-record" id="memory-record" tabindex="-1">'
            f'<span class="badge {color}">{h(status)}</span><h2>{h(field["question"])}</h2>'
            f'<h3>Remembered answer</h3><p class="answer">{h(answer_value(payload["answer"]))}</p>'
            f'<dl class="memory-data"><dt>Applicant</dt><dd>{h(record["applicant"])}</dd><dt>Scope</dt><dd>{h(scope)}</dd>'
            f'<dt>Updated (UTC)</dt><dd>{h(record["updated_at"].replace("T", " ")[:19])}</dd></dl>'
            f'{keywords}<details><summary>Database details</summary><dl class="memory-data">'
            f'<dt>Answer table</dt><dd><code>remembered_answers</code></dd>'
            f'<dt>Record ID</dt><dd><code>{h(record["memory_id"])}</code></dd>{index}{raw_keywords}'
            f'<dt>Context</dt><dd>{h(field.get("context") or "—")}</dd>'
            f'<dt>Choices</dt><dd>{h(", ".join(field.get("choices", ())) or "—")}</dd>'
            '</dl></details></article>')


def questions_view(store, params):
    groups = defaultdict(list)
    query = normalize(params.get('q', ''))
    for attempt in store.attempts():
        for row in observations(store, attempt['attempt_id']):
            label = row['extract']['question']
            key = normalize(label)
            if not query or query in key:
                groups[key].append((attempt, row))
    rows = ''
    for group in sorted(groups.values(), key=lambda values: (-len(values), values[0][1]['extract']['question'].casefold())):
        attempt, row = group[0]
        classification = row.get("classify", {})
        topic = classification.get("topic_label") or (classification.get("field_key") or "General").replace("_", " ").capitalize()
        tier = trace_metrics(row, {})[0]
        unresolved = sum(display_status(item) in {'rejected', 'manual', 'unresolved', 'unverified', 'cleared'}
                         for _, item in group)
        rows += (f'<tr><th><a href="{url(id=attempt["attempt_id"], field=row["key"])}">{question_label(row["extract"])}</a></th>'
                 f'<td>{h(topic)}</td><td>Tier {tier}</td><td>{len(group)}</td><td>{unresolved}</td><td>{h(job_label(attempt))}</td></tr>')
    return (f'<form method="get" class="picker"><input type="hidden" name="view" value="questions">'
            f'<label>Search questions <input name="q" value="{h(params.get("q", ""))}"></label><button>Search</button></form>'
            '<section class="panel"><div class="scroller"><table><thead><tr><th>Question</th><th>Category</th><th>Route</th>'
            f'<th>Seen</th><th>Unresolved</th><th>Latest job</th></tr></thead><tbody>{rows or "<tr><td colspan=6>No matching questions.</td></tr>"}</tbody></table></div></section>')


RULE_ACTIONS = {'fixed_answer': 'Fixed answer', 'choose_option': 'Exact option', 'compose': 'Draft instruction',
                'skip': 'Leave blank', 'block': 'Block', 'disable': 'Disable previous rule',
                'random_choice': 'Choose a random offered office'}


def assigned_to(name):
    return 'All profiles' if name == ALL_PROFILES else name


def assignment_select(applicants, selected=None):
    selected = selected or ALL_PROFILES
    names = [ALL_PROFILES, *applicants]
    if selected not in names:
        names.append(selected)
    options = ''.join(f'<option value="{h(name)}" {"selected" if name == selected else ""}>{h(assigned_to(name))}</option>'
                      for name in names)
    return f'<label>Applies to <select name="name">{options}</select></label>'


def topic_rule_editor(topics, applicants, draft, controls='', example=''):
    selected_topic = draft.get('field_key', '')
    editing = bool(draft.get('rule_id'))
    def answer_kind(key):
        return ('custom' if key == '__custom' or key.startswith(CUSTOM_TOPIC) else 'office' if key == OFFICE_PREFERENCE
                else 'binary' if key in WORK_ARRANGEMENT_TOPICS else 'draft')

    topic_options = ('<option value="__custom" data-answer-kind="custom"'
                     f' {"selected" if selected_topic == "__custom" else ""}>Custom topic · describe it in your own words</option>'
                     ) + ''.join(
        f'<option value="{h(key)}" data-answer-kind="{answer_kind(key)}"'
        f' {"selected" if key == selected_topic else ""}>{h(label)}</option>'
        for key, label in topics.items())
    options = ''.join(f'<option value="{action}" {"selected" if draft.get("action") == action else ""}>{RULE_ACTIONS[action]}</option>'
                      for action in ('fixed_answer', 'compose', 'skip', 'random_choice', 'disable'))
    answers = ''.join(f'<option value="{value}" {"selected" if draft.get("value") == value else ""}>{value}</option>'
                      for value in ('Yes', 'No'))
    example_html = f'<details><summary>Example question</summary><p>{h(example)}</p></details>' if example else ''
    if editing:
        controls += f'<input type="hidden" name="topic" value="{h(selected_topic)}">'
    applicant = assignment_select(applicants, draft.get('applicant'))
    topic = (f'<p>Topic · {h(topics.get(selected_topic, draft.get("topic_label", "")))}</p>' if editing else
             f'<label>Topic <select name="topic" required><option value="">Select a topic</option>{topic_options}</select></label>')
    kind = answer_kind(selected_topic) if selected_topic else ''
    office = selected_topic == OFFICE_PREFERENCE
    custom = kind == 'custom'
    custom_fields = (
        '<div class="custom-topic" data-custom-topic>'
        f'<label>Topic name <input name="topic_label" maxlength="80" value="{h(draft.get("topic_label", ""))}"'
        ' placeholder="Prior work on a specific technology"></label>'
        '<label>Questions that contain <textarea name="phrases" rows="3" maxlength="2400"'
        f' placeholder="have you ever worked on *&#10;have you worked with * before">{h(draft.get("phrases", ""))}</textarea>'
        '<small>Write the words these questions share, one phrase per line. Use * or ... where the question names '
        'something specific, as in “have you ever worked on ...”. Legal, screening and employment-history questions '
        'are never answered by a custom topic, except that your privacy notice rule acknowledges recruiting privacy notices.'
        '</small></label></div>'
        f'<label data-custom-value>Answer <input name="custom_answer" maxlength="2000"'
        f' value="{h(draft.get("value", "") if custom else "")}" placeholder="No">'
        '<small>Selects the matching option, such as No or “No, I have not”, or types this text into a text box.</small></label>')
    title = 'Edit topic rule' if editing else 'New topic rule'
    return (f'<section class="panel form-panel"><h2>{title}</h2>'
            '<p>Applies to matching questions for all profiles, or only for the applicant you choose. '
            'An applicant’s own rule overrides a rule for all profiles.</p>'
            f'<form action="/rules/preview" method="post" data-topic-rule="{kind}">{controls}'
            f'<input type="hidden" name="scope" value="topic">{applicant}{topic}{custom_fields}'
            f'<label>Action <select name="action">{options}</select></label>'
            f'<label data-office-name>Custom topic name <input name="topic_name" maxlength="80"'
            f' value="{h(draft.get("instruction", "") if office else "")}" placeholder="Office preference outside Texas"></label>'
            f'<label data-office-exclusions>Exclude locations <input name="exclusions" maxlength="400"'
            f' value="{h(draft.get("value", "") if office else "")}" placeholder="TX, Austin">'
            '<small>Separate state codes, state names, or city names with commas.</small></label>'
            f'<label data-topic-value>Answer <select name="value"><option value="">Choose Yes or No</option>{answers}</select></label>'
            '<label data-topic-instruction>Draft instruction'
            f'<textarea name="instruction" maxlength="400">{h(draft.get("instruction", "") if not office else "")}</textarea></label>'
            f'{example_html}<div class="actions"><button class="primary">Preview rule</button>'
            f'<a class="quiet" href="{url(view="rules")}">Cancel</a></div></form></section>')


def rule_editor(title, applicants, controls, draft, topic='', fixed_scope=''):
    actions = ((action, label) for action, label in RULE_ACTIONS.items()
               if fixed_scope != 'Topic' or action in {'compose', 'disable'})
    options = ''.join(f'<option value="{action}" {"selected" if draft.get("action") == action else ""}>{label}</option>'
                      for action, label in actions)
    scope = (f'<p>{h(fixed_scope)}</p>' if fixed_scope else
             '<label>Scope <select name="scope"><option value="exact">This exact question</option>'
             + (f'<option value="topic">Similar questions in {h(topic)}</option>' if topic else '') + '</select></label>')
    return (f'<section class="panel form-panel"><h2>{h(title)}</h2>'
            f'<form action="/rules/preview" method="post">{controls}{assignment_select(applicants, draft.get("applicant"))}'
            f'<label>Action <select name="action">{options}</select></label>'
            f'{scope}<label>Answer or option label <textarea name="value" maxlength="2000">{h(draft.get("value", ""))}</textarea></label>'
            f'<label>Draft instruction <textarea name="instruction" maxlength="400">{h(draft.get("instruction", ""))}</textarea></label>'
            '<div class="actions"><button class="primary">Preview rule</button>'
            f'<a class="quiet" href="{url(view="rules")}">Cancel</a></div></form></section>')


def default_rule_editor(rule):
    return ('<section class="panel form-panel"><h2>Edit default draft instruction</h2>'
            '<p>Applies across the workspace when no exact-question or topic instruction matches.</p>'
            '<form action="/rules/preview" method="post"><input type="hidden" name="edit" value="default">'
            f'<input type="hidden" name="version" value="{h(rule["version"])}">'
            '<label>Draft instruction'
            f'<textarea name="instruction" maxlength="{DEFAULT_DRAFT_RULE_MAX_LENGTH}" rows="7" required>{h(rule["instruction"])}</textarea>'
            f'<small>Up to {DEFAULT_DRAFT_RULE_MAX_LENGTH:,} characters. Preview the instruction, then confirm the new version.</small></label>'
            '<div class="actions"><button class="primary">Preview rule</button>'
            f'<a class="quiet" href="{url(view="rules")}">Cancel</a></div></form></section>')


def rules_view(store):
    groups = defaultdict(list)
    for rule in store.rule_versions():
        groups[rule['rule_id']].append(rule)
    custom_topics = {row["topic_id"]: row for row in store.custom_topics()}
    topics = {**rule_topics(store.question_topics()), **{key: row["label"] for key, row in custom_topics.items()}}
    items = ''
    for rules in groups.values():
        latest = rules[0]
        scope = ('Exact question' if latest['trigger_label'] else
                 'Custom topic' if latest['field_key'].startswith(CUSTOM_TOPIC) else 'Topic')
        wording = custom_topics.get(latest['field_key'], {}).get('phrases')
        action = RULE_ACTIONS.get(latest['action'], latest['action'])
        current = latest['instruction'] if latest['action'] == 'compose' else latest['value']
        versions = []
        for index, rule in enumerate(rules):
            previous = rules[index + 1] if index + 1 < len(rules) else {}
            changes = ''.join(f'<dt>{h(key.capitalize())}</dt><dd>{h(previous.get(key) or "—")} → {h(rule.get(key) or "—")}</dd>'
                              for key in ('action', 'instruction', 'value') if rule.get(key) != previous.get(key))
            if previous and rule['applicant'] != previous['applicant']:
                changes += (f'<dt>Applies to</dt><dd>{h(assigned_to(previous["applicant"]))} → '
                            f'{h(assigned_to(rule["applicant"]))}</dd>')
            versions.append(f'<li><b>v{rule["version"]}</b> · {h(rule["created_at"][:10])}<dl>{changes}</dl></li>')
        title = (latest['instruction'] if latest['field_key'] == OFFICE_PREFERENCE else
                 latest['trigger_label'] or topics.get(latest['field_key'], latest['field_key']))
        items += (f'<section class="panel rule" data-topic="{h(latest["field_key"])}"><h3>{h(title)}</h3>'
                  f'<p>{h(assigned_to(latest["applicant"]))} · {h(scope)} · {h(action)} · v{latest["version"]}</p>'
                  + (f'<p>Questions that contain: {h(" · ".join(wording))}</p>' if wording else '')
                  + (f'<p class="answer">{h(current)}</p>' if current else '')
                  + f'<div class="actions"><a class="quiet" href="{url(view="rules", edit=latest["rule_id"])}">Edit rule</a></div>'
                  + f'<details><summary>Version history</summary><ol>{"".join(versions)}</ol></details></section>')
    defaults = store.default_rule_versions()
    active = defaults[0] if defaults else {"instruction": DEFAULT_DRAFT_RULE}
    history = ''.join(f'<li><b>v{rule["version"]}</b> · {h(rule["created_at"][:10])}'
                      f'<p>{h(rule["instruction"])}</p></li>' for rule in defaults)
    default = ('<section class="panel rule"><h2>Default draft instruction</h2>'
               '<p>Every Tier 2 draft uses this instruction when no exact-question or topic instruction matches.</p>'
               f'<p class="answer">{h(active["instruction"])}</p>'
               f'<div class="actions"><a class="quiet" href="{url(view="rules", edit="default")}">Edit default rule</a></div>'
               + (f'<details><summary>Version history</summary><ol>{history}</ol></details>' if history else '')
               + '</section>')
    basis_enabled = store.draft_basis_check_enabled()
    basis = ('<section class="panel rule" id="draft-basis-check"><h2>Draft basis check</h2>'
             f'<p>Auto and Single {draft_basis_status(basis_enabled)}</p>'
             '<p>When disabled, supported narrative drafts can fill without citations. Drafts that need review stay visible in either setting.</p>'
             '<p>Auto sets aside applications with drafts to review in Attention.</p>'
             '<form class="actions" action="/rules/draft-basis-check" method="post">'
             f'<button type="submit" name="state" value="{"disabled" if basis_enabled else "active"}">'
             f'{"Disable" if basis_enabled else "Activate"} basis check</button></form></section>')
    custom = ('<section class="panel rule"><h2>Saved custom rules</h2>'
              f'<div class="actions"><a class="primary" href="{url(view="rules", new=1)}">New rule</a></div>'
              + ('' if items else '<p>No custom rules saved yet.</p>') + '</section>')
    return basis + default + custom + items


def evaluations_view(store, directory, checked=False):
    result = ''
    for name in ('golden', 'fixtures', 'replay'):
        path = directory / f'{name}.json'
        try:
            report = json.loads(path.read_text(encoding='utf-8'))
            count = report.get('passed')
            if type(count) is not int or not isinstance(report.get('failures'), list):
                continue
        except (OSError, ValueError):
            continue
        result += f'<li>{name.capitalize()} · {count} passed · {len(report["failures"])} failed</li>'
    cases = store.cases()
    replay = {applicant: store.replay_fields(applicant) for applicant in {case['applicant'] for case in cases}} if checked else {}
    rows = ''
    for case in cases:
        outcome = 'Saved'
        if checked:
            observed = next((answer for field, answer in reversed(replay[case['applicant']])
                             if field['question'] == case['question'] and field['type'] == case['widget']
                             and field.get('context', '') == case['context']), None)
            expected = json.loads(case['expected'])
            outcome = ('No matching trace' if observed is None else 'Passed' if all(observed.get(k) == v for k, v in expected.items()) else 'Failed')
        rows += f'<tr><th>{h(case["question"])}</th><td>{h(case["applicant"])}</td><td>{h(outcome)}</td></tr>'
    return (codex_usage_panel(store.codex_batches(), 'Codex evaluation usage')
            + f'<section class="panel"><h2>Harness results</h2><ul>{result or "<li>No harness reports recorded.</li>"}</ul></section>'
            '<section class="panel"><h2>Saved test cases</h2><p>Compare expected outcomes with the latest matching recorded trace.</p>'
            '<form action="/evaluations/run" method="post"><button class="primary" name="run" value="1">Check saved cases</button></form>'
            '<div class="scroller"><table><thead><tr><th>Question</th><th>Applicant</th><th>Result</th></tr></thead>'
            f'<tbody>{rows or "<tr><td colspan=3>No saved test cases.</td></tr>"}</tbody></table></div></section>')
