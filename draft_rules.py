"""Built-in drafting instructions shared by the companion and dashboard."""

from hashlib import sha256
import re

from classification import OFFICE_PREFERENCE, SCOPED, WORK_ARRANGEMENT_TOPICS, classify, normalize, work_arrangement_topic

DEFAULT_DRAFT_RULE_MAX_LENGTH = 2000
# Legal facts, demographics and consent. No applicant rule or draft may answer these.
LEGAL_FACT = re.compile(r"sponsor|work authori[sz]|legally authori[sz]|citizen|visa|clearance|"
                        r"disabilit|veteran|ethnic|\brace\b|gender|\bsex\b|criminal|"
                        r"attest|certif|consent|\bagree\b|acknowledg|\bprivacy\b|\bterms\b|date of birth|social security|"
                        r"street address|\bpronouns\b|\breferr|\brelatives\b|background check", re.I)


DEFAULT_DRAFT_RULE = (
    "Write like a Staff software engineer in plain American English. Lead with the direct answer, then develop it "
    "into a substantive paragraph when the field allows. Include a concrete example, decision, or tradeoff that "
    "answers the question. Skip buzzwords, headings, bullets, and em dashes. "
    "Bridge skill gaps with relevant confirmed work or describe a hypothetical approach when asked. "
    "Respect field limits. Return null for unsupported factual claims or declarations."
)


def rule_allowed(field):
    wording = normalize(field["question"] + " " + field.get("context", ""))
    return (classify(field)["risk_level"] != "knockout"
            and not any(term in wording for term in
                        ("visa", "citizenship", "authorization", "privacy", "legal", "conviction", "sponsorship")))


def rule_topics(learned):
    topics = {key: key.replace("_", " ").capitalize() for category, key, _, _ in SCOPED if category == "OPEN_ENDED"}
    topics["ai_usage"] = "AI usage"
    topics.update({row["topic_id"]: row["label"] for row in learned.values() if row["widget"] == "narrative"})
    return {**WORK_ARRANGEMENT_TOPICS, OFFICE_PREFERENCE: "Office preference", **topics}


def office_rule_choices(field, exclusions):
    if (not rule_allowed(field) or classify(field)["field_key"] != OFFICE_PREFERENCE
            or field.get("unsupported") or field.get("multiple") or field["type"] not in {"select", "radio"}):
        return []
    terms = {normalize(term) for term in exclusions.split(",")} - {""}
    if terms & {"tx", "texas"}:
        terms.update(("tx", "texas", "austin", "dallas", "fort worth", "houston", "san antonio",
                      "plano", "frisco", "irving", "richardson", "round rock", "el paso"))
    terms.update(("remote", "hybrid", "other", "no preference", "any", "none", "not applicable", "n a"))
    result = []
    for choice in field["choices"]:
        label = normalize(choice)
        # Match whole words and phrases so a short state code cannot match inside another name.
        if label and label not in {"yes", "no", "select", "choose"} and not any(
                f" {term} " in f" {label} " for term in terms) and not re.match(r"^(?:select|choose)\b", label):
            result.append(choice)
    return sorted(set(result), key=str.casefold)


def office_rule_answer(field, exclusions, seed):
    choices = office_rule_choices(field, exclusions)
    if not choices:
        return None
    index = int.from_bytes(sha256(seed.encode()).digest()[:8], "big") % len(choices)
    return choices[index]


def work_arrangement_answer(field, topic, value):
    if (field.get("unsupported") or field.get("multiple") or field["type"] not in {"select", "radio"}
            or work_arrangement_topic(field["question"], field.get("context", "")) != topic):
        return None
    choices = {normalize(label): label for label in field["choices"]}
    if len(field["choices"]) == 2 and choices.keys() == {"yes", "no"}:
        return choices.get(normalize(value))
    return None


# A rule assigned to every profile. Rules start here; one applicant's own rule overrides it.
ALL_PROFILES = "*"
CUSTOM_TOPIC = "custom:"
CUSTOM_TOPIC_ACTIONS = ("fixed_answer", "compose", "skip", "disable")
WILDCARD = re.compile(r"\*|\.\.\.|…")
# A stand-in word written before a wildcard, as in "have you ever worked on this...", means any words too.
PLACEHOLDER = re.compile(r"\b(?:this|that|these|those|something|anything|it|x|xyz|blank)\s*(?=\*|\.\.\.|…)", re.I)


def custom_topic_phrases(text):
    """The applicant's own wording for a topic: one phrase per line, with * or ... for any words."""
    phrases = []
    for line in (text if isinstance(text, list) else str(text or "").splitlines()):
        parts = [normalize(part) for part in WILDCARD.split(PLACEHOLDER.sub("", line))]
        if any(parts):
            phrases.append(" * ".join(part for part in parts if part))
    return list(dict.fromkeys(phrases))


# Words that can sit inside a saved phrase without changing what it asks, as in "relatives currently employed".
FILLER = (r"(?:a|an|the|any|your|our|of|or|and|who|that|are|is|was|were|be|been|being|has|have|ever|current|currently|"
          r"presently|now|previously|former|formerly|already|also|directly|personally|actively|immediate|close|other)")


def phrase_word(word):
    if word in {"employed", "working", "works", "work"}:
        return r"(?:employed|working|works?)"
    return re.escape(word.removesuffix("s")) + "s?" if len(word) > 3 else re.escape(word)


def custom_topic_matches(field, phrases):
    question = normalize(field["question"])
    for phrase in phrases:
        parts = [part for part in phrase.split(" * ") if part]
        # Whole words in order, so "worked on" cannot match inside another word.
        gap = rf" (?:{FILLER} ){{0,4}}"
        patterns = [gap.join(map(phrase_word, part.split())) for part in parts]
        if parts and re.search(r"\b" + r"\b.*\b".join(patterns) + r"\b", question):
            return True
    return False


NEGATIVE_CHOICE = re.compile(r"(?!.*\b(?:sure|certain|know|remember|recall|wish|want|prefer|disclose|answer|say)\b)"
                             r"(?:none|never|not applicable|i (?:have |had |am |was |did |do )?(?:not|never)|i haven)\b")


def privacy_rule(rules):
    """The first rule the user wrote about privacy notices. The rules arrive with the applicant's own first."""
    return next((row for row in rules if row["action"] in {"fixed_answer", "skip"}
                 and any(re.search(r"\bprivacy\b|\bdata (?:protection|processing)\b", phrase) for phrase in row["phrases"])
                 and (row["action"] == "skip" or not re.match(r"(?:no|decline|do not)\b", normalize(row["value"])))), None)


def custom_topic_answer(field, value):
    """The rule's answer as this control accepts it, or None when it does not fit."""
    if field.get("unsupported") or field.get("multiple") or not value:
        return None
    wanted = normalize(value)
    if field["choices"]:
        exact = [choice for choice in field["choices"] if normalize(choice) == wanted]
        # "No" also selects a single option such as "No, I have not".
        leading = [choice for choice in field["choices"] if normalize(choice).startswith(wanted + " ")]
        found = exact or leading
        if not found and wanted == "no":
            # Some forms word "No" as a sentence, such as "I have not worked at Acme".
            found = [choice for choice in field["choices"] if NEGATIVE_CHOICE.match(normalize(choice))]
        return found[0] if len(found) == 1 else None
    if field["type"] in {"text", "textarea"} and len(value) <= (field.get("max_length") or 2000):
        return value
    return None


# Referrals and relationships are the applicant's own to declare in a rule; drafting still never answers them.
REFERRAL = re.compile(r"\breferr\w*|\brelatives?\b", re.I)


def custom_topic_allowed(field):
    """Custom topic rules never answer legal facts or knockout screening."""
    wording = f"{field['question']} {field.get('context', '')}"
    return rule_allowed(field) and not LEGAL_FACT.search(REFERRAL.sub(" ", wording))


# One employer under the names a posting may use for it.
EMPLOYER_NAMES = (("amazon", "aws", "amazon web services"), ("facebook", "meta", "instagram", "whatsapp"),
                  ("google", "alphabet", "youtube"))
NOT_A_NAME = {"a", "an", "any", "are", "did", "do", "have", "has", "i", "if", "in", "is", "no", "or", "our", "the",
              "this", "us", "u.s", "usa", "we", "were", "will", "would", "yes", "you", "your"}


def named_in_history(question, employer, history):
    """Whether the question names something in the applicant's work history, so a "No" would be false."""
    from screening import employment_intent, employment_like
    names = [word.rstrip(".'-") for word in re.findall(r"\b[A-Z][\w&.'-]*(?: [A-Z][\w&.'-]*)*", question)]
    if employment_like(question):
        intent = employment_intent(question, employer)
        names += [employer, *(intent[2] if intent else ())]
    known = f" {normalize(history)} "
    for name in map(normalize, names):
        if not name or name in NOT_A_NAME:
            continue
        aliases = next((group for group in EMPLOYER_NAMES
                        if any(f" {alias} " in f" {name} " for alias in group)), (name,))
        if any(f" {alias} " in known for alias in (name, *aliases)):
            return True
    return False
