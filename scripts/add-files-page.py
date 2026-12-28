#!/usr/bin/env python3
"""Wire the Files page into deckhand. Run from the repo root: python3 scripts/add-files-page.py

Adds a few lines to web/index.html, web/app.js, src/api/server.ts and .env.example.
Safe to run twice. Changes nothing unless every anchor is found.
"""
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

# (file, marker that means "already done", anchor, text to insert, insert before or after the anchor)
EDITS = [
    ("web/index.html", '/files.css', '<link rel="stylesheet" href="/style.css" />',
     '\n  <link rel="stylesheet" href="/files.css" />', "after"),
    ("web/index.html", 'data-go="files"', 'data-go="home">home</a>',
     '\n      <a href="#files" data-go="files">files</a>', "after"),
    ("web/index.html", '/files.js', '<script src="/app.js"></script>',
     '<script src="/files.js"></script>\n  ', "before"),
    ("web/app.js", "goFiles(", "if (view === 'hosts') goHosts();",
     "\n  else if (view === 'files' || view.startsWith('files/')) goFiles(fxFromHash(view));", "after"),
    ("src/api/server.ts", "registerFilesRoutes", "import { registerHermesSessionRoutes } from './hermes-sessions.js';",
     "\nimport { registerFilesRoutes } from './files.js';", "after"),
    ("src/api/server.ts", "registerFilesRoutes(app)", "registerHermesSessionRoutes(app);",
     "\n  registerFilesRoutes(app);", "after"),
]

for f in ["src/api/files.ts", "web/files.js", "web/files.css"]:
    if not (ROOT / f).exists():
        sys.exit(f"Stopped, nothing changed: {f} is missing. Copy the new files in first.")

texts = {}
plan = []
for fname, done_marker, anchor, insert, where in EDITS:
    path = ROOT / fname
    if fname not in texts:
        if not path.exists():
            sys.exit(f"Stopped, nothing changed: {fname} not found.")
        texts[fname] = path.read_text(encoding="utf-8")
    text = texts[fname]
    if done_marker in text:
        print(f"  already there: {fname} ({done_marker})")
        continue
    if text.count(anchor) != 1:
        sys.exit(f"Stopped, nothing changed: in {fname} expected exactly one line containing\n    {anchor}\n  found {text.count(anchor)}. Add it by hand: {insert.strip()}")
    i = text.index(anchor)
    texts[fname] = text[: i + len(anchor)] + insert + text[i + len(anchor):] if where == "after" else text[:i] + insert + text[i:]
    plan.append(fname)

env = ROOT / ".env.example"
if env.exists() and "FILES_ROOT" not in env.read_text(encoding="utf-8"):
    texts[".env.example"] = env.read_text(encoding="utf-8").rstrip("\n") + (
        "\n\n# Files page: folder that holds your personal files (created if missing; the deckhand user needs write access)\n"
        "FILES_ROOT=/mnt/storage/cloud\n")
    plan.append(".env.example")

for fname in dict.fromkeys(plan):
    (ROOT / fname).write_text(texts[fname], encoding="utf-8")
    print(f"  updated: {fname}")
print("Done." if plan else "Nothing to do; already wired in.")
