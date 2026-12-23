"""Classify Greenhouse fields before selecting an answer source."""

import re
import unicodedata


STANDARD = {
    "first_name": ("IDENTITY", "first_name"), "last_name": ("IDENTITY", "last_name"),
    "preferred_first_name": ("IDENTITY", "preferred_first_name"),
    "email": ("CONTACT", "email"), "phone": ("CONTACT", "phone"),
    "ashby_current_location": ("CONTACT", "current_location"),
    "resume": ("DOCUMENTS", "resume"), "cover_letter": ("DOCUMENTS", "cover_letter"),
    "linkedin": ("LINKS", "linkedin"), "gender": ("DEMOGRAPHICS", "gender"),
    "race": ("DEMOGRAPHICS", "race"), "hispanic_ethnicity": ("DEMOGRAPHICS", "hispanic_ethnicity"),
    "veteran_status": ("DEMOGRAPHICS", "veteran_status"),
    "disability_status": ("DEMOGRAPHICS", "disability_status"),
}

ALIASES = {
    "first name": "first_name", "last name": "last_name", "email": "email",
    "preferred first name": "preferred_first_name", "preferred name": "preferred_first_name",
    "email address": "email", "phone number": "phone", "phone": "phone",
    "resume cv": "resume", "resume": "resume", "cover letter": "cover_letter",
    "linkedin profile": "linkedin", "linkedin": "linkedin", "gender": "gender",
    "veteran status": "veteran_status", "disability status": "disability_status",
}

WORK_AUTHORIZATION_PATTERN = r"\b(?:authori[sz]ed to work|work authori[sz]ation|right to work)\b"

SCOPED = (
    ("ELIGIBILITY", "requires_sponsorship", r"\b(?:sponsorship|sponsor(?:ed|ing)?\b.{0,55}\bvisa)\b", "knockout"),
    ("ELIGIBILITY", "work_authorization", WORK_AUTHORIZATION_PATTERN, "knockout"),
    ("ELIGIBILITY", "security_clearance", r"\b(?:security clearance|clearance)\b", "knockout"),
    ("ELIGIBILITY", "license", r"\b(?:licen[cs]e|licen[cs]ed)\b", "knockout"),
    ("ELIGIBILITY", "age", r"\b(?:age|years old|date of birth)\b", "knockout"),
    ("DEMOGRAPHICS", "self_identification", r"\b(?:gender|ethnic(?:ity)?|racial|race|disability|veteran|pronouns?|hispanic|latino|latina|sexual orientation|transgender)\b", "knockout"),
    ("CONSENT", "consent", r"\b(?:consent|agree|certify|attest|privacy|acknowledge)\b", "knockout"),
    ("LOGISTICS", "relocation", r"\brelocat\w*\b", "cautious"),
    ("COMPENSATION", "salary_history", r"\b(?:salary history|current salary|previous compensation)\b", "cautious"),
    ("COMPENSATION", "salary_expectation", r"\b(?:desired|expected|target|expectations?)\b.{0,45}\b(?:salary|pay|compensation)\b|\b(?:salary|compensation) expectations?\b", "cautious"),
    ("EDUCATION", "education", r"\b(?:degree|discipline|education|graduation|school)\b", "cautious"),
    ("WORK_HISTORY", "employment_history", r"\b(?:prior employment|currently employed|employer)\b|^employment (?:\d+|unbound)\b", "cautious"),
    ("REFERENCES", "references", r"\bprofessional references\b", "cautious"),
    ("EXPERIENCE_SELECTORS", "years_experience", r"\b(?:years? of experience|how many years|years? experience)\b", "cautious"),
    ("SOURCE_TRACKING", "recruitment_source", r"\bhow did you (?:hear|learn|find out)\b", "safe"),
    ("OPEN_ENDED", "why_this_company", r"^why (?:this|our) (?:company|team)\b", "safe"),
    ("OPEN_ENDED", "why_this_role", r"^(?:why (?:this|our) (?:role|position|opportunity)|what interests you)\b", "safe"),
    ("OPEN_ENDED", "ai_usage", r"\b(?:how (?:do|did|would) you|describe how you) "
     r"(?:use|incorporate|apply|leverage|validate|verify|review) (?:the output of )?(?:ai|artificial intelligence|llms?)\b"
     r"|^which (?:ai|artificial intelligence|llm) tools?\b", "safe"),
    ("OPEN_ENDED", "relevant_experience", r"\b(?:describe|summarize|tell us about)\b.{0,70}\b(?:your|relevant) (?:work )?experience\b", "safe"),
)


def normalize(label):
    text = "".join(character for character in unicodedata.normalize("NFKD", label).casefold()
                   if not unicodedata.combining(character))
    return " ".join(re.sub(r"[^\w+#]+", " ", text).split())


def normalize_label(label, help_text=""):
    label = label.replace("\u200b", "").replace("\ufeff", "")
    label = " ".join(unicodedata.normalize("NFKC", label).replace("’", "'").split())
    help_text = " ".join(unicodedata.normalize("NFKC", help_text).replace("’", "'").split())
    if help_text and label.casefold().endswith(" " + help_text.casefold()):
        label = label[:-len(help_text)].rstrip()
    label = re.sub(r"(?:\s*(?:\*|\((?:required|optional)\)|[?:.!]))+\s*$", "", label, flags=re.I)
    return normalize(label)


WORK_ARRANGEMENT_TOPICS = {"relocation": "Relocation", "onsite_work": "On-site work"}
OFFICE_PREFERENCE = "office_preference"


def office_preference_question(question):
    wording = normalize(question)
    return bool(re.fullmatch(
        r"(?:please select |please choose )?(?:which|what) (?:of (?:our|the) )?"
        r"(?:offices?|office locations?|work locations?) (?:would you (?:prefer|like)|do you prefer)"
        r"(?: to work (?:from|at|in))?", wording))


def work_arrangement_topic(question, context=""):
    wording = normalize(question)
    full = f"{wording} {normalize(context)}"
    if re.search(r"\b(?:not (?:willing|able|open|available|prepared)|without|assistance|reimbursement|"
                 r"visa|sponsor\w*|authorization|citizenship|legal|consent|remote|hybrid|"
                 r"travel|weekends?|night shifts?|overtime|security clearance|accommodation|disabilit\w*)\b", full):
        return None
    onsite = re.search(r"\b(?:on ?site|in person)\b", wording)
    relocation = re.search(r"\brelocat\w*\b", wording)
    if onsite and relocation:
        return None
    if relocation and re.search(
            r"\b(?:(?:willing|able|open|prepared) to relocat(?:e|ing)|(?:can|could|will|would) you relocate)\b", wording):
        return "relocation"
    if onsite and re.search(
            r"\b(?:(?:(?:willing|able|open|available|prepared) to|(?:can|could|will|would) you) "
            r"(?:work(?:ing)?|be|report) (?:fully )?(?:on ?site|in person)|"
            r"comfortable working (?:in an? )?(?:on ?site|in person))\b", wording):
        return "onsite_work"
    return None


def classify(field):
    label = normalize(field["question"])
    known = field.get("choice_key", "").replace("-", "_")
    key = known if known in STANDARD else ALIASES.get(label)
    if key:
        category, key = STANDARD[key]
        source = "greenhouse_known_field" if known in STANDARD else "alias_exact"
        risk = "knockout" if category == "DEMOGRAPHICS" else "safe"
        score = 1.0
    elif re.fullmatch(r"(?:start|end) date (?:month|year)", label):
        category = "EDUCATION" if known.startswith("education_") else "DATES"
        key, risk, source, score = label.replace(" ", "_"), "cautious", "alias_exact", 1.0
    elif office_preference_question(field["question"]):
        category, key, risk, source, score = "LOGISTICS", OFFICE_PREFERENCE, "cautious", "alias_contains", 0.9
    elif arrangement := work_arrangement_topic(field["question"], field.get("context", "")):
        category, key, source, score = "LOGISTICS", arrangement, "alias_contains", 0.90
        risk = "knockout" if arrangement == "onsite_work" or field["required"] else "cautious"
    else:
        source = "alias_contains"
        score = 0.90
        for category, key, pattern, risk in SCOPED:
            if re.search(pattern, label):
                if key == "relocation" and field["required"]:
                    risk = "knockout"
                break
        else:
            category, key, risk, source, score = None, None, "cautious", "unclassified", 0.0
    tier = 2 if category == "OPEN_ENDED" else 3 if category is None else 1
    return {"field_id": field["id"], "category": category, "field_key": key, "risk_level": risk,
            "default_tier": tier, "classifier_source": source, "classifier_confidence": score}


def learned_topic_label(question):
    label = re.sub(r"^(?:please )?(?:tell us about|describe|give us an example of|how (?:do|did|would) you)\s+",
                   "", question.strip(), flags=re.I)
    label = label.strip(" ?.!")
    return label[:1].upper() + label[1:84] if label else "Application question"
