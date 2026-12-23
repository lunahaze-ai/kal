"""Interpret recurring screening questions without widening their factual scope."""

import re

import application_decisions as decisions
from classification import WORK_AUTHORIZATION_PATTERN


DISCOVERY = re.compile(
    r"(?:\b(?:how|where|(?:through )?(?:which|what) (?:recruit\w+ )?(?:channel|source|platform))\b.{0,100}"
    r"\b(?:hear(?:d)? (?:about|of)|learn(?:ed)? (?:about|of)|find out about|"
    r"(?:find|found|discover(?:ed)?|see|saw) (?:us\b|(?:this|our|the) (?:company|job|role|opening|position|opportunity|posting|listing|vacancy|ad)\b)|"
    r"come across|led you|brought|directed)\b|"
    r"^(?:application|recruitment|recruiting|job|referral) source\b|"
    r"^source (?:of (?:application|recruitment)|for this (?:job|position|opportunity))\b)")

SOURCE_EXCLUSIONS = re.compile(r"\b(?:referral|referred|employee|recruiter|worked|employment|campus|friend|family|"
                               r"agency|internal|alumni|partner|contractor|client)\b")
GENERIC_SOURCES = (
    {"job board", "online job board", "online job search", "job search website", "job posted online", "job posting site",
     "job search site", "job site", "other job board", "other job boards", "other job site"},
    {"online", "internet", "web search", "online search", "other online source", "other website", "website", "web",
     "recruiting website", "social media"},
    {"other", "other source", "other recruitment source"},
)

EMPLOYMENT = re.compile(
    r"^(?:(?:are you|were you|have you been|have you ever been)\s+(?P<state>.+)|"
    r"(?:do you|did you|have you)\s+(?P<work>.+))\??$")
RELATIONSHIP = re.compile(r"\b(?:work(?:ed|ing)? (?:directly )?(?:for|at)|employ(?:ed|ment) (?:by|with|at)|"
                          r"(?:an? )?(?:current or former )?employee (?:of|at|with))\s+(?P<name>.+)$")
SUFFIX_EMPLOYEE = re.compile(r"^(?P<name>.+?)\s+(?:employee|staff member)$")
EMPLOYEE_REFERRAL = re.compile(r"(?:were you|have you been) referred by (?:an? )?(?:current )?employee"
                               r"(?: of (?:the|this|our) company)?\??")
OTHER_RELATIONSHIPS = re.compile(r"\b(?:relatives?|family|spouse|referr\w*|contract\w*|consult\w*|vendor|clients?|"
                                 r"partner|volunteer|intern|affiliate|subsidiar\w*|parent company|related entities)\b")
PRIVACY_NOTICE = re.compile(r"\b(?:privacy (?:policy|notice|statement)|(?:personal |applicant |candidate )?data processing notice)\b")
SENSITIVE_CONSENT = re.compile(r"\b(?:biometric\w*|facial geometry|voiceprints?|facial recognition|identity verification|"
                               r"fraud detection|sensitive (?:personal )?(?:data|information))\b")
CONSENT_LANGUAGE = re.compile(r"\b(?:consent|agree|authorize|permit|allow|acknowledge|read|reviewed|read and understood)\b")
ADDITIONAL_TERMS = re.compile(r"\b(?:arbitration|waiver|release of claims|background check|marketing|advertis\w*|"
                              r"talent pool|certif\w*|attest\w*|sell (?:my|your) (?:information|data)|"
                              r"terms (?:of use|of service|and conditions))\b")
DECLINE_CONSENT = re.compile(r"(?:no(?:[, .–—-]+(?:i )?(?:do not|don't) (?:consent|agree|authorize|permit)(?: to .+?)?)?"
                             r"|(?:i )?(?:do not|don't|decline to) (?:consent|agree|authorize|permit)(?: to .+?)?"
                             r"|(?:i )?decline|opt out)\.?")
ACCEPT_NOTICE = re.compile(r"(?:yes(?:[, .–—-]+i (?:have )?(?:read|reviewed|acknowledge|agree to|accept) .+)?"
                           r"|i (?:have )?(?:read|reviewed|acknowledge|agree to|accept) .+|agree|accept|acknowledge)\.?")


AGREEMENT_BOX = re.compile(r"\bi (?:hereby )?(?:consent|agree|acknowledge|certify|attest|confirm|understand|authorize|accept|"
                           r"declare|affirm|have read)\b|\b(?:consent|agree) to\b|"
                           r"\bby (?:checking|clicking|selecting|ticking)\b[^.]{0,80}\b(?:consent|agree|acknowledge|certify|confirm)")
# Biometrics need their own authorization; marketing-style opt-ins and refusals are never ticked for the applicant.
NEVER_AUTO_AGREE = re.compile(r"\b(?:biometric\w*|facial geometry|voiceprints?|facial recognition|marketing|advertis\w*|"
                              r"newsletter|sms|text messages?|talent (?:pool|community)|future (?:job )?(?:opportunit\w*|openings?|roles?)|"
                              r"sell (?:my|your)|do not (?:consent|agree)|don't (?:consent|agree)|opt[ -]out|decline)\b")


def required_agreement(question, context=""):
    wording = f"{decisions.normalized(question)} {decisions.normalized(context)}".replace("’", "'")
    return bool(AGREEMENT_BOX.search(wording)) and not NEVER_AUTO_AGREE.search(wording)


# A privacy notice named as such, so a question about privacy work or skills is not mistaken for one.
NOTICE_NAME = re.compile(r"\b(?:privacy|data protection|data processing)(?: and [a-z]+)? "
                         r"(?:notice|policy|statement|consent|acknowledg\w*)")
ACKNOWLEDGE_VERB = r"(?:read|reviewed|acknowledg\w*|agree\w*|accept\w*|confirm\w*|consent\w*|understand|understood)"
ACCEPTING_OPTION = re.compile(rf"(?:yes\b\W*)?(?:i (?:have |hereby )?)?{ACKNOWLEDGE_VERB}\b.*")
ASKS_TO_ACKNOWLEDGE = re.compile(rf"^{ACKNOWLEDGE_VERB}\b|\b(?:please|i|you|have you|do you)\b[^.?]{{0,60}}\b{ACKNOWLEDGE_VERB}\b")
REFUSES = re.compile(r"\b(?:not|never|don't|do not|decline|disagree|refuse|opt[ -]out)\b")


def privacy_acknowledgment(field):
    """The value that acknowledges a recruiting privacy notice on this control, or None if that is not what it asks."""
    if field.get("unsupported") or field["type"] not in {"checkbox", "radio", "select"}:
        return None
    question = decisions.normalized(field["question"]).replace("’", "'")
    wording = f"{question} {decisions.normalized(field.get('context', ''))}"
    # Anything bundled with the notice (marketing, arbitration, biometrics and the like) stays with the applicant.
    if (not NOTICE_NAME.search(wording) or SENSITIVE_CONSENT.search(wording) or ADDITIONAL_TERMS.search(wording)
            or NEVER_AUTO_AGREE.search(question)):
        return None
    asks = bool(ASKS_TO_ACKNOWLEDGE.search(question))
    if field["type"] == "checkbox" and not field.get("multiple"):
        return "checked" if asks or NOTICE_NAME.search(question) else None
    accepting = []
    for choice in field["choices"]:
        label = decisions.normalized(choice).replace("’", "'")
        if (not REFUSES.search(label) and not NEVER_AUTO_AGREE.search(label) and not ADDITIONAL_TERMS.search(label)
                and (ACCEPTING_OPTION.fullmatch(label) or asks and label.rstrip(".") == "yes")):
            accepting.append(choice)
    if len(accepting) != 1:
        return None
    return accepting if field.get("multiple") else accepting[0]


def consent_intent(question, context=""):
    prompt = decisions.normalized(question)
    wording = f"{prompt} {decisions.normalized(context)}"
    request = re.match(r"^(?:may|can) (?:we|the employer) (?:collect|use|process|disclose|share)\b", prompt)
    if SENSITIVE_CONSENT.search(wording):
        if ADDITIONAL_TERMS.search(wording):
            return "review"
        return "sensitive" if request or re.match(r"^(?:do|would|will|can) you (?:consent|agree|authorize|permit|allow)\b", prompt) \
            or re.match(r"^(?:please )?(?:provide|give|indicate) (?:your )?consent\b", prompt) else "review"
    if PRIVACY_NOTICE.search(wording) and CONSENT_LANGUAGE.search(prompt):
        return "review" if ADDITIONAL_TERMS.search(wording) else "privacy"
    return None


def discovery_intent(question, employer=""):
    question = decisions.normalized(question)
    named = re.fullmatch(r"(?:how|where) (?:did you|have you) (?:find|discover|see) (.+?)[?.]?", question)
    return bool((DISCOVERY.search(question) or (named and employer and same_organization(named[1], employer)))
                and not re.search(r"\b(?:referral code|employee name|who referred you)\b", question))


def source_label(label):
    return re.sub(r"[^\w]+", " ", decisions.normalized(label)).strip()


def recruitment_choice(choices, employer, source=None):
    ranked = [[], [], [], [], []]
    company = organization(employer)
    for choice in choices:
        label = source_label(choice)
        if SOURCE_EXCLUSIONS.search(label):
            continue
        if source and label == source_label(source):
            return choice
        if (label in {"website", "company site", "careers", "careers page", "career site"}
             or (re.search(r"\b(?:careers?|employment) (?:site|page|website|portal|center)\b", label)
             or re.search(r"\b(?:company|employer|corporate|official|our) (?:careers? )?(?:website|site|web page)\b", label)
             or (company and label.startswith(company + " ") and label.endswith(("site", "website", "careers"))))):
            ranked[0].append(choice)
        elif re.search(r"\bglassdoor\b", label):
            ranked[1].append(choice)
        else:
            for rank, labels in enumerate(GENERIC_SOURCES, 2):
                if label in labels:
                    ranked[rank].append(choice)
                    break
    return next((group[0] for group in ranked if group), None)


def organization(name):
    return re.sub(r"\s+(?:inc|llc|ltd|corp|corporation|limited)$", "", source_label(name))


def same_organization(left, right):
    first, second = organization(left), organization(right)
    if not first or not second:
        return False
    if first == second:
        return True
    shorter, longer = sorted((first, second), key=len)
    parts = [part for part in longer.split() if part not in {"and", "of", "the"}]
    return len(parts) >= 2 and len(shorter) >= 2 and shorter == "".join(part[0] for part in parts)


def hiring_organization(name, employer):
    short, full = organization(name), organization(employer)
    if same_organization(name, employer) or (len(short) >= 4 and full.startswith(short + " ")
                                             and short not in {"the", "united", "general"}):
        return employer
    return name


def employment_choices(labels):
    literal = {}
    for label in labels:
        normalized = decisions.normalized(label).rstrip(".")
        match = re.fullmatch(r"(yes|no)(?:\s*[,–—-]\s*(i (?:am|have|did|do)(?: not)?))?", normalized)
        if not match or match[1] in literal or (match[2] and match[2].endswith(" not") != (match[1] == "no")):
            return {}
        literal[match[1]] = label
    return literal


def employment_intent(question, employer):
    """Return time period, polarity and referenced organizations, or no supported interpretation."""
    wording = decisions.normalized(question).rstrip(" ?.")
    if re.search(WORK_AUTHORIZATION_PATTERN, wording):
        return None
    match = EMPLOYMENT.fullmatch(wording)
    if not match:
        return None
    if not re.search(r"\b(?:employee|employed|employment|work|worked|working)\b", wording):
        return None
    phrase = re.sub(r"\s+\((?:an? |its |their )?(?:named )?(?:subsidiary|affiliate)\)", "", wording)
    if OTHER_RELATIONSHIPS.search(phrase):
        return None
    negative = bool(re.search(r"\b(?:never|not)\b", phrase))
    past = bool(re.search(r"\b(?:ever|previously|former|formerly|past|worked)\b", phrase) or phrase.startswith(("have ", "did ", "were ")))
    current = bool(re.search(r"\b(?:current|currently|now)\b", phrase))
    period = "ever" if past and (current or re.search(r"\b(?:ever|never|at any time)\b", phrase)
                                  or phrase.startswith(("have you worked", "have you been"))) \
        else "former" if past else "current"
    if phrase.endswith((" work here", " worked here", " working here")):
        names = [employer]
    else:
        relationship = RELATIONSHIP.search(phrase)
        if not relationship:
            state = EMPLOYMENT.fullmatch(phrase)["state"] or ""
            state = re.sub(r"\b(?:currently|ever|previously|formerly|never|not|an?)\b|\b(?:or have you ever been)\b", " ", state)
            state = re.sub(r"\s+", " ", state).strip()
            relationship = SUFFIX_EMPLOYEE.fullmatch(state)
        if not relationship:
            return None
        organizations = re.sub(r"^any of the following (?:companies|organizations|employers)\s*:\s*", "", relationship["name"])
        # "worked for Acme before" asks about Acme.
        organizations = re.sub(r"\s+(?:before|previously|in the past)$", "", organizations)
        names = re.split(r",\s+(?:(?:and|or)\s+)?|\s+or\s+|\s*/\s*", organizations)
        names = [employer if name in {"us", "the company", "this company", "our company", "our organization", "this organization"}
                 else name for name in names]
    if not all(names) or any(not re.fullmatch(r"[\w][\w .,&'’()-]{0,119}", name) for name in names):
        return None
    return period, negative, list(dict.fromkeys(hiring_organization(name, employer) for name in names))


def employment_like(question):
    wording = decisions.normalized(question)
    return bool(not re.search(WORK_AUTHORIZATION_PATTERN, wording) and not EMPLOYEE_REFERRAL.fullmatch(wording)
                and re.search(r"^(?:are|were|have|did|do) you\b", wording)
                and re.search(r"\b(?:employee of|employee at|(?:an? |former )[\w -]+ employee|worked (?:for|at|here)|"
                              r"work (?:for|at|here)|employ(?:ed|ment) (?:by|with|at)|working (?:for|at|here))\b", wording))


def applicable_employment(period, declared_period, employed):
    if period == declared_period:
        return True
    return (period == "ever" and employed) or (declared_period == "ever" and not employed)
