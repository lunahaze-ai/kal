"""Confirmed decision parsing and scope matching for the native host."""

import json
import re
import unicodedata

from classification import WORK_AUTHORIZATION_PATTERN


def normalized(value):
    if not isinstance(value, str):
        raise ValueError("Decision labels must be strings.")
    visible = value.replace("\u200b", "").replace("\ufeff", "")
    return " ".join(unicodedata.normalize("NFKC", visible).casefold().split())


def question_key(field):
    if not isinstance(field, dict) or set(field) != {"question", "choices", "context"}:
        raise ValueError("Provide the exact question, visible choices and question context.")
    question, context = normalized(field["question"]), normalized(field["context"])
    if not isinstance(field["choices"], list):
        raise ValueError("Provide the visible choices as a list, or [] for a text field.")
    choices = sorted(map(normalized, field["choices"]))
    if not question or any(not choice for choice in choices) or len(set(choices)) != len(choices):
        raise ValueError("Provide an unambiguous question and distinct, nonempty choice labels.")
    return json.dumps([question, choices, context], ensure_ascii=False)


def keyword_question(question):
    """Normalize question framing while retaining the words that qualify the answer."""
    question = normalized(question).replace("’", "'")
    question = re.sub(r"^(?:please )?(?:(?:what|which) (?:is|are) |what's |(?:provide|enter|specify|list) )?", "", question)
    question = re.sub(r"^(?:your|the applicant's) ", "", question)
    question = re.sub(r"\b(?:job title|job role|position title|position)\b", "role", question)
    question = re.sub(r"\b(?:currently|present)\b", "current", question)
    question = re.sub(r"\b(?:company|employer) name\b", "employer", question)
    question = re.sub(r"\bcurrent company\b", "current employer", question)
    question = re.sub(r"\b(?:e-mail|email address)\b", "email", question)
    question = re.sub(r"\b(?:telephone|phone number)\b", "phone", question)
    question = re.sub(r"\bin the (?:u\.?s\.?a?\.?|united states of america)(?=[?. ]|$)", "in the united states", question)
    return tuple(question.rstrip("?. ").split())


US_WORK = r"(?:the )?(?:u\.?s\.?a?|united states(?: of america)?)"
POSTING_AUTHORIZATION = re.compile(
    r"(?:are you (?:currently )?(?:legally )?authori[sz]ed to work|do you (?:currently )?have legal work authori[sz]ation) in (?:"
    r"the country (?:where (?:this|the) (?:job|role|position) is (?:located|based)|where you are applying for employment"
    r"|for which you are applying|listed for employment)|(?:this|the) (?:job|role|position)'s country)\??")
US_ELIGIBILITY = {
    "us-work-authorization": re.compile(
        rf"(?:are you (?:currently )?(?:legally )?authori[sz]ed to work(?: lawfully)?"
        rf"|do you (?:currently )?have legal work authori[sz]ation) in {US_WORK}"),
    # Unrestricted authorization: any employer, all employers, or no restrictions, with or without "full-time".
    "us-all-employers-full-time-authorization": re.compile(
        rf"are you (?:currently )?(?:legally )?authori[sz]ed to work(?: lawfully)? (?:"
        rf"for (?:all|any) employers? in {US_WORK}(?: on a full[- ]time basis)?"
        rf"|in {US_WORK} for (?:all|any) employers?(?: on a full[- ]time basis)?(?: without (?:any )?restrictions)?"
        rf"|in {US_WORK} without (?:any )?restrictions)"),
    "us-employment-sponsorship": re.compile(
        rf"(?:will you (?:now or in the future )?(?:require|need) (?:employment )?(?:visa )?sponsorship"
        rf"(?: for employment(?: visa status)?)? (?:to work )?in {US_WORK}(?: now or in the future)?"
        rf"|do you (?:require|need) (?:employment )?(?:visa )?sponsorship (?:to work )?in {US_WORK} now or in the future)"),
}


def eligibility_wording(question):
    """Common phrasings of the same U.S. eligibility fact, rewritten to the recognized form."""
    wording = normalized(question).rstrip("?. ").replace(",", "")
    # Examples in parentheses, such as "(e.g. H-1B visa status etc.)", do not change the fact.
    wording = re.sub(r"\s*\((?:e\.?g\.?|i\.?e\.?|such as|including)\b[^)]*\)", "", wording)
    # "Do you require or will you require" asks about now and the future.
    wording = re.sub(r"^do you (?:currently )?(require|need) or will you (?:in the future )?(?:require|need)\b",
                     r"will you now or in the future \1", wording)
    wording = re.sub(r"\bto (?:legally|lawfully) work\b|\bto work (?:legally|lawfully)\b", "to work", wording)
    # Naming the hiring company ("... in the United States for TORC Robotics") asks the same question.
    # "For any employer" or "for all employers" is a different, unrestricted fact and stays as written.
    return re.sub(rf"( in {US_WORK}) for (?!(?:all|any)\b)[\w .&'’-]{{1,80}}$", r"\1", wording)


# Words a sponsorship question can use without changing what it asks. Anything else, such as "without", "not" or
# another country, leaves the question unrecognized.
SPONSORSHIP_WORDS = frozenset((
    "a additional america an any applying are at authorisation authorization case commence company continued country currently "
    "do e-3 employ employer employment etc ever extend f-1 for future h-1b h1-b h1b immigration in lawfully legally maintain "
    "me need new now o-1 obtain of or order permit petition point require retain right sponsor sponsorship states status "
    "support the time tn to transfer u.s u.s.a united us usa visa where will within work would you your").split())


def sponsorship_region(question):
    """For "will you now or in the future need sponsorship": "us", "posting" when no country is named, else None."""
    text = normalized(question).replace("*", "")
    # Reassurance or definitions after the question do not change it.
    text = re.sub(r"\?\s*(?:responding|answering|please note|note:|[^\w\s]?sponsorship[^\w\s]? (?:includes|means)|"
                  r"[\w ]{1,40} supports (?:visa )?sponsorship).*$", "?", text, flags=re.S)
    us = bool(re.search(r"(?<![\w.])(?:u\.s\.(?:a\.)?|usa?|united states|h-?1-?b)(?!\w)", text))
    text = re.sub(r"\s*\((?:e\.?g\.?|i\.?e\.?|such as|including|for example|sponsor)(?![\w])[^)]*\)", "", text)
    text = text.replace(",", " ").rstrip("?. ")
    text = re.sub(r"\b(?:(?:in|for) (?:the country (?:where|in which) (?:this|the) (?:job|role|position) is (?:located|based)|"
                  r"the country (?:listed for employment|where you are applying to work)|"
                  r"this country|your (?:current )?location|this (?:role|position)))\b",
                  "", text)
    # A hiring company's name ("to work for Acme", "sponsorship from Acme") asks the same question.
    text = re.sub(r"\bto work (?:for|at) (?!(?:all|any)\b)[\w .&'’-]{1,60}$", "to work", text)
    text = re.sub(r"\bsponsorship from [\w.&'’-]+(?: ai| inc\.?)?(?= |$)", "sponsorship", text)
    words = [word.strip(".") for word in text.split()]
    has_sponsor_signal = "sponsor" in normalized(question) or {"work", "permit"} <= set(words)
    if (not re.match(r"(?:will|do|would) you\b", text) or not has_sponsor_signal
            or not {"require", "need"} & set(words) or "future" not in words
            or not {"now", "currently"} & set(words) or not set(words) <= SPONSORSHIP_WORDS):
        return None
    return "us" if us else "posting"


OTHER_PLACES = re.compile(
    r"\b(?:canada|canadian|mexico|brazil|latin america|united kingdom|uk|britain|london|ireland|europe|european|eu|emea|"
    r"germany|france|spain|italy|netherlands|poland|sweden|switzerland|israel|dubai|emirates|africa|india|china|japan|"
    r"korea|singapore|malaysia|philippines|vietnam|australia|new zealand|apac|toronto|vancouver)\b")


def sponsorship_ask(question):
    """What a work-visa sponsorship question asks: (kind, names_us), or None when that is not clear.

    kind is "needs" (will you need it) or "without" (can you work without it).
    """
    text = normalized(question).replace("*", "")
    text = re.sub(r"\?\s*(?:responding|answering|please note|note:|[^\w\s]?sponsorship[^\w\s]? (?:includes|means)|"
                  r"[\w ]{1,40} supports (?:visa )?sponsorship).*$", "?", text, flags=re.S)
    if "sponsor" not in text or OTHER_PLACES.search(text) or re.search(
            r"security clearance|executive sponsor|scholarship|sponsored (?:ads?|content|products?|research)", text):
        return None
    us = bool(re.search(r"(?<![\w.])(?:u\.s\.(?:a\.)?|u\.?s\.?a?|united states|h-?1-?b)(?![\w])", text))
    # A request for details after the question is a follow-up to it, not part of what it asks.
    text = re.sub(r"\?\s*if (?:yes|so)\b.*$", "?", text, flags=re.S)
    if ("?" in text.rstrip("?. ")
            or not re.search(r"visa|immigration|h-?1-?b|employ|to work|work (?:authori|permit|in )|authori[sz]|"
                             r"(?:requir|need)\w* (?:\S+ ){0,3}sponsorship|sponsorship (?:now|currently|in the future)", text)
            or not re.match(r"(?:(?:will|do|would|are|does|can|is) you|you will|i (?:am|will|do|would|can)|"
                            r"please confirm)\b", text)):
        return None
    without = re.search(r"\bwithout (?:(?!restriction)\S+ ){0,7}?(?:the )?sponsor|\bwithout (?:\S+ ){0,3}?(?:need|requir)\w* "
                        r"(?:\S+ ){0,6}?sponsor|\b(?:not|don't|won't) (?:\S+ ){0,3}?(?:require|need) (?:\S+ ){0,6}?sponsor", text)
    if without:
        # "Will you require sponsorship, or can you work without it" asks two opposite things.
        mixed = re.match(r"(?:will|do|would) you (?:\S+ ){0,6}?(?:require|need)\b", text)
        return None if mixed or re.search(r"\bnot \b.*\bwithout\b", text) else ("without", us)
    if re.search(r"\b(?:not|never)\b", text) or re.match(r"are you (?:\S+ ){0,3}?(?:authori[sz]ed|eligible)\b", text):
        return None
    needs = re.search(r"(?:requir|need)\w*\b.{0,100}?sponsor|sponsor\w*\b.{0,40}?(?:required|needed)", text)
    return ("needs", us) if needs else None


def declared_sponsorship(question):
    """The answer meaning "I need no sponsorship", whatever country or wording; None when it asks something else.

    "No" to needing sponsorship, "Yes" to being able to work without it.
    """
    text = normalized(question).replace("*", "")
    text = re.sub(r"\?\s*(?:responding|answering|please note|note:|[^\w\s]?sponsorship[^\w\s]? (?:includes|means)|"
                  r"[\w ]{1,40} supports (?:visa )?sponsorship|if (?:yes|so)\b).*$", "?", text, flags=re.S)
    if "sponsor" not in text or re.search(
            r"security clearance|executive sponsor|scholarship|sponsored (?:ads?|content|products?|research)", text):
        return None
    if re.fullmatch(r"(?:(?:employment|work|immigration|visa|employer) )*sponsorship"
                    r"(?: (?:requirements?|needs?|status|required|needed))?"
                    r"|(?:is |will )?(?:visa |employment visa )?sponsorship (?:be )?(?:required|needed)(?: for you)?"
                    r"|(?:what are your |your )?(?:visa )?sponsorship (?:requirements|needs)"
                    r"|(?:do|will|would) you (?:now or in the future )?need (?:to be )?sponsored",
                    text.strip(" :?.")):
        return "No"
    if re.match(r"(?:if|what|which|how|when|why|describe|please (?:describe|explain|specify|list|provide))\b", text):
        return None
    if re.search(r"\bwithout (?:(?!restriction)\S+ ){0,7}?(?:the )?sponsor|\bwithout (?:\S+ ){0,3}?(?:need|requir)\w* "
                 r"(?:\S+ ){0,6}?sponsor|\b(?:not|don't|won't) (?:\S+ ){0,3}?(?:require|need) (?:\S+ ){0,6}?sponsor", text):
        # "Yes" here also claims the right to work, which is only known for the United States.
        mixed = re.match(r"(?:will|do|would) you (?:\S+ ){0,6}?(?:require|need)\b", text)
        return None if mixed or OTHER_PLACES.search(text) else "Yes"
    # "Are you authorized ... and will you need sponsorship" asks two things with opposite answers.
    if re.match(r"are you (?:\S+ ){0,3}?(?:authori[sz]ed|eligible)\b", text):
        return None
    return "No" if re.search(r"(?:requir|need)\w*\b.{0,120}?sponsor|sponsor\w*\b.{0,60}?(?:required|needed)|"
                             r"sponsorship.{0,40}?\b(?:now|future)\b", text) else None


def us_eligibility_key(question):
    wording = eligibility_wording(question)
    if sponsorship_region(question) == "us":
        return "us-employment-sponsorship"
    # The sponsorship fact covers both timeframes. A present-only question is a different fact.
    return next((key for key, pattern in US_ELIGIBILITY.items()
                 if (key != "us-employment-sponsorship" or "now or in the future" in wording)
                 and pattern.fullmatch(wording)), None)


def us_authorization_fact(question, job_country):
    if POSTING_AUTHORIZATION.fullmatch(question):
        return "us-work-authorization" if job_country == "US" else None
    fact = us_eligibility_key(question)
    return fact if fact in {"us-work-authorization", "us-all-employers-full-time-authorization"} else None


STANDARD_PATTERNS = {
    "us-work-authorization": (
        "Currently authorized to work lawfully in the United States",
        ("Are you legally authorized to work in the United States?",
         "Are you authorized to work in the United States?",
         "Are you authorized to work lawfully in the United States?",
         "Are you currently authorized to work in the United States?"),
    ),
    "us-all-employers-full-time-authorization": (
        "Currently authorized to work for all employers in the United States on a full-time basis", (),
    ),
    "us-citizenship": ("U.S. citizenship", ("Are you a U.S. citizen?",)),
    "standard-employment-background-check": (
        "Willing to undergo a standard employment background check",
        ("Are you willing to undergo a standard employment background check?",),
    ),
    "professional-references": (
        "Willing to provide professional references during hiring",
        ("Are you willing to provide professional references during hiring?",),
    ),
    "us-employment-sponsorship": (
        "Requires U.S. employment visa sponsorship now or in the future",
        ("Will you now or in the future require sponsorship for employment visa status?",
         "Do you require visa sponsorship now or in the future?"),
    ),
}


def confirmed_blocks(applicant, content, file, kind="application-decision"):
    marker = re.compile(rf"^\x60{{3}}{re.escape(kind)}[ \t]*\n(.*?)^\x60{{3}}[ \t]*$", re.M | re.S)
    for block in marker.finditer(content):
        decision = json.loads(block[1])
        if decision.get("status") == "confirmed" and normalized(decision["applicant"]) == normalized(applicant):
            yield decision, {"file": file, "line": content.count("\n", 0, block.start()) + 1}


def pattern_matches(applicant, path, content, key):
    question, choices, context = json.loads(key)
    for identifier, (fact, aliases) in STANDARD_PATTERNS.items():
        candidate = question
        if identifier == "us-work-authorization":
            candidate = re.sub(r" in the (?:us|u\.s\.|usa|u\.s\.a\.|united states of america)(\??)$",
                               r" in the united states\1", question).removesuffix("?") + "?"
        if candidate in map(normalized, aliases) or us_eligibility_key(question) == identifier:
            pattern = {"id": identifier, "fact": fact}
            yield pattern, choices == ["no", "yes"] and not context
    for definition, source in confirmed_blocks(applicant, content, path.name, "application-decision-pattern"):
        identifier = definition["id"]
        fact = definition["fact"]
        aliases = definition["equivalent_questions"]
        field_question, expected_choices, expected_context = json.loads(question_key(definition["field"]))
        if (not isinstance(identifier, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", identifier)
                or not normalized(fact) or expected_choices != ["no", "yes"]
                or not isinstance(aliases, list) or any(not normalized(alias) for alias in aliases)):
            raise ValueError("A confirmed pattern requires a stable ID, a standing fact, and plain Yes/No choices.")
        if question == field_question or question in map(normalized, aliases):
            pattern = {"id": identifier, "fact": fact, "definition": source}
            yield pattern, choices == expected_choices and context == expected_context


def standing_answers(content):
    in_answers = not re.search(r"^#{1,2}\s+application answers[ \t]*$", content, re.M | re.I)
    legacy_table = in_answers
    for line, text in enumerate(content.splitlines(), 1):
        heading = re.match(r"^#{1,2}\s+(.+)$", text)
        if heading and not legacy_table:
            in_answers = normalized(heading[1]) == "application answers"
        if not in_answers or not text.lstrip().startswith("|"):
            continue
        cells = text.strip().strip("|").split("|")
        if len(cells) == 2 and normalized(cells[1]) in {"no", "yes"}:
            yield normalized(cells[0]), cells[1].strip(), line


def decision_scope(decision, posting):
    scope = decision["scope"]
    if scope == "posting" and (not posting["tenant"] or not posting["requisition"]
                               or normalized(decision["tenant"]) != normalized(posting["tenant"])
                               or decision["requisition"] != posting["requisition"]
                               or decision.get("platform", posting.get("platform")) != posting.get("platform")):
        return None
    if scope == "employer" and normalized(decision["employer"]) != normalized(posting["employer"]):
        return None
    return {"applicant": 0, "employer": 1, "posting": 2}[scope]


def remembered_blocks(records):
    for record in records:
        yield record, {"file": f"Answer memory {record['memory_id']}", "line": 1}


def compatible_choices(saved, live):
    return saved == live or bool(saved and live and set(saved) <= set(live))


SELF_IDENTIFICATION_TOPICS = {
    "gender-identity": {"gender identity", "how would you describe your gender identity", "what is your gender identity"},
    "race-ethnicity": {"race", "race/ethnicity", "race / ethnicity", "race and ethnicity", "please identify your race",
                       "how would you describe your racial/ethnic background"},
    "pronouns": {"pronoun", "pronouns", "your pronouns", "preferred pronouns", "what are your pronouns"},
    "sexual-orientation": {"sexual orientation", "how would you describe your sexual orientation",
                           "how do you identify your sexual orientation", "what is your sexual orientation"},
}


def self_identification_topic(question):
    wording = normalized(question).rstrip("?. ")
    return next((topic for topic, labels in SELF_IDENTIFICATION_TOPICS.items() if wording in labels), None)


def decision_candidates(applicant, sources, posting, key, remembered=(), sqlite_lookup=None, *, allow_extra_choices=True):
    question, choices, context = json.loads(key)
    signature = keyword_question(question)
    fact_key = us_eligibility_key(question) if not context else None
    authorization_fact = us_authorization_fact(question, posting.get("job_country")) if not context else None
    authorization = re.search(WORK_AUTHORIZATION_PATTERN, question)
    for path, content in sources:
        if path.name == f"{applicant} - Application.md":
            for pattern, applicable in pattern_matches(applicant, path, content, key):
                if applicable:
                    expected = normalized(pattern["fact"])
                    for fact, answer, line in standing_answers(content):
                        if fact == expected:
                            yield 0, answer, {"file": path.name, "line": line}, pattern
    entries = [item for path, content in sources for item in confirmed_blocks(applicant, content, path.name)]
    for decision, source in (*entries, *remembered_blocks(remembered)):
        saved_question, saved_choices, saved_context = json.loads(question_key(decision["field"]))
        memory = "memory_id" in decision
        authorization_match = (memory and authorization_fact and saved_choices == ["no", "yes"] and not saved_context
                               and authorization_fact == us_authorization_fact(saved_question, decision.get("job_country")))
        exact = (saved_question, saved_choices, saved_context) == (question, choices, context)
        if not exact:
            if (not memory or saved_context != context
                    or not (authorization_match or (fact_key and saved_choices == ["no", "yes"] and fact_key == us_eligibility_key(saved_question))
                            or (signature and signature == keyword_question(saved_question)))):
                if memory and sqlite_lookup is not None and authorization and re.search(WORK_AUTHORIZATION_PATTERN, saved_question):
                    rejected = sqlite_lookup.setdefault("rejected", {})
                    reason = "scope" if decision_scope(decision, posting) is None else "authorization_wording"
                    rejected[reason] = rejected.get(reason, 0) + 1
                continue
            source = {**source, "keyword_match": True}
        rank = decision_scope(decision, posting)
        answer = decision["answer"]
        if not isinstance(answer, str) or not normalized(answer):
            continue
        choices_match = saved_choices == choices or (allow_extra_choices and compatible_choices(saved_choices, choices))
        if (rank is None and authorization_match and decision["scope"] == "posting"
                and decision.get("status") == "confirmed" and decision.get("origin") == "offerpath-memory"):
            rank = -1
            source = {**source, "keyword_match": True, "reused_posting_fact": True}
        rejection = ("scope" if rank is None else "choices" if not choices_match
                     or (choices and normalized(answer) not in choices) else None)
        if rejection:
            if memory and sqlite_lookup is not None:
                rejected = sqlite_lookup.setdefault("rejected", {})
                rejected[rejection] = rejected.get(rejection, 0) + 1
            continue
        if memory:
            source = {**source, "memory_scope": decision["scope"]}
        if authorization_match:
            source = {**source, "authorization_fact_match": True}
        if exact and rank == 0 and decision.get("origin") in {"offerpath-review", "offerpath-memory"}:
            rank = 0.5
        yield rank, answer.strip(), source, None


def source_text(setup, progress):
    return [(path, path.read_text(encoding="utf-8-sig")) for path in (setup, progress) if path.is_file()]
