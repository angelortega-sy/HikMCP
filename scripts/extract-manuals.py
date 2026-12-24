"""Extract text from doc/**/*.{pdf,xlsx} into .knowledge/raw/ (both git-ignored).

Repeatable: keeps a manifest (.knowledge/manifest.json) with mtime+size, so
re-running after uploading new/updated documents only extracts what changed.

Two rules the corpus depends on:

  1. ONE ENTRY PER UNIQUE DOCUMENT, not per path. The same PDF copied into
     three folders is indexed ONCE (keyed by content sha256), and moving a file
     between folders does not duplicate the corpus. It used to: the ISAPI corpus
     had 6 documents indexed twice (the same file under two spellings of the
     key, `ISAPI\\x.pdf` and `ISAPI/x.pdf`), so BM25 saw every chunk of them
     twice and the agent got the same passage twice instead of two sources.

  2. XLSX IS READ TOO. ErrorCode.xlsx is the ISAPI error-code table and
     Field Dictionary.xlsx the field dictionary; both ship with the NVR and
     face-terminal manuals. The extractor only handled PDF, so they were
     silently ignored: a manual the user uploaded that the corpus could not
     read is a manual that does not exist.

Usage: python scripts/extract-manuals.py [--force]
"""
import hashlib
import json
import os
import re
import sys
import time
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parent.parent
# Overridable so the pipeline can be exercised on a fixture (scripts/extract-manuals.test.mjs)
# without touching the real corpus.
DOC = Path(os.environ.get("HIKMCP_DOC_DIR") or (ROOT / "doc")).resolve()
KNOWLEDGE = Path(os.environ.get("HIKMCP_KNOWLEDGE_DIR") or (ROOT / ".knowledge")).resolve()
OUT = KNOWLEDGE / "raw"
MANIFEST = KNOWLEDGE / "manifest.json"

# xlsx sheet cells live in the spreadsheetml namespace
NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
RELS_NS = "{http://schemas.openxmlformats.org/package/2006/relationships}"
DOCREL_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"


def doc_key(p: Path) -> str:
    """Manifest key: posix separators and no redundant leading `doc/`, so the
    servers' docPrefix (`Hikcentral`, `ISAPI`, `HikPartnerPro`) matches on any
    OS and whether the files were dropped in doc/ or in doc/doc/."""
    key = p.relative_to(DOC).as_posix()
    while key.lower().startswith("doc/"):
        key = key[4:]
    return key


def doc_id(stem: str, content_sha: str) -> str:
    """Raw file name keyed by CONTENT, not by path: the same document kept in
    three folders becomes one raw file, and moving it between folders keeps
    the same name (the corpus does not have to be rebuilt)."""
    safe = re.sub(r'[<>:"/\\|?*]', "_", stem).strip() or "doc"
    return f"{safe}_{content_sha[:12]}.txt"


def file_sha(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def text_sha(text: str) -> str:
    """Hash of the EXTRACTED text, not of the file bytes.

    The same manual re-exported by the vendor three times (three folders,
    three different PDF wrappers) has three different byte hashes and one
    single text. Indexed three times, BM25 returns the same passage three
    times and the agent reads it as three independent sources."""
    norm = re.sub(r"\s+", " ", text).strip().lower()
    return hashlib.sha256(norm.encode("utf-8", "ignore")).hexdigest()


def raw_text_sha(meta: dict) -> str | None:
    """text hash of an entry already in the manifest (legacy entries have no
    `text_sha256`: compute it from the extracted text)."""
    if meta.get("text_sha256"):
        return meta["text_sha256"]
    name = meta.get("extracted")
    if not name:
        return None
    raw = OUT / name
    if not raw.exists():
        return None
    return text_sha(raw.read_text(encoding="utf-8", errors="ignore"))


def load_manifest() -> dict:
    """Read the manifest and MIGRATE legacy keys.

    Older versions of this script wrote Windows separators (`ISAPI\\x.pdf`).
    Those keys never matched the posix key of the same file, so every run
    extracted it again and the corpus ended up with the same document twice.
    A legacy key is rewritten to its posix form; when both spellings exist the
    newest wins and the other is dropped.

    The manifest is SHARED with scripts/sync-knowledge.mjs, which owns the
    text sources (the ApiDocs guides, key `ApiDocs/...`, `source: "text"`).
    Those entries are left untouched here: this script only owns the entries
    it wrote itself, the ones carrying a `sha256`."""
    if not MANIFEST.exists():
        return {}
    raw = json.loads(MANIFEST.read_text(encoding="utf-8"))
    out: dict = {}
    for key, meta in raw.items():
        nk = key.replace("\\", "/")
        while nk.lower().startswith("doc/"):
            nk = nk[4:]
        prev = out.get(nk)
        if prev is None or (meta.get("mtime") or 0) > (prev.get("mtime") or 0):
            out[nk] = meta
    return out


def extract_pdf(p: Path) -> tuple[str, int]:
    import pymupdf  # local-only dep; never imported by the MCP servers

    with pymupdf.open(p) as doc:
        text = "\n".join(page.get_text() or "" for page in doc)
        pages = len(doc)
    return text, pages


def _xlsx_shared_strings(z: zipfile.ZipFile) -> list[str]:
    try:
        data = z.read("xl/sharedStrings.xml")
    except KeyError:
        return []
    root = ET.fromstring(data)
    out = []
    for si in root.findall(f"{NS}si"):
        out.append("".join(t.text or "" for t in si.iter(f"{NS}t")))
    return out


def _xlsx_sheet_names(z: zipfile.ZipFile) -> list[tuple[str, str]]:
    """[(sheet name, zip path)] in workbook order."""
    try:
        wb = ET.fromstring(z.read("xl/workbook.xml"))
        rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
    except KeyError:
        return []
    target = {}
    for rel in rels:
        rid = rel.get("Id")
        tgt = rel.get("Target") or ""
        if not rid:
            continue
        if tgt.startswith("/"):
            tgt = tgt[1:]
        elif not tgt.startswith("xl/"):
            tgt = "xl/" + tgt
        target[rid] = tgt
    out = []
    for sh in wb.iter(f"{NS}sheet"):
        name = sh.get("name") or "sheet"
        rid = sh.get(f"{DOCREL_NS}id")
        path = target.get(rid or "")
        if path:
            out.append((name, path))
    return out


def _cell_text(cell: ET.Element, shared: list[str]) -> str:
    ctype = cell.get("t")
    if ctype == "inlineStr":
        return "".join(t.text or "" for t in cell.iter(f"{NS}t"))
    v = cell.find(f"{NS}v")
    if v is None or v.text is None:
        return ""
    if ctype == "s":
        try:
            return shared[int(v.text)]
        except (ValueError, IndexError):
            return ""
    return v.text


def extract_xlsx(p: Path) -> tuple[str, int]:
    """Every sheet as text rows: `col=value` per cell, one line per row.

    The header row is kept as-is (a spreadsheet's first row IS its header), and
    the cell reference travels with the value so a search hit still points at
    the exact cell it came from."""
    lines: list[str] = []
    sheets = 0
    with zipfile.ZipFile(p) as z:
        shared = _xlsx_shared_strings(z)
        names = _xlsx_sheet_names(z)
        if not names:
            names = [(n, n) for n in z.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")]
        for name, path in names:
            try:
                data = z.read(path)
            except KeyError:
                continue
            root = ET.fromstring(data)
            body = [f"## Sheet: {name}"]
            for row in root.iter(f"{NS}row"):
                cells = []
                for cell in row.findall(f"{NS}c"):
                    value = _cell_text(cell, shared)
                    if value == "":
                        continue
                    cells.append(f"{cell.get('r') or ''}={value}".strip("="))
                if cells:
                    body.append(" | ".join(cells))
            if len(body) > 1:
                lines.append("\n".join(body))
                sheets += 1
    return "\n\n".join(lines), sheets


def extract(p: Path) -> tuple[str, int]:
    if p.suffix.lower() == ".xlsx":
        return extract_xlsx(p)
    return extract_pdf(p)


def main(force: bool = False) -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    manifest = load_manifest()
    changed = False
    stats = {"ok": 0, "skipped": 0, "dup": 0, "duptext": 0, "rekeyed": 0, "pruned": 0, "failed": []}
    seen: set[str] = set()
    docs = sorted(DOC.rglob("*.pdf")) + sorted(DOC.rglob("*.PDF"))
    docs += sorted(DOC.rglob("*.xlsx")) + sorted(DOC.rglob("*.XLSX"))

    # index the manifest by content so a copy in another folder is a no-op
    by_sha: dict[str, str] = {}
    by_text: dict[str, str] = {}
    to_delete: set[str] = set()
    for key, meta in list(manifest.items()):
        sha = meta.get("sha256")
        tsha = raw_text_sha(meta)
        if tsha:
            meta["text_sha256"] = tsha
        if not sha:
            continue  # text entry owned by sync-knowledge.mjs
        if sha in by_sha:
            # same bytes under another path: one document, one entry
            to_delete.add(meta.get("extracted") or "")
            del manifest[key]
            changed = True
            stats["dup"] += 1
            print(f"dup  {key}  (same content as {by_sha[sha]})")
            continue
        by_sha[sha] = key
        if tsha:
            if tsha in by_text:
                # same TEXT under another path (the vendor re-exported the
                # manual in several folders): index the text once
                to_delete.add(meta.get("extracted") or "")
                del manifest[key]
                changed = True
                stats["duptext"] += 1
                print(f"duptext {key}  (same text as {by_text[tsha]})")
                continue
            by_text[tsha] = key

    for doc in docs:
        key = doc_key(doc)
        if key.lower() in seen:  # Windows FS is case-insensitive: *.pdf==*.PDF
            continue
        seen.add(key.lower())
        if ".cache" in doc.parts:
            continue
        st = doc.stat()
        sha = file_sha(doc)
        prev = manifest.get(key)

        known = by_sha.get(sha)
        if known and known != key:
            # same bytes as another indexed document
            src = DOC / known
            if src.exists():
                stats["dup"] += 1
                if prev is not None:
                    del manifest[key]
                    changed = True
                print(f"dup  {key}  (same content as {known})")
                continue
            # the indexed copy is gone: re-key to the one that is still here
            meta = manifest.pop(known, None)
            if meta is None:
                # the dedup pass above already dropped that entry: nothing to
                # re-key, fall through and index this copy on its own
                pass
            else:
                manifest[key] = meta
                changed = True
                stats["rekeyed"] += 1
                print(f"rekey {known} -> {key}")
                prev = meta
                # the content index must follow the key: another copy of the
                # same bytes is still going to look for `known`, and popping it
                # again would explode
                by_sha[sha] = key
                tsha = meta.get("text_sha256")
                if tsha:
                    by_text[tsha] = key

        # unchanged on disk AND already extracted: nothing to do. A missing raw
        # file means the corpus would silently lose the document, so it is
        # re-extracted even when the source did not change.
        if (
            not force
            and prev
            and prev.get("mtime") == st.st_mtime
            and prev.get("size") == st.st_size
            and prev.get("extracted")
            and (OUT / prev["extracted"]).exists()
        ):
            stats["skipped"] += 1
            continue
        try:
            t0 = time.time()
            text, pages = extract(doc)
            tsha = text_sha(text)
            other = by_text.get(tsha)
            if other and other != key:
                # same TEXT as a document already indexed (the vendor re-exported
                # the same manual in three folders): index it once, not three times
                if prev is not None:
                    to_delete.add(prev.get("extracted") or "")
                    del manifest[key]
                    changed = True
                stats["duptext"] += 1
                print(f"duptext {key}  (same text as {other})")
                continue
            out = OUT / doc_id(doc.stem, sha)
            out.write_text(text, encoding="utf-8")
            manifest[key] = {
                "mtime": st.st_mtime,
                "size": st.st_size,
                "pages": pages,
                "chars": len(text),
                "sha256": sha,
                "text_sha256": tsha,
                "extracted": out.name,
                "elapsed_s": round(time.time() - t0, 1),
            }
            by_sha[sha] = key
            by_text[tsha] = key
            stats["ok"] += 1
            changed = True
            print(f"ok   {pages:5d}p {len(text):10d}ch  {key}")
        except Exception as e:  # noqa: BLE001 - report and continue with next doc
            stats["failed"].append(key)
            print(f"FAIL {key}: {e}")

    # drop entries this script owns whose file is gone, and the raw files
    # nobody points at. Entries without `sha256` belong to sync-knowledge.mjs
    # (the ApiDocs text guides): they are not ours to prune.
    created: set[str] = set(to_delete)
    for key in list(manifest):
        meta = manifest[key]
        if not meta.get("sha256"):
            continue
        if not (DOC / key).exists():
            created.add(meta.get("extracted") or "")
            del manifest[key]
            changed = True
            stats["pruned"] += 1
            print(f"gone {key}")
    referenced = {m.get("extracted") for m in manifest.values() if m.get("extracted")}
    # Orphan raw files are dropped when nothing points at them AND they carry
    # this pipeline's naming shape (`<stem>_<12 hex>.txt`, the same shape
    # sync-knowledge.mjs uses for the text guides). Anything else in raw/ is
    # left alone: the corpus is built from the manifest, and a stray file that
    # no entry references is garbage from an older layout.
    for raw in OUT.glob("*.txt"):
        if raw.name in referenced or raw.name in created:
            continue
        if not re.fullmatch(r".+_[0-9a-f]{12}\.txt", raw.name):
            continue
        raw.unlink()
        stats["pruned"] += 1
        print(f"drop {raw.name}")

    if changed:
        MANIFEST.write_text(
            json.dumps(dict(sorted(manifest.items())), indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
    print(
        f"done: {stats['ok']} extracted, {stats['skipped']} skipped, "
        f"{stats['dup']} duplicate copies ignored, {stats['duptext']} same-text copies ignored, "
        f"{stats['rekeyed']} re-keyed, {stats['pruned']} pruned, {len(stats['failed'])} failed"
    )
    return 1 if stats["failed"] else 0


if __name__ == "__main__":
    sys.exit(main("--force" in sys.argv))
