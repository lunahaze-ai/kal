"""Local vector retrieval for screened professional evidence."""

from array import array
from hashlib import sha256
import json
from pathlib import Path
from threading import Lock


MODEL = "BAAI/bge-small-en-v1.5"
DIMENSIONS = 384
EVIDENCE_THRESHOLD = 0.50


def answer_embedding_version(search_text):
    return sha256((MODEL + search_text).encode()).hexdigest()


class EvidenceIndex:
    def __init__(self, store):
        self.store = store
        self.cache_dir = Path(store.path).parent / "models"
        self.lock = Lock()
        self.model = None

    def get_model(self):
        if self.model is None:
            from fastembed import TextEmbedding
            self.model = TextEmbedding(model_name=MODEL, cache_dir=str(self.cache_dir),
                                       threads=2, local_files_only=True)
        return self.model

    def index_answer(self, applicant, row):
        with self.lock:
            vector, = self.answer_vectors(applicant, [row], self.get_model())
        return len(vector) == DIMENSIONS * array("f").itemsize

    def rank_answer_aliases(self, fields):
        with self.lock:
            model = self.get_model()
            aliases = self.store.alias_vectors()
            missing = [(key, alias) for key, alias, cached in aliases if not cached]
            generated = [(array("f", vector).tobytes(), key, alias) for (key, alias), vector in zip(
                missing, model.passage_embed([alias for _, alias in missing], batch_size=32), strict=True)] if missing else []
            if generated:
                self.store.save_alias_vectors(generated)
            new = {(key, alias): value for value, key, alias in generated}
            vectors = [(key, alias, array("f", cached or new[key, alias])) for key, alias, cached in aliases]
            ranked = {}
            for field, query in zip(fields, model.query_embed([field["question"] for field in fields], batch_size=16), strict=True):
                best = {}
                for key, alias, vector in vectors:
                    score = float(query @ vector)
                    if score > best.get(key, {}).get("score", -1):
                        best[key] = {"key": key, "alias": alias, "score": score}
                ranked[field["id"]] = sorted(best.values(), key=lambda row: -row["score"])[:3]
        return ranked

    def search(self, applicant, evidence, fields):
        if not evidence or not fields:
            return {}, "empty"
        sources = [row for row in evidence if "search_text" not in row]
        remembered = [row for row in evidence if "search_text" in row]
        source_json = json.dumps(sources, ensure_ascii=False, sort_keys=True)
        version = sha256((MODEL + source_json).encode("utf-8")).hexdigest()
        with self.lock:
            try:
                model = self.get_model()
            except (ImportError, OSError, RuntimeError, ValueError):
                return {}, "unavailable"
            vectors = self.store.read_vectors(applicant, version) if sources else []
            if sources and not vectors:
                vectors = [array("f", vector).tobytes() for vector in model.passage_embed(
                    [item["text"] for item in sources], batch_size=32)]
                self.store.save_vectors(applicant, version, vectors)
            if remembered:
                vectors.extend(self.answer_vectors(applicant, remembered, model))
            evidence = [*sources, *remembered]
            vectors = [array("f", value) for value in vectors]
            if len(vectors) != len(evidence) or any(len(vector) != DIMENSIONS for vector in vectors):
                return {}, "invalid_index"
            queries = [f"{field['question']} {field.get('context', '')}".strip() for field in fields]
            queries = list(model.query_embed(queries, batch_size=16))
            matches = {}
            for field, query in zip(fields, queries, strict=True):
                scored = [(float(query @ vector), index) for index, vector in enumerate(vectors)
                          if "search_text" not in evidence[index] or (field.get("allow_answer_memory")
                              and field.get("answer_type") == evidence[index].get("answer_type"))]
                best = sorted(scored, key=lambda item: (-item[0], item[1]))[:3]
                matches[field["id"]] = [{"source": evidence[index]["id"], "score": round(score, 4),
                                          "match_type": "evidence_match" if score >= EVIDENCE_THRESHOLD else "weak_match"}
                                         for score, index in best]
            return matches, "ready"

    def answer_vectors(self, applicant, remembered, model):
        cached = self.store.read_answer_embeddings(applicant)
        versions = {row["id"]: answer_embedding_version(row["search_text"]) for row in remembered}
        missing = [row for row in remembered if cached.get(row["id"], (None,))[0] != versions[row["id"]]]
        if missing:
            embedded = model.passage_embed([row["search_text"] for row in missing], batch_size=32)
            generated = [(row["id"], versions[row["id"]], array("f", vector).tobytes())
                         for row, vector in zip(missing, embedded, strict=True)]
            self.store.save_answer_embeddings(applicant, generated)
            cached.update({identity: (version, value) for identity, version, value in generated})
        return [cached[row["id"]][1] for row in remembered]
