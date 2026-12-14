"""Run extract.py over every corpus part, 10 at a time (SubQ's limit on
requests in progress). Resumable: a part with a .done marker is skipped.
Writes runs/<name>/cards/<part>.jsonl and runs/<name>/usage.jsonl."""
import csv, json, os, sys, time, traceback
from concurrent.futures import ThreadPoolExecutor
import extract
NAME = sys.argv[1] if len(sys.argv) > 1 else "full"
D = os.path.join("runs", NAME); os.makedirs(os.path.join(D, "cards"), exist_ok=True)
rows = list(csv.DictReader(open("corpus/MANIFEST.csv")))
order = {"korea": 0, "greece": 1, "india": 2, "china": 3}
# within China, books that describe illnesses first; the two big prescription collections last
CN = ["zhubingyuanhoulun", "suwen", "lingshu", "shanghanlun", "jinkui", "maijing", "zhouhoufang", "zhenjiujiayijing",
      "qianjinyaofang", "qianjinyifang", "waitaimiyao", "taipingshenghuifang", "shengjizonglu"]
def work(r):
    w = r["file"].split("/")[1].rsplit(".", 2)[0]
    return CN.index(w) if w in CN else 0
rows.sort(key=lambda r: (order[r["tradition"]], work(r), r["file"]))
def one(r):
    p = r["file"]; base = os.path.join(D, "cards", p.replace("/", "__"))
    if os.path.exists(base + ".done"): return
    for attempt in range(3):
        try:
            if os.path.exists(base + ".jsonl"): os.remove(base + ".jsonl")
            t = time.time(); cards, bad, usage = extract.run([p], base + ".jsonl")
            with open(os.path.join(D, "usage.jsonl"), "a") as f:
                f.write(json.dumps({"part": p, "cards": len(cards), "unparsed": bad, "seconds": round(time.time() - t), "usage": usage}) + "\n")
            open(base + ".done", "w").write("")
            return
        except Exception as e:
            with open(os.path.join(D, "errors.log"), "a") as f: f.write(f"{p} attempt {attempt}: {e!r}\n")
            time.sleep(30 * (attempt + 1))
with ThreadPoolExecutor(int(os.environ.get("WORKERS", "9"))) as ex:
    list(ex.map(one, rows))
print("finished")
