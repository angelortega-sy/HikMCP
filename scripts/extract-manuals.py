"""Extract text from doc/**/*.pdf into .knowledge/raw/ (both git-ignored).

Repeatable: keeps a manifest (.knowledge/manifest.json) with mtime+size, so
re-running after uploading new/updated PDFs only extracts what changed.
Usage: python scripts/extract-manuals.py [--force]
"""
import hashlib
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOC = ROOT / "doc"
OUT = ROOT / ".knowledge" / "raw"
MANIFEST = ROOT / ".knowledge" / "manifest.json"


def doc_key(p: Path) -> str:
    """Manifest key: posix separators and no redundant leading `doc/`, so the
    servers' docPrefix (`Hikcentral`, `ISAPI`, `HikPartnerPro`) matches on any
    OS and whether the PDFs were dropped in doc/ or in doc/doc/."""
    key = p.relative_to(DOC).as_posix()
    while key.lower().startswith("doc/"):
        key = key[4:]
    return key


def pdf_id(p: Path) -> str:
    h = hashlib.sha1(doc_key(p).encode()).hexdigest()[:12]
    return f"{p.stem}_{h}.txt"


def load_manifest() -> dict:
    if MANIFEST.exists():
        return json.loads(MANIFEST.read_text(encoding="utf-8"))
    return {}


def main(force: bool = False) -> int:
    import pymupdf  # local-only dep; never imported by the MCP servers

    OUT.mkdir(parents=True, exist_ok=True)
    manifest = load_manifest()
    changed = False
    stats = {"ok": 0, "skipped": 0, "failed": []}
    seen: set[str] = set()
    pdfs = sorted(DOC.rglob("*.pdf")) + sorted(DOC.rglob("*.PDF"))
    for pdf in pdfs:
        key = doc_key(pdf)
        if key.lower() in seen:  # Windows FS is case-insensitive: *.pdf==*.PDF
            continue
        seen.add(key.lower())
        if ".cache" in pdf.parts:
            continue
        st = pdf.stat()
        prev = manifest.get(key, {})
        if not force and prev.get("mtime") == st.st_mtime and prev.get("size") == st.st_size:
            stats["skipped"] += 1
            continue
        try:
            t0 = time.time()
            with pymupdf.open(pdf) as doc:
                text = "\n".join(page.get_text() or "" for page in doc)
                pages = len(doc)
            out = OUT / pdf_id(pdf)
            out.write_text(text, encoding="utf-8")
            manifest[key] = {
                "mtime": st.st_mtime,
                "size": st.st_size,
                "pages": pages,
                "chars": len(text),
                "extracted": out.name,
                "elapsed_s": round(time.time() - t0, 1),
            }
            stats["ok"] += 1
            changed = True
            print(f"ok   {pages:5d}p {len(text):10d}ch  {key}")
        except Exception as e:  # noqa: BLE001 - report and continue with next PDF
            stats["failed"].append(key)
            print(f"FAIL {key}: {e}")
    if changed:
        MANIFEST.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"done: {stats['ok']} extracted, {stats['skipped']} skipped, {len(stats['failed'])} failed")
    return 1 if stats["failed"] else 0


if __name__ == "__main__":
    sys.exit(main("--force" in sys.argv))
