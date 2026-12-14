"""Stage 2: blind matching across traditions, plus the controls in RULES.md.

python3 match.py prepare RUN          -> runs/RUN/cards.jsonl (checked, with ids), masked.txt, decoy.txt
python3 match.py ask RUN real|decoy   -> runs/RUN/groups_<kind>.jsonl (one Savant request, all cards)
python3 match.py score RUN            -> runs/RUN/score.json
"""
import glob, json, os, random, re, sys, unicodedata, urllib.request, urllib.error
from collections import Counter, defaultdict

RUN = sys.argv[2]
D = os.path.join("runs", RUN)
BANNED = [w.strip().lower() for w in open("banned_terms.txt") if w.strip()]
PREFIX = {"china": "C", "korea": "K", "india": "I", "greece": "G"}
STOP = set("a an the of in on at to and or with is are be by for from as it its into after before during not no very than more most less some any all each".split())


def norm(s):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", re.sub(r"-\s*\n\s*", "", s)))


def words(feature):
    return {w for w in re.findall(r"[a-z]+", feature.lower()) if w not in STOP and len(w) > 2}


def prepare():
    cache, cards, dropped = {}, [], Counter()
    for f in sorted(glob.glob(os.path.join(D, "cards", "*.jsonl"))):
        for line in open(f):
            try:
                c = json.loads(line)
            except Exception:
                dropped["unparsed"] += 1; continue
            path = c.get("file", "")
            tradition = path.split("/")[0]
            if tradition not in PREFIX or not os.path.exists(os.path.join("corpus", path)):
                dropped["bad file"] += 1; continue
            if path not in cache:
                cache[path] = norm(open(os.path.join("corpus", path)).read())
            q = norm(c.get("quote", ""))
            if len(q) < 4 or q not in cache[path]:
                dropped["quote not found"] += 1; continue
            feats = [x for x in c.get("features", []) if isinstance(x, str) and x.strip()]
            text = " ".join(feats).lower()
            if any(re.search(r"\b" + t + r"\b", text) for t in BANNED):
                dropped["banned term"] += 1; continue
            if not feats:
                dropped["no features"] += 1; continue
            c["features"], c["tradition"] = feats, tradition
            cards.append(c)
    n = Counter()
    rid = random.Random(7)
    used = set()
    ALPH = "abcdefghjkmnpqrstuvwxyz23456789"
    for c in cards:
        n[c["tradition"]] += 1
        while True:  # random ids with no tradition letter, so a matcher cannot invent a partner by swapping a prefix
            code = "".join(rid.choice(ALPH) for _ in range(6))
            if code not in used:
                used.add(code); break
        c["id"] = code
    with open(os.path.join(D, "cards.jsonl"), "w") as f:
        for c in cards:
            f.write(json.dumps(c, ensure_ascii=False) + "\n")
    write_masked(cards, "masked.txt")
    # decoys: same cards, features shuffled among cards of the same tradition
    rnd = random.Random(20261214)
    decoy = []
    for t in PREFIX:
        group = [c for c in cards if c["tradition"] == t]
        pool = [x for c in group for x in c["features"]]
        rnd.shuffle(pool)
        i = 0
        for c in group:
            k = len(c["features"])
            decoy.append({**c, "features": pool[i:i + k]}); i += k
    with open(os.path.join(D, "decoy_cards.jsonl"), "w") as f:
        for c in decoy:
            f.write(json.dumps(c, ensure_ascii=False) + "\n")
    write_masked(decoy, "decoy.txt")
    json.dump({"kept": dict(n), "dropped": dict(dropped)}, open(os.path.join(D, "prepare.json"), "w"), indent=1)
    print("kept", dict(n), "dropped", dict(dropped))


def write_masked(cards, name):
    with open(os.path.join(D, name), "w") as f:
        for c in cards:
            extra = "; ".join(x for x in [c.get("course", ""), c.get("who", "")] if x)
            f.write(f"{c['id']} | {c['tradition'].upper()} | " + " / ".join(c["features"]) + (f" || {extra}" if extra else "") + "\n")


MATCH_SYSTEM = """You are a historian of medicine. Below are short descriptions of illnesses from old medical books of four traditions. Each line is one card: a random id, the tradition (CHINA, KOREA, INDIA or GREECE, meaning the Greco-Roman world), then observed features separated by " / ", sometimes followed by " || " and notes on course and who falls ill. Ids carry no meaning; copy them exactly and never make one up. Illness names have been removed on purpose.

Find groups of cards from at least two different traditions that describe the same illness, judged only by the observations. Prefer groups whose shared observations are distinctive (a sweet taste of the urine, fever returning on a fixed day) over groups that share only common ones (fever, pain, weakness).

Return JSON Lines only, one group per line:
{"cards": ["k3m9pq", "x2r7dz", ...], "shared": [{"feature": "short plain-English statement of the shared observation", "evidence": {"k3m9pq": "exact feature text from that card", "x2r7dz": "exact feature text from that card"}}, ...], "why": "one sentence"}

Rules:
- Every card in a group must support at least three of the shared observations, and "evidence" must copy the feature text from that card exactly.
- Up to 12 cards per group, at most 4 from one tradition (pick the clearest).
- Do not name a modern disease anywhere.
- Give as many well-supported groups as you can find, most distinctive first."""


ANCHOR_NOTE = """

This request covers only the ANCHOR cards listed after the card list. For each anchor card, look through ALL cards above for cards from OTHER traditions that describe the same illness. Return one group per anchor that has a match (anchor first in "cards"). Skip anchors with no convincing match. Groups may share cards with each other."""


def ask_one(kind, text, anchors, tag):
    for attempt in range(3):
        try:
            return _ask_one(kind, text, anchors, tag)
        except Exception as e:
            print(kind, tag, "attempt", attempt, "failed:", repr(e)[:200], flush=True)
            import time; time.sleep(60)


def _ask_one(kind, text, anchors, tag):
    user = text + "\nANCHOR cards for this request: " + ", ".join(anchors) + "\n\nWrite the groups now."
    body = json.dumps({"model": "subq-savant-1.4", "max_tokens": 100000, "stream": True,
                       "reasoning_effort": os.environ.get("EFFORT", "medium"),
                       "messages": [{"role": "system", "content": MATCH_SYSTEM + ANCHOR_NOTE},
                                    {"role": "user", "content": user}]}).encode()
    req = urllib.request.Request("https://api.subq.ai/v1/chat/completions", data=body,
                                 headers={"Authorization": "Bearer " + os.environ["SUBQ_API_KEY"], "Content-Type": "application/json"})
    out, usage = "", None
    import time
    for attempt in range(20):  # a slot may be busy (SubQ allows 10 requests in progress)
        try:
            resp = urllib.request.urlopen(req, timeout=7200); break
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == 19: raise
            print(kind, tag, "slot busy, waiting", flush=True); time.sleep(60)
    with resp as r:
        for line in r:
            line = line.decode().strip()
            if not line.startswith("data:") or line.endswith("[DONE]"):
                continue
            d = json.loads(line[5:])
            usage = d.get("usage") or usage
            for c in d.get("choices", []):
                out += (c.get("delta") or {}).get("content") or ""
    open(os.path.join(D, "match", f"{kind}_{tag}.raw.txt"), "w").write(out)
    groups = []
    for ln in out.splitlines():
        ln = ln.strip().rstrip(",")
        if ln.startswith("{"):
            try:
                groups.append(json.loads(ln))
            except Exception:
                pass
    with open(os.path.join(D, "match", f"{kind}_{tag}.jsonl"), "w") as f:
        for g in groups:
            f.write(json.dumps(g, ensure_ascii=False) + "\n")
    json.dump(usage, open(os.path.join(D, "match", f"{kind}_{tag}.usage.json"), "w"))
    print(kind, tag, len(groups), "groups", usage and usage.get("completion_tokens"), flush=True)


ORDER = {"greece": 0, "korea": 1, "india": 2}
PER = 80          # anchors per request
DECOY_EVERY = 4   # decoys are run on every 4th batch (a 25% sample of anchors)


def batches():
    cards = [json.loads(l) for l in open(os.path.join(D, "cards.jsonl"))]
    anchors = [c["id"] for c in sorted((c for c in cards if c["tradition"] != "china"), key=lambda c: ORDER[c["tradition"]])]
    return [anchors[i:i + PER] for i in range(0, len(anchors), PER)]


def ask(kind, workers=None):
    """Anchors: every card from Greece, Korea and India, Greece first (China is
    covered as the partner side). Each request carries all cards; the long
    prefix is cached after the first request."""
    from concurrent.futures import ThreadPoolExecutor
    os.makedirs(os.path.join(D, "match"), exist_ok=True)
    text = open(os.path.join(D, "masked.txt" if kind == "real" else "decoy.txt")).read()
    bs = list(enumerate(batches()))
    if kind == "decoy":
        bs = [(k, b) for k, b in bs if k % DECOY_EVERY == 0]
    todo = [(k, b) for k, b in bs if not os.path.exists(os.path.join(D, "match", f"{kind}_{k:03d}.jsonl"))]
    print(kind, sum(len(b) for _, b in bs), "anchors in", len(bs), "requests,", len(todo), "to do", flush=True)
    if todo:  # first request alone, so the card list is cached before the rest start
        ask_one(kind, text, todo[0][1], f"{todo[0][0]:03d}")
    with ThreadPoolExecutor(workers or int(os.environ.get("WORKERS", "10"))) as ex:
        list(ex.map(lambda kb: ask_one(kind, text, kb[1], f"{kb[0]:03d}"), todo[1:]))
    groups = [json.loads(l) for f in sorted(glob.glob(os.path.join(D, "match", f"{kind}_*.jsonl"))) for l in open(f)]
    with open(os.path.join(D, f"groups_{kind}.jsonl"), "w") as f:
        for g in groups:
            f.write(json.dumps(g, ensure_ascii=False) + "\n")
    print(kind, len(groups), "groups in total")


# ---------- scoring ----------
CONTACT = {frozenset(["china", "korea"]): "contact possible", frozenset(["china", "india"]): "contact possible",
           frozenset(["india", "greece"]): "contact possible", frozenset(["korea", "india"]): "contact possible"}


def pair_label(a, b):
    p = frozenset([a, b])
    return CONTACT.get(p, "no known contact")


def load(name):
    return {c["id"]: c for c in (json.loads(l) for l in open(os.path.join(D, name)))}


def specific_fn(cards):
    """A shared feature is specific if fewer than 2% of all cards have it.
    A card has a feature if one of its features contains all of the feature's
    content words. "A or B" (also "A, B" lists inside "or") counts as present
    when the card has A or has B, so alternatives cannot make a common
    observation look rare."""
    feats = [[words(x) for x in c["features"]] for c in cards.values()]
    n = len(feats); memo = {}
    def specific(feature):
        alts = [words(a) for a in re.split(r"\bor\b|/|;", feature.lower())]
        alts = [a for a in alts if a]
        if not alts:
            return False
        key = frozenset(frozenset(a) for a in alts)
        if key not in memo:
            hits = sum(any(any(a <= fw for fw in fl) for a in alts) for fl in feats)
            memo[key] = hits / n < 0.02
        return memo[key]
    return specific


def check_groups(groups, cards):
    """RULES: each card must support at least three specific shared features
    with evidence copied from its own features; cards that do not are dropped.
    The group counts if the remaining cards span two or more traditions."""
    specific = specific_fn(cards)
    passed = []
    for g in groups:
        ids = [i for i in g.get("cards", []) if isinstance(i, str) and i in cards]
        support = {i: [] for i in ids}
        for s in g.get("shared", []) if isinstance(g.get("shared"), list) else []:
            if not isinstance(s, dict) or not isinstance(s.get("evidence"), dict) or not specific(str(s.get("feature", ""))):
                continue
            ev = s.get("evidence", {})
            for i in ids:
                if i in ev and any(norm(ev[i]).lower() == norm(x).lower() for x in cards[i]["features"]):
                    support[i].append(s["feature"])
        keep = [i for i in ids if len(support[i]) >= 3]
        if len({cards[i]["tradition"] for i in keep}) < 2:
            continue
        shared_all = [f for f in dict.fromkeys(x for i in keep for x in support[i])]
        passed.append({**g, "cards": keep, "support": {i: support[i] for i in keep}, "specific": shared_all})
    return passed


def corpus_text(tradition):
    out = ""
    for f in sorted(glob.glob(os.path.join("corpus", tradition, "*.txt"))):
        out += norm(open(f).read())
    return out


def score():
    cards = load("cards.jsonl"); decoys = load("decoy_cards.jsonl")
    global SAMPLE
    SAMPLE = {a for k, b in enumerate(batches()) if k % DECOY_EVERY == 0 for a in b}
    real = check_groups([json.loads(l) for l in open(os.path.join(D, "groups_real.jsonl"))], cards)
    fake = check_groups([json.loads(l) for l in open(os.path.join(D, "groups_decoy.jsonl"))], decoys) \
        if os.path.exists(os.path.join(D, "groups_decoy.jsonl")) else []
    china = corpus_text("china")
    # labels for each pair of traditions inside each passed group
    pairs = Counter(); labelled = []
    for g in real:
        trads = sorted({cards[i]["tradition"] for i in g["cards"]})
        labs = {}
        for a in range(len(trads)):
            for b in range(a + 1, len(trads)):
                ta, tb = trads[a], trads[b]
                lab = pair_label(ta, tb)
                if "korea" in (ta, tb) and "china" in (ta, tb):
                    kq = [norm(cards[i]["quote"]) for i in g["cards"] if cards[i]["tradition"] == "korea"]
                    kc = [x for i in g["cards"] if cards[i]["tradition"] == "korea" for x in cards[i].get("cites", [])]
                    if kc or any(any(q[j:j + 12] in china for j in range(0, max(1, len(q) - 11))) for q in kq):
                        lab = "cited"
                labs[f"{ta}-{tb}"] = lab; pairs[(f"{ta}-{tb}", lab)] += 1
        labelled.append({**g, "pairs": labs, "names": {i: cards[i].get("native_name") for i in g["cards"]}})
    # recall on the answer key, after unmasking
    import csv
    key = list(csv.DictReader(open("answer_key.csv")))
    recall = []
    for k in key:
        terms = {t: [x.split(" (")[0].strip().lower() for x in k[t].split(";") if x.strip()] for t in ["china", "korea", "india", "greece"]}
        def hit(c):
            nm = (c.get("native_name") or "").lower()
            return any(x and x in nm for x in terms[c["tradition"]])
        found = []
        for g in labelled:
            tr = {cards[i]["tradition"] for i in g["cards"] if hit(cards[i])}
            if len(tr) >= 2:
                found.append(sorted(tr))
        absent = k["expected_absent"].strip()
        false_alarm = [g for g in labelled if absent and any(cards[i]["tradition"] == absent for i in g["cards"])
                       and any(hit(cards[i]) for i in g["cards"])]
        cards_named = Counter(c["tradition"] for c in cards.values() if hit(c))
        recall.append({"illness": k["illness"], "found": bool(found), "traditions": sorted({t for f in found for t in f}),
                       "cards_with_name": dict(cards_named), "false_alarm_groups": len(false_alarm)})
    def anchored(groups, cc):
        """For each pair of traditions: how many cards of the smaller-corpus side
        (the anchor) have a passing match with the other side."""
        out = defaultdict(set)
        for g in groups:
            a = g["cards"][0] if g["cards"] else None
            if a is None: continue
            for i in g["cards"][1:]:
                ta, ti = cc[a]["tradition"], cc[i]["tradition"]
                if ta != ti:
                    out[f"{ta}->{ti}"].add(a)
        return {k: len(v) for k, v in sorted(out.items())}
    res = {"cards": Counter(c["tradition"] for c in cards.values()),
           "anchors_matched": anchored(real, cards), "decoy_anchors_matched_sample": anchored(fake, decoys),
           "real_anchors_matched_same_sample": anchored([g for g in real if g["cards"] and g["cards"][0] in SAMPLE], cards),
           "sample_anchors": len(SAMPLE),
           "sample_real_distinct": len({g["cards"][0] for g in real if g["cards"] and g["cards"][0] in SAMPLE}),
           "sample_decoy_distinct": len({g["cards"][0] for g in fake if g["cards"]}),
           "anchors_total": sum(1 for c in cards.values() if c["tradition"] != "china"),
           "anchors_with_match": len({g["cards"][0] for g in real if g["cards"]}), "groups_returned": sum(1 for _ in open(os.path.join(D, "groups_real.jsonl"))),
           "groups_passed": len(real), "decoy_groups_passed": len(fake),
           "pairs": {f"{p} [{l}]": n for (p, l), n in sorted(pairs.items())},
           "recall": recall, "recall_found": sum(r["found"] for r in recall if r["illness"] != "smallpox"),
           "recall_total": sum(1 for r in recall if r["illness"] != "smallpox")}
    json.dump(res, open(os.path.join(D, "score.json"), "w"), indent=1, ensure_ascii=False)
    with open(os.path.join(D, "groups_passed.jsonl"), "w") as f:
        for g in labelled:
            f.write(json.dumps(g, ensure_ascii=False) + "\n")
    print(json.dumps({k: v for k, v in res.items() if k != "recall"}, ensure_ascii=False, indent=1))
    for r in recall:
        print(r)


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "prepare":
        prepare()
    elif cmd == "ask":
        ask(sys.argv[3])
    elif cmd == "score":
        score()
