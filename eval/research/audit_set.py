"""Builds the audit set from a finished desk run: every finding as a bare statement (no quote, no file name),
with some of them altered so that they are false. Seeded, so the same set comes out every time.
  python3 build_set.py <run folder> <out.json> [planted=24] [seed=13]"""
import glob, json, os, random, re, sys
run, out = sys.argv[1], sys.argv[2]
planted_n = int(sys.argv[3]) if len(sys.argv) > 3 else 24
rng = random.Random(int(sys.argv[4]) if len(sys.argv) > 4 else 13)
norm = lambda s: re.sub(r"\s+", " ", str(s).replace("\xa0", " ")).strip()
clean = lambda f: str(f).strip().lstrip("./").replace("corpus/", "", 1)
text_of = {}
def text(f):
    f = clean(f)
    if f not in text_of:
        p = os.path.join(run, "corpus", f)
        text_of[f] = norm(open(p, errors="replace").read()) if os.path.isfile(p) else ""
    return text_of[f]

NUM = re.compile(r"(?<![\w.])\$?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|\d{2,})(?![\w]|\.\d)")
def candidates(claim, quote):
    """Numbers in the claim that the quoted line also carries: the figures the finding rests on."""
    q = norm(quote).replace(",", "")
    found = []
    for m in NUM.finditer(claim):
        raw = m.group(1); plain = raw.replace(",", "")
        value = float(plain)
        if 1990 <= value <= 2035 and "." not in plain and "," not in raw: continue        # a year
        if value < 10 and "." not in plain: continue
        before = claim[max(0, m.start() - 3):m.start()].lower()
        if re.search(r"(q|fy|h|-k|-q)$", before): continue                                   # Q3, FY26, H20, 10-K
        if not re.search(r"(?<![\d.])%s(?![\d])" % re.escape(plain.rstrip("0").rstrip(".") if "." in plain else plain), q): continue
        found.append((m, raw, value))
    return found

def altered(raw, value):
    factor = rng.choice([0.55, 0.7, 1.35, 1.6])
    new = value * factor
    if "." in raw:
        decimals = len(raw.split(".")[1]); s = f"{new:,.{decimals}f}" if "," in raw else f"{new:.{decimals}f}"
    else:
        s = f"{round(new):,}" if "," in raw else str(round(new))
    return s

findings = []
for f in sorted(glob.glob(os.path.join(run, "desk", "claims_*.jsonl"))):
    agent = os.path.basename(f)[len("claims_"):-len(".jsonl")]
    for line in open(f, errors="replace"):
        try: c = json.loads(line)
        except ValueError: continue
        if not (c.get("claim") and c.get("file") and text(c["file"]) and norm(c.get("quote", "")) in text(c["file"])): continue
        c["agent"] = agent; findings.append(c)

pool = [c for c in findings if candidates(c["claim"], c["quote"])]
rng.shuffle(pool)
planted = {}
for c in pool:
    if len(planted) >= planted_n: break
    m, raw, value = rng.choice(candidates(c["claim"], c["quote"]))
    new = altered(raw, value)
    files = [c["file"]] + ([c["file2"]] if c.get("file2") else [])
    # The altered figure must not be printed anywhere in the documents the finding cites, or it might be true by accident.
    if new == raw or any(new.replace(",", "") in text(f).replace(",", "") for f in files): continue
    planted[c["id"]] = {"was": raw, "now": new, "claim": c["claim"][:m.start(1)] + new + c["claim"][m.end(1):]}

order = findings[:]; rng.shuffle(order)
statements = []
for i, c in enumerate(order):
    src = clean(c["file"]).split("/")[0]
    if c.get("file2"): src += " and " + clean(c["file2"]).split("/")[0]
    p = planted.get(c["id"])
    statements.append({"sid": "S%03d" % (i + 1), "finding": c["id"], "agent": c["agent"], "about": src, "date": str(c.get("date", ""))[:10],
                       "text": p["claim"] if p else c["claim"], "planted": bool(p), "was": p and p["was"], "now": p and p["now"], "original": c["claim"],
                       "file": clean(c["file"]), "quote": c["quote"]})
json.dump({"run": run, "statements": statements}, open(out, "w"), indent=1)
print(len(findings), "findings;", len(pool), "rest on a figure;", sum(s["planted"] for s in statements), "altered")
for s in [s for s in statements if s["planted"]][:6]: print("  %s %-13s %s -> %s | %s" % (s["sid"], s["agent"], s["was"], s["now"], s["text"][:120]))
