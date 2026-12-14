"""Stage 1: extract disease cards from corpus parts with Savant (streamed).
Usage: python3 extract.py OUT.jsonl part1 [part2 ...]
All parts given are sent in one request."""
import json, os, sys, urllib.request
KEY = os.environ["SUBQ_API_KEY"]
BANNED = [w.strip() for w in open(os.path.join(os.path.dirname(__file__) or ".", "banned_terms.txt")) if w.strip()]
SYSTEM = """You read classical medical texts and record the illnesses they describe, one card per illness per passage.

Return JSON Lines only, one object per line, no other text. Fields:
- "file": the file the passage is in, exactly as given in the === FILE === header
- "native_name": the illness name used in the text, in the text's own script or transliteration
- "features": list of observed features in plain English, each a short phrase a physician could see, hear, smell, taste, or be told (e.g. "urine tastes sweet", "fever returns every third day", "foam at the mouth"). At most 8.
- "course": how it develops and ends, in one short sentence, or ""
- "who": who gets it, at what age or season, or ""
- "quote": the passage the features come from, copied EXACTLY character for character from the file, 15 to 80 characters for Chinese text, 10 to 40 words for English or Sanskrit
- "cites": list of earlier books the passage says it quotes (e.g. "千金", "靈樞", "Hippocrates"), or []

Rules:
- Features describe observations only. Do not write causes from the text's theory (qi, humours, doshas, wind, heat), and never write a modern disease name or a translator's modern gloss (no "diabetes", "malaria", "tuberculosis", "jaundice" and so on).
- Skip passages that are only prescriptions, drug lists, or theory without any described illness.
- If a file holds both a Greek or Sanskrit original and an English translation, work from the English and quote the English.
- Be complete: make a card for EVERY illness that has its own heading or its own description in the files, in the order they appear, even if the description is short. Do not stop early.
- One card per distinct illness description. If the same illness is described again later in a different passage with new features, make another card."""

def run(parts, out):
    docs = "".join(f"=== FILE: {p} ===\n{open(os.path.join('corpus', p)).read()}\n" for p in parts)
    body = json.dumps({"model": "subq-savant-1.4", "max_tokens": 60000, "stream": True, "reasoning_effort": os.environ.get("EFFORT", "low"),
        "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": docs + "\nWrite the cards now."}]}).encode()
    req = urllib.request.Request("https://api.subq.ai/v1/chat/completions", data=body,
        headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    text, usage = "", None
    with urllib.request.urlopen(req, timeout=3600) as r:
        for line in r:
            line = line.decode().strip()
            if not line.startswith("data:") or line.endswith("[DONE]"): continue
            d = json.loads(line[5:])
            if d.get("usage"): usage = d["usage"]
            for c in d.get("choices", []):
                text += (c.get("delta") or {}).get("content") or ""
    cards, bad = [], 0
    for ln in text.splitlines():
        ln = ln.strip().strip(",")
        if not ln.startswith("{"): continue
        try: cards.append(json.loads(ln))
        except Exception: bad += 1
    with open(out, "a") as f:
        for c in cards: f.write(json.dumps(c, ensure_ascii=False) + "\n")
    return cards, bad, usage

if __name__ == "__main__":
    cards, bad, usage = run(sys.argv[2:], sys.argv[1])
    print(len(cards), "cards,", bad, "unparsed lines, usage", usage)
