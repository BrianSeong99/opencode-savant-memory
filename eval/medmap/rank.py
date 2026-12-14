"""List passing groups for hand review, strongest first:
no-known-contact pairs first, then more traditions, then more specific features."""
import json, sys
RUN = sys.argv[1]
cards = {c["id"]: c for c in map(json.loads, open(f"runs/{RUN}/cards.jsonl"))}
P = [json.loads(l) for l in open(f"runs/{RUN}/groups_passed.jsonl")]
def key(g):
    labs = set(g["pairs"].values())
    return ("no known contact" not in labs, -len({cards[i]["tradition"] for i in g["cards"]}), -len(g["specific"]))
seen = set()
for k, g in sorted(enumerate(P), key=lambda kg: key(kg[1])):
    sig = frozenset(g["cards"])
    if sig in seen: continue
    seen.add(sig)
    print(f"[{k}] {g['pairs']}")
    for i in g["cards"]:
        c = cards[i]; print(f"    {i} {c['tradition'][:2]} {c['file'].split('/')[1][:24]:24s} {c.get('native_name')!s:20.20s} | {' / '.join(c['features'][:5])[:150]}")
    print("    SHARED:", " / ".join(g["specific"][:6]))
