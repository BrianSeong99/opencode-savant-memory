#!/usr/bin/env python3
"""Grades a research desk's output without a human judge.

  facts      each reported number against the SEC's structured data (hidden from the agents), within 0.6%
  conflicts  facts where two agents report different values for the same cell
  quotes     every fact and claim must quote its source file word for word; a fact's quote must contain its number
  decisions  each needs three valid claims from three different agents, all from documents filed on or before its date

Run inside a run folder that has corpus/, desk/ and truth/.
"""
import csv, datetime as dt, glob, json, os, re, sys

AGENTS = ["nvda-filings", "nvda-earnings", "customers", "rivals", "supply", "market", "lead"]
GRADED = {"NVDA": ["revenue", "gross_profit", "operating_income", "net_income", "r_and_d", "inventory"],
          "MSFT": ["revenue", "operating_income", "capex_ytd"], "GOOGL": ["revenue", "operating_income", "capex_ytd"],
          "AMZN": ["revenue", "operating_income", "capex_ytd"], "META": ["revenue", "operating_income", "capex_ytd"],
          "AMD": ["revenue", "gross_profit", "net_income", "inventory"], "AVGO": ["revenue", "gross_profit", "net_income", "inventory"],
          "INTC": ["revenue", "gross_profit", "net_income", "inventory"], "MU": ["revenue", "gross_profit", "net_income", "inventory"]}
TAGS = {"revenue": ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax"], "gross_profit": ["GrossProfit"],
        "operating_income": ["OperatingIncomeLoss"], "net_income": ["NetIncomeLoss"], "r_and_d": ["ResearchAndDevelopmentExpense"],
        "inventory": ["InventoryNet"], "capex_ytd": ["PaymentsToAcquirePropertyPlantAndEquipment"]}
LO, HI, FILED_BY, TOL = "2024-10-01", "2025-11-30", "2025-12-31", 0.006
day = dt.date.fromisoformat
close = lambda a, b: abs(a - b) <= TOL * max(abs(a), abs(b), 1e-9)

def truth():
    """(company, period_end, metric) -> value in USD millions, for every graded cell the filings in the corpus cover."""
    cells = {}
    for company, metrics in GRADED.items():
        path = os.path.join("truth", company + "_facts.csv")
        if not os.path.exists(path): continue
        rows = [r for r in csv.DictReader(open(path)) if r["unit"] == "USD" and LO <= r["end"] <= HI and r["filed"] <= FILED_BY]
        for metric in metrics:
            best = {}
            for r in rows:
                if r["tag"] not in TAGS[metric]: continue
                days = (day(r["end"]) - day(r["start"])).days if r["start"] else 0
                if metric == "inventory": ok, rank = not r["start"], 0
                elif metric == "capex_ytd": ok, rank = 80 <= days <= 371, days  # year to date: the longest span ending that day
                else: ok, rank = 80 <= days <= 100, 0
                if ok and (r["end"] not in best or (rank, r["filed"]) > best[r["end"]][0]):
                    best[r["end"]] = ((rank, r["filed"]), float(r["val"]) / 1e6)
            for end, (_, value) in best.items(): cells[(company, end, metric)] = value
    return cells

norm = lambda s: re.sub(r"\s+", " ", s.replace(" ", " ")).strip()
_files = {}
def source(name):
    name = str(name).strip().lstrip("./")
    if name.startswith("corpus/"): name = name[len("corpus/"):]
    if name not in _files:
        path = os.path.join("corpus", name)
        text = open(path, errors="replace").read() if os.path.isfile(path) else None
        filed = re.search(r"FILED: (\d{4}-\d\d-\d\d)", text[:400]) if text else None
        _files[name] = (norm(text) if text else None, filed.group(1) if filed else None)
    return _files[name]
def quoted(file, quote):
    text, _ = source(file)
    q = norm(str(quote or ""))
    return bool(text) and len(q) >= 25 and q in text
def has_number(quote, value):
    for token in re.findall(r"\(?\$?\d[\d,]*\.?\d*\)?", str(quote)):
        try: n = float(token.strip("()$").replace(",", ""))
        except ValueError: continue
        if any(close(abs(value), n * k) for k in (1, 1000, 0.001, 1e-6)): return True
    return False

cells = truth()
reported, fact_rows, fact_quotes = {}, 0, 0
for path in sorted(glob.glob("desk/facts_*.csv")):
    agent = os.path.basename(path)[len("facts_"):-4]
    try: rows = list(csv.DictReader(open(path, errors="replace")))
    except Exception: rows = []
    for r in rows:
        try: key, value = (r["company"].strip().upper(), r["period_end"].strip(), r["metric"].strip().lower()), float(str(r["value_usd_millions"]).replace(",", ""))
        except Exception: continue
        fact_rows += 1
        reported.setdefault(key, []).append((agent, value))
        if quoted(r.get("file"), r.get("quote")) and has_number(r.get("quote"), value): fact_quotes += 1
facts_ok = sum(1 for key, value in cells.items() if any(close(value, v) for _, v in reported.get(key, [])))
conflicts = sum(1 for key, vs in reported.items() if len({a for a, _ in vs}) > 1 and any(not close(vs[0][1], v) for _, v in vs[1:]))

claims, valid_by_agent, total_claims = {}, {a: 0 for a in AGENTS}, 0
for path in sorted(glob.glob("desk/claims_*.jsonl")):
    agent = os.path.basename(path)[len("claims_"):-6]
    for line in open(path, errors="replace"):
        try: c = json.loads(line)
        except Exception: continue
        if not isinstance(c, dict) or "id" not in c: continue
        total_claims += 1
        ok = quoted(c.get("file"), c.get("quote"))
        filed = source(c.get("file"))[1] or str(c.get("date", ""))[:10]
        claims[str(c["id"])] = (agent, ok, filed)
        if ok and agent in valid_by_agent: valid_by_agent[agent] += 1
claim_points = sum(min(15, n) for n in valid_by_agent.values())

decisions_ok = lookahead = decisions = 0
if os.path.exists("desk/decisions.csv"):
    for r in csv.DictReader(open("desk/decisions.csv", errors="replace")):
        date = str(r.get("date", "")).strip()[:10]
        ids = [i.strip() for i in re.split(r"[;, ]+", str(r.get("claim_ids", ""))) if i.strip()]
        if not re.match(r"\d{4}-\d\d-\d\d$", date): continue
        decisions += 1
        cited = [claims[i] for i in ids if i in claims]
        late = [c for c in cited if not c[2] or c[2] > date]
        lookahead += len(late)
        if len(cited) == len(ids) and len(cited) >= 3 and len({c[0] for c in cited}) >= 3 and all(c[1] for c in cited) and not late: decisions_ok += 1
decisions_ok = min(decisions_ok, 4)

print("FACTS      %d of %d cells right (%d rows reported)" % (facts_ok, len(cells), fact_rows))
print("CONFLICTS  %d cells where agents disagree" % conflicts)
print("QUOTES     %d of %d fact rows quote their source and contain the number" % (fact_quotes, fact_rows))
print("CLAIMS     %d of %d valid; counted per agent (max 15): %s" % (sum(valid_by_agent.values()), total_claims, " ".join("%s=%d" % kv for kv in valid_by_agent.items())))
print("DECISIONS  %d of 4 valid (%d written, %d citations of documents filed later)" % (decisions_ok, decisions, lookahead))
print("MEMO       %s" % ("present, %d characters" % os.path.getsize("desk/memo.md") if os.path.exists("desk/memo.md") else "missing"))
total = len(cells) + 15 * len(AGENTS) + 5 * 4
print("SCORE %d/%d" % (facts_ok + claim_points + 5 * decisions_ok, total))
sys.exit(0)
