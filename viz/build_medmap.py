"""Build viz/medmap.html from a medmap run.
python3 viz/build_medmap.py eval/medmap/runs/<run> findings.json [out.html]

findings.json lists the groups to show, chosen by hand from groups_passed.jsonl
after checking them against the books:
[{"group": <line number in groups_passed.jsonl>, "cards": [ids to show, in order],
  "headline": "...", "label": "NO KNOWN CONTACT", "note": "..."}]
"""
import csv, json, os, sys
from collections import Counter

RUN, FIND = sys.argv[1], sys.argv[2]
OUT = sys.argv[3] if len(sys.argv) > 3 else os.path.join(os.path.dirname(__file__), "medmap.html")
MED = os.path.dirname(os.path.dirname(RUN.rstrip("/")))  # eval/medmap

LABEL = {"greece": "GREECE AND ROME", "india": "INDIA", "china": "CHINA", "korea": "KOREA"}
COLOR = {"greece": "#4cc9f0", "india": "#ff9f1c", "china": "#ff5d8f", "korea": "#b794f6"}
# work -> (name shown, date)
BOOK = {
    "suwen": ("HUANGDI NEIJING SUWEN", "C. 100 BC"), "lingshu": ("LINGSHU", "C. 100 BC"),
    "shanghanlun": ("SHANGHAN LUN", "C. 200 AD"), "jinkui": ("JINGUI YAOLUE", "C. 200 AD"),
    "zhubingyuanhoulun": ("ZHUBING YUANHOU LUN", "610 AD"), "qianjinyaofang": ("QIANJIN YAOFANG", "652 AD"),
    "qianjinyifang": ("QIANJIN YIFANG", "682 AD"), "waitaimiyao": ("WAITAI MIYAO", "752 AD"),
    "zhouhoufang": ("ZHOUHOU BEIJI FANG", "C. 340 AD"), "maijing": ("MAIJING", "C. 280 AD"),
    "zhenjiujiayijing": ("ZHENJIU JIAYI JING", "C. 260 AD"), "taipingshenghuifang": ("TAIPING SHENGHUI FANG", "992 AD"),
    "shengjizonglu": ("SHENGJI ZONGLU", "1117 AD"),
    "donguibogam_naegyeong": ("DONGUIBOGAM", "1613 AD"), "donguibogam_oehyeong": ("DONGUIBOGAM", "1613 AD"),
    "donguibogam_japbyeong": ("DONGUIBOGAM", "1613 AD"), "donguibogam_chimgu": ("DONGUIBOGAM", "1613 AD"),
    "en_charaka": ("CHARAKA SAMHITA", "TR. 1890-1908"), "en_sushruta": ("SUSHRUTA SAMHITA", "TR. 1907-1916"),
    "sa_carakasamhita_parts": ("CARAKA SAMHITA (SANSKRIT)", "C. 100 AD"), "sa_astangahrdaya": ("ASTANGA HRDAYA", "C. 600 AD"),
    "sa_bhavaprakasa": ("BHAVAPRAKASA", "C. 1550 AD"),
    "en_hippocrates_v1": ("HIPPOCRATIC WRITINGS", "C. 400 BC"), "en_hippocrates_v2": ("HIPPOCRATIC WRITINGS", "C. 400 BC"),
    "en_aretaeus": ("ARETAEUS", "C. 150 AD"), "en_celsus": ("CELSUS, DE MEDICINA", "C. 30 AD"),
}


def main():
    manifest = list(csv.DictReader(open(os.path.join(MED, "corpus", "MANIFEST.csv"))))
    tokens = json.load(open(os.path.join(MED, "corpus", "token_count.json")))
    cards = {c["id"]: c for c in map(json.loads, open(os.path.join(RUN, "cards.jsonl")))}
    score = json.load(open(os.path.join(RUN, "score.json")))
    prep = json.load(open(os.path.join(RUN, "prepare.json")))
    usage = [json.loads(l) for l in open(os.path.join(RUN, "usage.jsonl"))]
    parts = Counter(r["tradition"] for r in manifest)
    # when each tradition's parts finished, as a share of all parts, in the order they finished
    order = [u["part"].split("/")[0] for u in usage]
    first = {t: order.index(t) / len(order) if t in order else 0.95 for t in parts}
    last = {t: (len(order) - 1 - order[::-1].index(t)) / len(order) if t in order else 0.99 for t in parts}
    cards_by = Counter(c["tradition"] for c in cards.values())
    trads = []
    for t in ["greece", "india", "china", "korea"]:
        trads.append({"key": t, "label": LABEL[t], "color": COLOR[t], "tokens": tokens[t], "parts": parts[t],
                      "cards": cards_by[t], "start": first[t], "end": last[t] + 1 / len(order),
                      "readers": 3 if t != "korea" else 2})
    masked = open(os.path.join(RUN, "masked.txt")).read()
    card_tokens = round(len(masked) / 3.6)
    am = score["anchors_matched"]
    pairs = []
    for key, n in sorted(am.items(), key=lambda kv: -kv[1]):
        a, b = key.split("->")
        if not any({p["a"], p["b"]} == {a, b} for p in pairs):
            tot = n + am.get(f"{b}->{a}", 0)
            pairs.append({"a": a, "b": b, "real": tot, "color": COLOR[a]})
    CONTACT = {frozenset(["china", "korea"]): "CITES IT IN 91% OF MATCHES", frozenset(["china", "india"]): "POSSIBLE (BUDDHISM)",
               frozenset(["india", "greece"]): "POSSIBLE (AFTER ALEXANDER)", frozenset(["korea", "india"]): "POSSIBLE, VIA CHINA"}
    for p in pairs:
        p["contact"] = CONTACT.get(frozenset([p["a"], p["b"]]), "NONE KNOWN")
    sample = score["sample_anchors"]
    rs, ds = score["real_anchors_matched_same_sample"], score["decoy_anchors_matched_sample"]
    controls = {"sample": sample, "real": score["sample_real_distinct"], "chance": score["sample_decoy_distinct"],
                "known": score["recall_found"], "knownTotal": score["recall_total"],
                "quotes": f"{sum(prep['kept'].values()):,} KEPT, {prep['dropped'].get('quote not found', 0):,} DROPPED"}
    passed = [json.loads(l) for l in open(os.path.join(RUN, "groups_passed.jsonl"))]
    findings = []
    for f in json.load(open(FIND)):
        g = passed[f["group"]] if "group" in f else {"specific": []}
        items = []
        for cid in f["cards"]:
            c = cards[cid]; work = c["file"].split("/")[1].rsplit(".", 2)[0]
            name, date = BOOK.get(work, (work.upper(), ""))
            cjk = c["tradition"] in ("china", "korea")
            quote = f.get("quotes", {}).get(cid, c["quote"])
            src = open(os.path.join(MED, "corpus", c["file"])).read()
            import re, unicodedata
            nz = lambda x: re.sub(r"\s+", "", unicodedata.normalize("NFKC", re.sub(r"-\s*\n\s*", "", x)))
            assert nz(quote) in nz(src), f"quote not in {c['file']}: {quote[:60]}"
            name = f.get("books", {}).get(cid, name); date = f.get("dates", {}).get(cid, date)
            items.append({"trad": c["tradition"], "book": name, "date": date, "name": f.get("names", {}).get(cid, c.get("native_name", "")),
                          "quote": " ".join(quote.split()), "cjk": cjk, "en": f.get("en", {}).get(cid, ""),
                          "font": "Noto Serif CJK TC, Noto Serif CJK SC, serif" if cjk else "DejaVu Serif, serif"})
        findings.append({"headline": f["headline"], "items": items, "shared": f.get("shared") or g["specific"][:4],
                         "label": f["label"], "labelColor": "#7ef0c4" if f["label"] == "NO KNOWN CONTACT" else "#ffd166",
                         "note": f.get("note", "")})
    data = {"traditions": trads, "books": 21, "total_tokens": tokens["total"], "cards": len(cards), "card_tokens": card_tokens,
            "pairs": pairs, "metric": "DESCRIPTIONS WITH A MATCH IN THE OTHER TRADITION", "findings": findings, "controls": controls,
            "note": ("A replay of a real run. Agents on SubQ Savant read 21 classical medical books from China, Korea, India and the "
                     "Greco-Roman world (11.4 million tokens) in 680 requests and wrote one card per illness with only what the physician observed. "
                     "One long-context request then held every card, with disease names hidden, and matched descriptions across "
                     "traditions. Matches count only if each card shares three uncommon observations, and the same matching run on "
                     "shuffled cards gives the chance rate. Quotes are checked word for word against the books. A study of old texts, "
                     "not medical advice.")}
    html = open(os.path.join(os.path.dirname(__file__), "medmap-template.html")).read().replace("/*DATA*/null", json.dumps(data, ensure_ascii=False))
    open(OUT, "w").write(html)
    print("wrote", OUT)


if __name__ == "__main__":
    main()
