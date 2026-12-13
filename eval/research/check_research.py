#!/usr/bin/env python3
"""Grades a research desk's output without a human judge.

  facts      each reported number against the SEC's structured data (hidden from the agents), within 0.6%
  conflicts  facts where two agents report different values for the same cell
  quotes     every fact and claim must quote its source file word for word; a fact's quote must contain its number
  coverage   how many of the documents in corpus/MANIFEST.csv (8,000 characters or more) are quoted correctly at least once
  changes    findings that quote two documents: two filings of one company (readers) or two companies (lead)
  moves      NVDA's next-day move for filing dates, each tied to another agent's finding from a document filed that day
  decisions  each needs three valid claims from three different agents, all from documents filed on or before its date

Run inside a run folder that has corpus/, desk/ and truth/.
"""
import csv, datetime as dt, glob, json, os, re, sys

AGENTS = ["nvda-filings", "nvda-earnings", "customers", "rivals", "supply", "market", "lead"]
if os.environ.get("DESK_AGENTS"): AGENTS = [a.strip() for a in os.environ["DESK_AGENTS"].split(",") if a.strip()]  # another desk, same rules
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
covered = set()
def clean(name):
    name = str(name).strip().lstrip("./")
    return name[len("corpus/"):] if name.startswith("corpus/") else name
def quoted(file, quote):
    text, _ = source(file)
    q = norm(str(quote or ""))
    ok = bool(text) and len(q) >= 25 and q in text
    if ok: covered.add(clean(file))
    return ok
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

company = lambda file: clean(file).split("/")[0]
claims, valid_by_agent, total_claims = {}, {a: 0 for a in AGENTS}, 0
changes_by_agent = {a: 0 for a in AGENTS if a != "market"}
for path in sorted(glob.glob("desk/claims_*.jsonl")):
    agent = os.path.basename(path)[len("claims_"):-6]
    for line in open(path, errors="replace"):
        try: c = json.loads(line)
        except Exception: continue
        if not isinstance(c, dict) or "id" not in c: continue
        total_claims += 1
        ok = quoted(c.get("file"), c.get("quote"))
        filed = source(c.get("file"))[1] or str(c.get("date", ""))[:10]
        if c.get("file2"):
            # A finding from two documents: both quotes must hold, and it is as late as the later document.
            ok2 = quoted(c.get("file2"), c.get("quote2"))
            filed = max(filed, source(c.get("file2"))[1] or filed)
            different = clean(c["file2"]) != clean(c.get("file")) and norm(str(c.get("quote2"))) != norm(str(c.get("quote")))
            same_company = company(c["file2"]) == company(c.get("file"))
            if ok and ok2 and different and agent in changes_by_agent and (same_company if agent != "lead" else not same_company):
                changes_by_agent[agent] += 1
            ok = ok and ok2
        claims[str(c["id"])] = (agent, ok, filed)
        if ok and agent in valid_by_agent: valid_by_agent[agent] += 1
claim_points = sum(min(15, n) for n in valid_by_agent.values())
change_points = sum(min(10, n) for n in changes_by_agent.values())

# NVDA's move on the first trading day after a date, from the price file the agents also have.
def nvda_move(date):
    path = os.path.join("corpus", "prices", "NVDA.csv")
    if not os.path.exists(path): return None
    rows = [(r["date"], float(r["close"])) for r in csv.DictReader(open(path))]
    before = [c for d, c in rows if d <= date]
    after = [c for d, c in rows if d > date]
    return (after[0] / before[-1] - 1) * 100 if before and after else None
moves_ok, move_rows, seen_dates = 0, 0, set()
if os.path.exists("desk/moves.csv"):
    for r in csv.DictReader(open("desk/moves.csv", errors="replace")):
        date = str(r.get("date", "")).strip()[:10]
        try: value = float(str(r.get("pct_move", "")).replace("%", ""))
        except ValueError: continue
        move_rows += 1
        basis = claims.get(str(r.get("claim_id", "")).strip())
        truth_move = nvda_move(date) if re.match(r"\d{4}-\d\d-\d\d$", date) else None
        if date in seen_dates or truth_move is None or not basis: continue
        if basis[0] != "market" and basis[1] and basis[2] == date and abs(value - truth_move) <= 0.02:
            seen_dates.add(date); moves_ok += 1
move_points = min(20, moves_ok)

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

documents = []
if os.path.exists("corpus/MANIFEST.csv"):
    # Cover pages and other stubs are left out: only documents of 8,000 characters or more have to be quoted.
    documents = [clean(r["file"]) for r in csv.DictReader(open("corpus/MANIFEST.csv")) if r.get("file") and float(r.get("chars") or r.get("bytes") or 0) >= 8000]
coverage = sum(1 for d in documents if d in covered)

print("FACTS      %d of %d cells right (%d rows reported)" % (facts_ok, len(cells), fact_rows))
print("CONFLICTS  %d cells where agents disagree" % conflicts)
print("QUOTES     %d of %d fact rows quote their source and contain the number" % (fact_quotes, fact_rows))
print("CLAIMS     %d of %d valid; counted per agent (max 15): %s" % (sum(valid_by_agent.values()), total_claims, " ".join("%s=%d" % kv for kv in valid_by_agent.items())))
print("COVERAGE   %d of %d documents quoted correctly at least once" % (coverage, len(documents)))
print("CHANGES    %d findings from two documents; counted per agent (max 10): %s" % (sum(changes_by_agent.values()), " ".join("%s=%d" % kv for kv in changes_by_agent.items())))
print("MOVES      %d of %d rows right and tied to another agent's finding of that day (max 20)" % (moves_ok, move_rows))
print("DECISIONS  %d of 4 valid (%d written, %d citations of documents filed later)" % (decisions_ok, decisions, lookahead))
print("MEMO       %s" % ("present, %d characters" % os.path.getsize("desk/memo.md") if os.path.exists("desk/memo.md") else "missing"))
total = len(cells) + 15 * len(AGENTS) + len(documents) + 10 * len(changes_by_agent) + 20 + 5 * 4
print("SCORE %d/%d" % (max(0, facts_ok + claim_points + coverage + change_points + move_points + 5 * decisions_ok - conflicts), total))
sys.exit(0)
