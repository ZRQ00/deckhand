#!/usr/bin/env python3
"""Wire the Power page into deckhand. Run from the repo root: python3 scripts/add-power-page.py

Adds a few lines to web/index.html, web/app.js and src/api/server.ts.
Safe to run twice. Changes nothing unless every spot is found.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

for f in ["src/api/power.ts", "web/power.js", "web/power.css"]:
    if not (ROOT / f).exists():
        sys.exit(f"Stopped, nothing changed: {f} is missing. Unzip the new files first.")

texts = {}
changed = []


def load(name):
    if name not in texts:
        p = ROOT / name
        if not p.exists():
            sys.exit(f"Stopped, nothing changed: {name} not found.")
        texts[name] = p.read_text(encoding="utf-8")
    return texts[name]


def insert(name, done_marker, anchors, text, where):
    """Insert text before/after the first anchor (of several alternatives) found exactly once."""
    t = load(name)
    if done_marker in t:
        print(f"  already there: {name} ({done_marker})")
        return
    for a in anchors:
        if t.count(a) == 1:
            i = t.index(a)
            texts[name] = t[: i + len(a)] + text + t[i + len(a):] if where == "after" else t[:i] + text + t[i:]
            changed.append(name)
            return
    sys.exit(f"Stopped, nothing changed: couldn't find where to add this in {name}:\n    {text.strip()}\n  Add it by hand, then run the script again.")


insert("web/index.html", "/power.css", ['<link rel="stylesheet" href="/style.css" />'],
       '\n  <link rel="stylesheet" href="/power.css" />', "after")
insert("web/index.html", 'data-go="power"', ['data-go="hosts">hosts</a>'],
       '\n      <a href="#power" data-go="power">power</a>', "after")
insert("web/index.html", "/power.js", ['<script src="/app.js"></script>'],
       '<script src="/power.js"></script>\n  ', "before")
insert("web/app.js", "goPower(", ["if (view === 'hosts') goHosts();"],
       "\n  else if (view === 'power') goPower();", "after")

# server.ts: import after the last import line, register next to the other route groups.
srv = load("src/api/server.ts")
if "registerPowerRoutes" in srv:
    print("  already there: src/api/server.ts (registerPowerRoutes)")
else:
    imports = [m for m in re.finditer(r"^import .*?;\s*$", srv, flags=re.M)]
    if not imports:
        sys.exit("Stopped, nothing changed: no import lines found in src/api/server.ts.")
    last = imports[-1]
    srv = srv[: last.end()] + "\nimport { registerPowerRoutes } from './power.js';" + srv[last.end():]
    for anchor in ["registerOpsRoutes(app);", "registerFilesRoutes(app);", "registerHermesSessionRoutes(app);", "registerPostgresRoutes(app);"]:
        if srv.count(anchor) == 1:
            i = srv.index(anchor) + len(anchor)
            srv = srv[:i] + "\n  registerPowerRoutes(app);" + srv[i:]
            break
    else:
        sys.exit("Stopped, nothing changed: couldn't find where routes are registered in src/api/server.ts.\n"
                 "  Add `registerPowerRoutes(app);` next to the other register...Routes(app) lines by hand.")
    texts["src/api/server.ts"] = srv
    changed.append("src/api/server.ts")

for name in dict.fromkeys(changed):
    (ROOT / name).write_text(texts[name], encoding="utf-8")
    print(f"  updated: {name}")
print("Done." if changed else "Nothing to do; already wired in.")
