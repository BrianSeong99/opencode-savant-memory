"""Turns the plugin's own logs from two real runs into the data the replay page plays back.

  python3 viz/build.py <isolated run folder> <shared run folder> <results.json> > viz/index.html
"""
import glob, json, os, re, sys

PARTS = ["market", "signals", "risk", "broker", "desk"]

def timeline(folder, result):
    mem = os.path.join(folder, ".opencode", "savant-memory")
    log = [f for f in glob.glob(mem + "/*.jsonl") if not re.search(r"\.(events|feed|files)\.jsonl$", f)][0]
    root = os.path.basename(log)[: -len(".jsonl")]
    rows = [json.loads(l) for l in open(log) if l.strip() and '"kind":"seen"' not in l]
    t0 = rows[0]["t"]
    who, last, events, ticks = {}, {}, [], []
    for r in rows:
        s = r["session"]
        if s == root:
            continue
        if s not in who:
            m = re.search(r"Your part: `([a-z]+)\.py`", r["text"])
            who[s] = PARTS.index(m.group(1)) if m and m.group(1) in PARTS else len(who) % 5
        a, t = who[s], (r["t"] - t0) / 1000
        ticks.append([round(t, 1), a])
        if r["role"] != "assistant":
            continue
        calls = re.findall(r"→ call (\w+)\((.*)", r["text"])
        start = last.get(a, max(0.0, t - 5))
        for j, (name, args) in enumerate(calls):
            when = start + (j + 1) / (len(calls) + 1) * (t - start)
            path = re.search(r'"path":"([^"]+)"', args) or re.search(r"\*\*\* (?:Add|Update) File: ([^\\\"]+)", args)
            f = os.path.basename(path.group(1).rstrip("/")) if path else ""
            if name == "read":
                k = "read"
                if "." not in f: f = "THE FOLDER"
            elif name in ("write", "edit", "patch"): k = "write"
            elif name == "shell": k, f = "run", ""
            elif name == "memory_post": k = "post"
            elif name == "memory_recall": k = "recall"
            else: continue
            events.append({"t": round(when, 2), "a": a, "k": k, "f": f})
        last[a] = t
    for f in glob.glob(mem + "/*.events.jsonl"):
        for l in open(f):
            e = json.loads(l)
            if e.get("session") in who and e["type"] in ("feed", "guard-refused"):
                events.append({"t": round((e["t"] - t0) / 1000, 2), "a": who[e["session"]], "k": "feed" if e["type"] == "feed" else "refused", "f": e.get("file", ""), "n": e.get("entries", 0)})
    events.sort(key=lambda e: e["t"])
    good, total = (result.get("score") or "0/1").split("/")
    return {"arm": result["arm"], "seconds": result["seconds"], "pass": result["pass"], "good": int(good), "total": int(total),
            "cost": result["usage"]["cost"], "events": events, "ticks": ticks, "done": {str(a): round(t, 1) for a, t in last.items()}}

iso, sha, results = sys.argv[1], sys.argv[2], json.load(open(sys.argv[3]))["results"]
find = lambda folder: next(r for r in results if os.path.normpath(r["dir"]) == os.path.normpath(folder))
data = {"runs": [timeline(iso, find(iso)), timeline(sha, find(sha))], "parts": PARTS,
        "all": [{"arm": r["arm"], "score": r.get("score"), "pass": r["pass"], "seconds": r["seconds"]} for r in results]}
template = open(os.path.join(os.path.dirname(__file__), "template.html")).read()
sys.stdout.write(template.replace("/*DATA*/null", json.dumps(data, separators=(",", ":"))))
