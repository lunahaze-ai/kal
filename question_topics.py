"""Learn topics from unresolved question wording, independently of applicant answers."""

from hashlib import sha256

from classification import learned_topic_label, normalize


def question_key(field):
    widget = "prose" if field["type"] in {"text", "textarea"} and not field["choices"] else field["type"]
    return sha256(f"{widget}\n{normalize(field['question'])}\n{normalize(field['context'])}".encode()).hexdigest()


def learn_topics(store, fields, classifications, is_narrative, search):
    unknown = [field for field in fields if classifications[field["id"]]["category"] is None]
    if not unknown:
        return
    known = store.question_topics()
    prototypes = {row["topic_id"]: row for row in known.values() if row["prototype"] and row["widget"] == "narrative"}
    new_narratives = [field for field in unknown if is_narrative(field) and question_key(field) not in known]
    matches = search(prototypes, new_narratives) if prototypes and new_narratives else {}
    additions = {}
    for field in unknown:
        key = question_key(field)
        if key in known or key in additions:
            continue
        narrative = is_narrative(field)
        if narrative and matches is None:
            continue
        hits = (matches or {}).get(field["id"], [])
        best = hits[0] if hits else None
        next_score = hits[1]["score"] if len(hits) > 1 else 0
        similar = prototypes.get(best["source"]) if best and best["score"] >= .84 and best["score"] - next_score >= .045 else None
        topic = similar["topic_id"] if similar else "learned_" + key[:20]
        label = similar["label"] if similar else learned_topic_label(field["question"])
        additions[key] = (key, topic, label, field["question"], "narrative" if narrative else field["type"], int(not similar))
    saved = store.remember_question_topics(additions.values()) if additions else {}
    for field in unknown:
        key = question_key(field)
        row = known.get(key) or saved.get(key)
        if not row:
            classifications[field["id"]].update(category="LEARNED_TOPIC", topic_label=learned_topic_label(field["question"]),
                                                default_tier=2, classifier_source="topic_pending")
            continue
        created = key in saved and row["prototype"]
        score = ((matches or {}).get(field["id"]) or [{}])[0].get("score", 0)
        classifications[field["id"]].update(
            category="LEARNED_TOPIC", field_key=row["topic_id"], topic_label=row["label"], default_tier=2,
            classifier_source="new_topic" if created else "topic_exact" if key in known else "topic_similarity",
            classifier_confidence=0.0 if created else 1.0 if key in known else score)
