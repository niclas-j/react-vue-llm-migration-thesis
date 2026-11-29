# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "jinja2==3.1.6",
#   "tokenizers==0.23.2",
# ]
# ///
"""Tokenizer-Nachzählung für die Annotation thinking-provenance (result-store).

Wird von `src/thinking-provenance-service.ts` aufgerufen, nicht direkt. Liest eine JSONL-Datei:
erste Zeile Kopf `{"cacheRoot", "tokenizers": {key: {repo, revision, files: {name: sha256}}}}`,
danach je Zeile ein Auftrag `{"id", "dump", "tokenizer", "templateEfforts": [..] | null}`.
Schreibt je Auftrag eine JSONL-Zeile nach stdout:
`{"id", "reasoningTokens", "responseTokens", "promptTokensByEffort", "error"}`.

`fetch` lädt fehlende Tokenizer-Dateien aus dem Kopf in den Cache (HF, gepinnte Revision) und
prüft den SHA-256; `count` lädt nie nach und bricht bei fehlender oder abweichender Datei ab.
"""

from __future__ import annotations

import hashlib
import json
import sys
import urllib.request
from pathlib import Path

import jinja2
from tokenizers import Tokenizer

CHUNK = 32


def _file(cache_root: Path, spec: dict, name: str) -> Path:
    return cache_root / spec["repo"].replace("/", "__") / spec["revision"] / name


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _verified(cache_root: Path, spec: dict, name: str) -> Path:
    path = _file(cache_root, spec, name)
    if not path.exists():
        raise SystemExit(f"Tokenizer-Datei fehlt: {path} (zuerst `fetch` ausführen)")
    actual = _sha256(path)
    if actual != spec["files"][name]:
        raise SystemExit(f"SHA-256 weicht ab: {path} ({actual} statt {spec['files'][name]})")
    return path


def fetch(header: dict) -> None:
    cache_root = Path(header["cacheRoot"])
    for key, spec in sorted(header["tokenizers"].items()):
        for name, expected in sorted(spec["files"].items()):
            path = _file(cache_root, spec, name)
            if path.exists() and _sha256(path) == expected:
                continue
            url = f"https://huggingface.co/{spec['repo']}/resolve/{spec['revision']}/{name}"
            data = urllib.request.urlopen(url, timeout=120).read()
            actual = hashlib.sha256(data).hexdigest()
            if actual != expected:
                raise SystemExit(f"{key}: {url} liefert {actual} statt {expected}")
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary = path.with_suffix(path.suffix + ".tmp")
            temporary.write_bytes(data)
            temporary.replace(path)
            print(f"{key}: {name} geladen ({len(data)} Bytes)", file=sys.stderr)


class _Templates:
    """Chat-Template wie in transformers gerendert (trim/lstrip_blocks, loopcontrols)."""

    def __init__(self) -> None:
        self.environment = jinja2.Environment(
            trim_blocks=True,
            lstrip_blocks=True,
            extensions=["jinja2.ext.loopcontrols"],
        )

        def raise_exception(message: str) -> None:
            raise jinja2.TemplateError(message)

        self.environment.globals["raise_exception"] = raise_exception
        self.cache: dict[str, jinja2.Template] = {}

    def get(self, path: Path) -> jinja2.Template:
        key = str(path)
        if key not in self.cache:
            self.cache[key] = self.environment.from_string(path.read_text(encoding="utf-8"))
        return self.cache[key]


def count(header: dict, jobs: list[dict]) -> None:
    cache_root = Path(header["cacheRoot"])
    specs = header["tokenizers"]
    tokenizers: dict[str, Tokenizer] = {}
    templates = _Templates()

    def tokenizer(key: str) -> Tokenizer:
        if key not in tokenizers:
            tokenizers[key] = Tokenizer.from_file(
                str(_verified(cache_root, specs[key], "tokenizer.json")),
            )
        return tokenizers[key]

    def lengths(key: str, texts: list[str]) -> list[int]:
        if not texts:
            return []
        encoded = tokenizer(key).encode_batch(texts, add_special_tokens=False)
        return [len(item.ids) for item in encoded]

    for start in range(0, len(jobs), CHUNK):
        chunk = jobs[start : start + CHUNK]
        results: list[dict] = []
        texts: dict[str, list[tuple[int, str, str]]] = {}
        for index, job in enumerate(chunk):
            result = {
                "id": job["id"],
                "reasoningTokens": None,
                "responseTokens": None,
                "promptTokensByEffort": None,
                "error": None,
            }
            results.append(result)
            try:
                dump = json.loads(Path(job["dump"]).read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                result["error"] = f"dump-unlesbar: {error}"
                continue
            key = job["tokenizer"]
            for field, text in (("reasoningTokens", dump.get("reasoning")), ("responseTokens", dump.get("response"))):
                if isinstance(text, str):
                    texts.setdefault(key, []).append((index, field, text))
            efforts = job.get("templateEfforts")
            if efforts:
                try:
                    template = templates.get(_verified(cache_root, specs[key], "chat_template.jinja"))
                    messages = (dump.get("request") or {}).get("messages") or []
                    rendered = [
                        template.render(
                            messages=messages,
                            add_generation_prompt=True,
                            enable_thinking=True,
                            reasoning_effort=effort,
                        )
                        for effort in efforts
                    ]
                    result["promptTokensByEffort"] = dict(
                        zip(efforts, lengths(key, rendered), strict=True),
                    )
                except jinja2.TemplateError as error:
                    result["error"] = f"template: {error}"
        for key, entries in texts.items():
            for (index, field, _), length in zip(entries, lengths(key, [e[2] for e in entries]), strict=True):
                results[index][field] = length
        for result in results:
            sys.stdout.write(json.dumps(result, sort_keys=True) + "\n")
        sys.stdout.flush()


def main(argv: list[str]) -> int:
    if len(argv) != 3 or argv[1] not in ("fetch", "count"):
        print("Aufruf: thinking-tokenize.py fetch|count <auftraege.jsonl>", file=sys.stderr)
        return 2
    lines = Path(argv[2]).read_text(encoding="utf-8").splitlines()
    header = json.loads(lines[0])
    if argv[1] == "fetch":
        fetch(header)
    else:
        count(header, [json.loads(line) for line in lines[1:] if line.strip()])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
