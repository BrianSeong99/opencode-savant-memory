"""Check cards: quote found verbatim (whitespace-normalised) and no banned terms in features."""
import json, re, sys, os
BANNED = [w.strip().lower() for w in open("banned_terms.txt") if w.strip()]
import unicodedata
norm = lambda s: re.sub(r"\s+", "", unicodedata.normalize("NFKC", re.sub(r"-\s*\n\s*", "", s)))
cache, ok, qfail, banned = {}, 0, [], []
cards = [json.loads(l) for l in open(sys.argv[1])]
for c in cards:
    f = c.get("file", "")
    if f not in cache:
        cache[f] = norm(open(os.path.join("corpus", f)).read()) if os.path.exists(os.path.join("corpus", f)) else ""
    good_q = norm(c.get("quote", "")) and norm(c["quote"]) in cache[f]
    bad_t = [t for t in BANNED if re.search(r"\b" + t + r"\b", " ".join(c.get("features", [])).lower())]
    if not good_q: qfail.append(c)
    if bad_t: banned.append((c.get("native_name"), bad_t))
    if good_q and not bad_t: ok += 1
print(f"{len(cards)} cards: {ok} pass, {len(qfail)} quote not found, {len(banned)} with banned terms")
for c in qfail[:5]: print("  QFAIL", c.get("file"), c.get("native_name"), repr(c.get("quote", ""))[:120])
for b in banned[:5]: print("  BANNED", b)
