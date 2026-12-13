"""Turns the plugin's own logs from two real runs of the NVIDIA research desk into the replay page.

Both runs are replayed by work done (the steps the agents took), not by the clock: SubQ's speed differed by a factor
of two between runs, so the clock says more about the API at that moment than about the agents.

  python3 viz/build_research.py <isolated run folder> <shared run folder> <runner log> [audit final.json] > viz/research.html
"""
import bisect, glob, json, os, re, sqlite3, subprocess, sys

PARTS = ["nvda-filings", "nvda-earnings", "customers", "rivals", "supply", "market", "lead"]
TICKERS = ["NVDA", "MSFT", "GOOGL", "AMZN", "META", "AMD", "AVGO", "MU", "INTC", "TSM"]
DOC = re.compile(r"(\d{4}-\d\d-\d\d_[A-Za-z0-9-]+_[A-Za-z0-9-]+\.txt|prices/[A-Za-z]+\.csv)")
PLACE = re.compile(r"(?:corpus/|\b)(%s|prices)/" % "|".join(TICKERS))
DESK = re.compile(r"desk/(?:facts|claims)_([a-z-]+)\.|desk/(moves|decisions|memo)\.")
OWNER = {"moves": "market", "decisions": "lead", "memo": "lead"}

def grade(folder):
    out = subprocess.run([sys.executable, "check_research.py"], cwd=folder, capture_output=True, text=True).stdout
    def two(label):
        m = re.search(label + r"\s+(\d+) of (\d+)", out)
        return [int(m.group(1)), int(m.group(2))] if m else [0, 0]
    score = re.search(r"SCORE (\d+)/(\d+)", out)
    conflicts = re.search(r"CONFLICTS\s+(\d+)", out)
    return {"facts": two("FACTS"), "quotes": two("QUOTES"), "claims": two("CLAIMS"), "docs": two("COVERAGE"), "moves": two("MOVES"), "decisions": two("DECISIONS"),
            "changes": int((re.search(r"CHANGES\s+(\d+)", out) or [0, 0])[1]), "conflicts": int(conflicts.group(1)) if conflicts else 0,
            "score": [int(score.group(1)), int(score.group(2))] if score else [0, 1]}

def timeline(folder, result):
    mem = os.path.join(folder, ".opencode", "savant-memory")
    log = [f for f in glob.glob(mem + "/*.jsonl") if not re.search(r"\.(events|feed|files)\.jsonl$", f)][0]
    root = os.path.basename(log)[: -len(".jsonl")]
    rows = [json.loads(l) for l in open(log) if l.strip() and '"kind":"seen"' not in l]
    for r in rows: r["t"] = int(r["t"])
    t0 = rows[0]["t"]
    who, last, events, ticks, docs = {}, {}, [], [], {}
    for r in rows:
        s = r["session"]
        if s == root: continue
        if s not in who:
            m = re.search(r"Your part is `([a-z-]+)`", r.get("text") or "")
            if not (m and m.group(1) in PARTS): continue
            who[s] = PARTS.index(m.group(1))
        a, t = who[s], (r["t"] - t0) / 1000
        ticks.append([round(t, 1), a])
        if r["role"] != "assistant": continue
        calls = re.findall(r"→ call (\w+)\((.*)", r["text"])
        start = last.get(a, max(0.0, t - 5))
        for j, (name, args) in enumerate(calls):
            when = round(start + (j + 1) / (len(calls) + 1) * (t - start), 2)
            opened = sorted({docs.setdefault(d, len(docs)) for d in DOC.findall(args)})
            place, desk = PLACE.search(args), DESK.search(args)
            e, owner = None, None
            if name in ("write", "edit", "patch"): e = {"k": "write", "f": ""}
            elif name == "memory_post": e = {"k": "post", "f": ""}
            elif name == "memory_recall": e = {"k": "recall", "f": ""}
            elif name in ("read", "grep", "glob", "shell", "execute", "list"):
                owner = desk and (desk.group(1) or OWNER.get(desk.group(2)))
                writes = name in ("shell", "execute") and desk and re.search(r">>?\s*\\?\"?'?desk/|open\([^)]*desk/[^)]*['\"][wa]['\"]|\.write\(|tee ", args)
                if writes or (owner == PARTS[a] and not place): e = {"k": "write", "f": ""}
                elif place: e = {"k": "read", "f": place.group(1)}
                elif owner in PARTS and owner != PARTS[a]: e = {"k": "peek", "f": owner}
                elif "BRIEF.md" in args or "MANIFEST" in args: e = {"k": "brief", "f": "THE BRIEF"}
                elif name in ("shell", "execute"): e = {"k": "run", "f": ""}
            if e:
                e.update({"t": when, "a": a})
                if opened: e["d"] = opened
                events.append(e)
                # A script that reads filings and writes the agent's own file: to the cabinet, then back to the desk.
                if e["k"] == "read" and owner == PARTS[a]:
                    events.append({"t": round(when + (t - start) / (len(calls) + 1) * 0.6, 2), "a": a, "k": "write", "f": ""})
        last[a] = t
    for f in glob.glob(mem + "/*.events.jsonl"):
        for l in open(f):
            e = json.loads(l)
            if e.get("session") not in who: continue
            t = round((int(e["t"]) - t0) / 1000, 2)
            if e["type"] == "feed": events.append({"t": t, "a": who[e["session"]], "k": "feed", "f": ""})
            elif e["type"] == "guard-refused": events.append({"t": t, "a": who[e["session"]], "k": "refused", "f": ""})
            elif e["type"] == "request" and e.get("waitedMs", 0) >= 3000: events.append({"t": t, "a": who[e["session"]], "k": "wait", "f": "", "n": round(e["waitedMs"] / 1000)})
    # Replay clock: the number of steps the seven agents had taken by a moment, with the moment's place between two steps.
    marks = sorted((r["t"] - t0) / 1000 for r in rows if r["session"] in who and r["role"] == "assistant")
    def clock(t):
        i = bisect.bisect_right(marks, t)
        if i >= len(marks): return float(len(marks))
        before = marks[i - 1] if i else 0.0
        return round(i + (t - before) / max(0.001, marks[i] - before), 2)
    for e in events: e["t"] = clock(e["t"])
    ticks = [[clock(t), a] for t, a in ticks]
    last = {a: clock(t) for a, t in last.items()}
    events.sort(key=lambda e: e["t"])
    # Which agents finished on their own, from OpenCode's own record of each session.
    db = sqlite3.connect(os.path.expanduser("~/.local/share/opencode/opencode.db"))
    outcome = dict(db.execute("select id, idle_outcome from session_v2 where directory = ?", (os.path.normpath(folder),)))
    finished = [any(outcome.get(s) == "succeeded" for s, a in who.items() if a == i) for i in range(len(PARTS))]
    u = result["usage"]
    return {"arm": "shared" if result["arm"].startswith("shared") else "isolated", "seconds": len(marks), "wall": result["seconds"], "fin": finished, "grade": grade(folder),
            "cost": u["cost"], "tokens": u["inputFresh"] + u["inputCached"], "peak": u.get("peakContext", 0), "events": events, "ticks": ticks,
            "done": {str(a): round(t, 1) for a, t in last.items()}, "ndocs": len(docs)}

iso, sha, runner_log = sys.argv[1], sys.argv[2], sys.argv[3]
results = [json.loads(l) for l in open(runner_log) if l.startswith('{"task"')]
find = lambda folder: next(r for r in results if os.path.normpath(r["dir"]) == os.path.normpath(folder))
data = {"runs": [timeline(iso, find(iso)), timeline(sha, find(sha))], "parts": PARTS, "tickers": TICKERS, "audit": None}
if len(sys.argv) > 4:
    # The closing scene: the whole-corpus audit's score (eval/research/audit_score.py), with an optional extra line.
    a = json.load(open(sys.argv[4]))
    done = [r for r in a["requests"] if "error" not in r]
    # After the hand check of the doubted statements (final.json): how many were real mistakes and how many false alarms.
    data["audit"] = {"tokens": max(r["promptTokens"] for r in done), "documents": 139, "statements": a["statements"], "planted": a["planted"], "caught": a["caught"],
                     "per": max(r["statements"] for r in done), "doubted": a.get("falseAlarmCount", a["doubted"]), "unaltered": a.get("trueStatements", a["unaltered"]), "real": a.get("realMistakeCount", 0)}
template = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "research-template.html")).read()
sys.stdout.write(template.replace("/*DATA*/null", json.dumps(data, separators=(",", ":"))))
