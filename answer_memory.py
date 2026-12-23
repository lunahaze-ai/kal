"""Resolve stable identities for explicitly confirmed application answers."""

import re

import application_decisions as decisions
from classification import ALIASES, SCOPED, STANDARD, classify, normalize_label


HIGH_SIMILARITY = 0.92
MEDIUM_SIMILARITY = 0.6


REGISTRY = {key: (category, "knockout" if category == "DEMOGRAPHICS" else "safe", "global", None)
            for category, key in STANDARD.values()}
REGISTRY.update({key: (category, risk, "posting", None) for category, key, _, risk in SCOPED})
REGISTRY.update({key: ("DEMOGRAPHICS", "knockout", "global", None) for key in decisions.SELF_IDENTIFICATION_TOPICS})
REGISTRY["work_authorization"] = ("ELIGIBILITY", "knockout", "global", "other")
REGISTRY["requires_sponsorship"] = ("ELIGIBILITY", "knockout", "global", "other")
REGISTRY["salary_expectation"] = ("COMPENSATION", "cautious", "job_family", None)
REGISTRY["relevant_experience"] = ("OPEN_ENDED", "safe", "job_family", None)
REGISTRY["employment_history"] = ("WORK_HISTORY", "cautious", "company", None)
REGISTRY["why_this_company"] = ("OPEN_ENDED", "safe", "company", None)
REGISTRY["years_experience"] = ("EXPERIENCE_SELECTORS", "cautious", "global", "skill")
REGISTRY["relocation"] = ("LOGISTICS", "cautious", "company", "city")
REGISTRY["language_proficiency"] = ("EXPERIENCE_SELECTORS", "cautious", "global", "language")
REGISTRY["certification"] = ("ELIGIBILITY", "knockout", "global", "certification")

# "Have you worked at X?" and "Why do you want to work at X?" are answered for one company.
COMPANY_BOUND = {"employment_history", "why_this_company"}

SEED_ALIASES = {**ALIASES, "race": "race-ethnicity", "salary expectations": "salary_expectation",
                "expected salary": "salary_expectation", "what are your salary expectations": "salary_expectation",
                "what are your salary expectations for this role": "salary_expectation",
                "what is your expected salary": "salary_expectation", "what is your desired salary": "salary_expectation",
                "what compensation are you targeting": "salary_expectation", "linkedin url": "linkedin",
                "linkedin profile url": "linkedin", "what is your linkedin profile": "linkedin",
                "what is your preferred first name": "preferred_first_name", "what is your gender": "gender",
                "why this company": "why_this_company", "why do you want to work here": "why_this_company",
                "have you worked here before": "employment_history"}
SEED_ALIASES.update({normalize_label(label): key for key, labels in decisions.SELF_IDENTIFICATION_TOPICS.items()
                     for label in labels})
NEGATIVES = {"salary_expectation": ("salary history", "current salary", "previous compensation"),
             "years_experience": ("worked here before", "previously employed", "combined years"),
             "work_authorization": ("without sponsorship", "requires sponsorship", "visa sponsorship")}
PARAMETERS = (
    ("years_experience", r"how many years of (?:professional )?experience (?:do you have )?(?:with|using|in) (.+)"),
    ("relocation", r"(?:are you willing to|would you be willing to|would you) relocate to (.+)"),
    ("language_proficiency", r"(?:what is your proficiency in|how proficient are you in) (.+)"),
    ("certification", r"do you (?:hold|have) (?:an? |the )?(.+ certification)"),
)
RELOCATION_POSTING = re.compile(r"this role is based in (.+) would you be willing to relocate to (.+) for this position")


def resolve_field_key(field, posting=None, aliases=None, candidates=(), verify=None):
    posting = posting or {}
    raw = field["question"]
    label = normalize_label(raw, field.get("context", ""))
    key, param, method = None, "", "unclassified"
    known = (field.get("known_field") or field.get("choice_key", "")).replace("-", "_")
    known_key = "race-ethnicity" if known == "race" else known
    if (known in STANDARD and not field.get("context")
            and (known not in {"gender", "race"} or SEED_ALIASES.get(label) == known_key)):
        key = known_key
        method = "known_field"
    elif fact := decisions.us_authorization_fact(decisions.normalized(raw), posting.get("job_country")):
        key, param, method = "work_authorization", fact, "exact_alias"
    elif decisions.us_eligibility_key(raw) == "us-employment-sponsorship":
        key, param, method = "requires_sponsorship", "us-now-or-future", "exact_alias"
    elif posting.get("job_country") == "US" and decisions.sponsorship_region(raw) == "posting":
        key, param, method = "requires_sponsorship", "us-now-or-future", "exact_alias"
    elif key := SEED_ALIASES.get(label) or (aliases or {}).get(label):
        method = "exact_alias"
    else:
        if (relocation := RELOCATION_POSTING.fullmatch(label)) and relocation[1] == relocation[2]:
            key, param, method = "relocation", relocation[1], "parameterized"
        for candidate, pattern in PARAMETERS:
            if match := re.fullmatch(pattern, label):
                key, param, method = candidate, match[1], "parameterized"
                break
    wording = f"{label} {normalize_label(field.get('context', ''))}"
    if key is None and candidates and not field.get("context"):
        best = candidates[0]
        candidate, score = best["key"], best["score"]
        registered = REGISTRY.get(candidate)
        margin = score - (candidates[1]["score"] if len(candidates) > 1 else 0)
        # Free-form similarity cannot prove a change in eligibility, parameter, or disclosure intent.
        risk = classify({"id": "", "required": False, **field})["risk_level"]
        if registered and registered[1] != "knockout" and not registered[3] and risk != "knockout" and margin >= 0.03:
            if score >= HIGH_SIMILARITY:
                key, method = candidate, "embedding_high"
            elif verify and score >= MEDIUM_SIMILARITY and verify(raw, best["alias"], candidate) is True:
                key, method = candidate, "embedding_verified"
    approved_alias = bool(key and aliases and aliases.get(label) == key)
    if (key not in REGISTRY and not approved_alias) or any(
            re.search(rf"\b{re.escape(phrase)}\b", wording) for phrase in NEGATIVES.get(key, ())):
        return {"field_key": None, "param": "", "method": "unclassified", "confidence": 0.0, "alias": label,
                **({"candidates": list(candidates[:3])} if candidates else {})}
    confidence, alias = (best["score"], best["alias"]) if method.startswith("embedding_") else (1.0, label)
    return {"field_key": key, "param": param, "method": method, "confidence": confidence, "alias": alias}


def scope_values(posting):
    platform, tenant, requisition = (posting.get(key, "") for key in ("platform", "tenant", "requisition"))
    return {"posting": "/".join((platform, tenant.casefold(), requisition)) if all((platform, tenant, requisition)) else "",
            "company": "/".join((platform, tenant.casefold())) if platform and tenant else "",
            "job_family": normalize_label(posting.get("job_family", "")), "global": ""}


def canonical_value(key, value):
    if isinstance(value, list):
        values = [canonical_value(key, item) for item in value]
        return values[0] if len(values) == 1 else values
    normalized = decisions.normalized(value)
    if key in {"gender", "gender-identity"}:
        return {"man": "Male", "male": "Male", "woman": "Female", "female": "Female"}.get(normalized, value)
    return {"yes": "Yes", "no": "No"}.get(normalized, value)


def prepare_record(field, posting, value, source, aliases=None, candidates=(), verify=None):
    resolved = resolve_field_key(field, posting, aliases, candidates, verify)
    key = resolved["field_key"]
    if key is None:
        return None, "unmapped"
    if field.get("context"):
        return None, "qualified context"
    # A saved answer is context for every later application. Only answers about one named company stay with it.
    scope = "company" if key in COMPANY_BOUND else "global"
    values = scope_values(posting)
    if scope != "global" and not values[scope]:
        return None, "missing scope"
    if key in {"work_authorization", "requires_sponsorship", "certification"}:
        if not isinstance(value, str) or decisions.normalized(value) not in {"yes", "no"}:
            return None, "qualified eligibility option"
    if key == "years_experience" and (not isinstance(value, str) or not re.fullmatch(r"\d+(?:\.\d+)?", value)):
        return None, "experience value is a range or qualified choice"
    value = canonical_value(key, value)
    value_type = "selection_list" if isinstance(value, list) else field.get("type", "text")
    return {**resolved, "scope_type": scope, "scope_value": values[scope], "semantic_value": value,
            "value_type": value_type, "source": source, "observed_alias": normalize_label(field["question"])}, None


def adapt_value(key, value, field):
    options = field["choices"]
    if options:
        items = value if isinstance(value, list) else [value]
        if len(items) != 1 and not field.get("multiple"):
            return None, "multiple_saved_values"
        matched = []
        for item in items:
            label = decisions.normalized(canonical_value(key, item))
            choices = [choice for choice in options if decisions.normalized(canonical_value(key, choice)) == label]
            if not choices and key == "years_experience":
                years = float(item)
                for choice in options:
                    bracket = re.fullmatch(r"(\d+)\s*[-–]\s*(\d+)(?: years?)?", choice, re.I)
                    minimum = re.fullmatch(r"(\d+)\s*\+(?: years?)?", choice, re.I)
                    if bracket and int(bracket[1]) <= years <= int(bracket[2]) or minimum and years >= int(minimum[1]):
                        choices.append(choice)
            if len(choices) != 1:
                return None, "options"
            matched.append(choices[0])
        return (matched if field.get("multiple") else matched[0]), "option_matched"
    if field["type"] in {"select", "radio", "checkbox", "unsupported"} or field["unsupported"]:
        return None, "options_unavailable"
    if isinstance(value, list) or field["type"] == "date" and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return None, "value_type"
    if field["type"] == "number" and not re.fullmatch(r"-?\d+(?:\.\d+)?", value):
        return None, "value_type"
    if field.get("max_length") and len(value) > field["max_length"]:
        return None, "length"
    return value, "formatted"
