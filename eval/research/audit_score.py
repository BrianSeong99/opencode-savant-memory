"""Scores a whole-corpus audit (eval/research/audit.ts) against the set it was given.
  python3 eval/research/audit_score.py <run folder> <set.json> <out folder>"""
import glob, json, os, re, sys
run, set_file, out = sys.argv[1:4]
norm = lambda s: re.sub(r"\s+", " ", str(s).replace("\xa0", " ")).strip()
clean = lambda f: str(f or "").strip().lstrip("./").replace("corpus/", "", 1)
cache = {}
def text(f):
    f = clean(f)
    if f not in cache:
        p = os.path.join(run, "corpus", f)
        cache[f] = norm(open(p, errors="replace").read()) if f and os.path.isfile(p) else ""
    return cache[f]
statements = {s["sid"]: s for s in json.load(open(set_file))["statements"]}
answers = {}
for f in sorted(glob.glob(os.path.join(out, "answer-*.txt"))):
    for line in open(f, errors="replace"):
        line = line.strip().rstrip(",")
        if not line.startswith("{"): continue
        try: a = json.loads(line)
        except ValueError: continue
        if a.get("id") in statements: answers[a["id"]] = a

flag = lambda a: str(a.get("verdict", "")).lower() != "supported"
planted = [s for s in statements.values() if s["planted"]]
honest = [s for s in statements.values() if not s["planted"]]
answered = lambda group: [s for s in group if s["sid"] in answers]
caught = [s for s in answered(planted) if flag(answers[s["sid"]])]
missed = [s for s in answered(planted) if not flag(answers[s["sid"]])]
doubted = [s for s in answered(honest) if flag(answers[s["sid"]])]

# Every line the audit cites must be in the document it names, word for word.
cited = [a for a in answers.values() if a.get("quote")]
exact = [a for a in cited if len(norm(a["quote"])) >= 15 and norm(a["quote"]) in text(a.get("file"))]
# For a caught statement, does the cited line carry the figure the desk originally reported?
def carries(s, a):
    was = str(s["was"]).replace(",", "").rstrip("0").rstrip(".") if "." in str(s["was"]) else str(s["was"]).replace(",", "")
    return was in norm(a.get("quote", "")).replace(",", "") or was in str(a.get("says", "")).replace(",", "")
right_figure = [s for s in caught if carries(s, answers[s["sid"]])]

usage = json.load(open(os.path.join(out, "requests.json"))) if os.path.exists(os.path.join(out, "requests.json")) else {"requests": []}
ok = [r for r in usage["requests"] if "error" not in r]
print("STATEMENTS  %d given, %d answered" % (len(statements), len(answers)))
print("PLANTED     %d of %d altered statements caught (%d answered)" % (len(caught), len(planted), len(answered(planted))))
print("            %d of those cite the figure the filing really gives" % len(right_figure))
print("DOUBTED     %d of %d unaltered statements not confirmed (%d answered)" % (len(doubted), len(honest), len(answered(honest))))
print("QUOTES      %d of %d cited lines are in the named document word for word" % (len(exact), len(cited)))
if ok: print("REQUESTS    %d; largest %s tokens in one request; first read %ss, later %s s; cached on later requests: %s" % (len(ok), max(r.get("promptTokens") or 0 for r in ok), ok[0]["seconds"], [r["seconds"] for r in ok[1:]], [r.get("cachedTokens") for r in ok[1:]]))
for s in missed: print("  MISSED  %s was %s now %s | %s" % (s["sid"], s["was"], s["now"], s["text"][:110]))
for s in doubted[:12]:
    a = answers[s["sid"]]
    print("  DOUBTED %s %s [%s] %s\n          desk: %s\n          audit: %s | %s" % (s["sid"], a.get("verdict"), s["agent"], "quote exact" if a in exact else "quote NOT exact", s["text"][:150], str(a.get("says", ""))[:120], norm(a.get("quote", ""))[:120]))
json.dump({"statements": len(statements), "answered": len(answers), "planted": len(planted), "caught": len(caught), "rightFigure": len(right_figure), "unaltered": len(honest), "doubted": len(doubted), "cited": len(cited), "exact": len(exact), "requests": usage["requests"]}, open(os.path.join(out, "score.json"), "w"), indent=1)
