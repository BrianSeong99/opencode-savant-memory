"""Count the corpus in Savant's own tokens: send it in batches under 3.4M
tokens, one batch at a time, and add up usage.prompt_tokens."""
import csv, json, os, sys, time, urllib.request
KEY = os.environ["SUBQ_API_KEY"]
rows = list(csv.DictReader(open("corpus/MANIFEST.csv")))
def ask(text):
    body = json.dumps({"model": "subq-savant-1.4", "max_tokens": 8, "stream": False,
                       "messages": [{"role": "user", "content": text + "\n\nReply OK."}]}).encode()
    r = urllib.request.Request("https://api.subq.ai/v1/chat/completions", data=body,
                               headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(r, timeout=900))["usage"]["prompt_tokens"]
result, batch, chars, est = {}, [], 0, 0
def flush(tr):
    global batch, chars, est
    if not batch: return
    n = ask("".join(batch)); result[tr] = result.get(tr, 0) + n
    print(tr, chars, "chars ->", n, "tokens", flush=True)
    batch, chars, est = [], 0, 0; time.sleep(65)  # stay under 5.5M tokens/minute
cur = None
for r in rows:
    if r["tradition"] != cur:
        flush(cur); cur = r["tradition"]
    t = open(os.path.join("corpus", r["file"])).read()
    e = len(t) / (1.0 if cur in ("china", "korea") else 1.8)
    if est + e > 3_000_000: flush(cur)
    batch.append(f"=== {r['file']} ===\n{t}"); chars += len(t); est += e
flush(cur)
result["total"] = sum(result.values())
json.dump(result, open("corpus/token_count.json", "w"), indent=1); print(result)
