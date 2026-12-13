#!/usr/bin/env python3
"""Builds the reading material for the research-desk test.

Stage 1 (no setup): price histories and the SEC's structured financial data, which becomes the hidden answer key.
Stage 2 (needs a contact): the filings themselves from SEC EDGAR. The SEC asks automated clients to say who they
are, so set SEC_CONTACT first:

    SEC_CONTACT="Your Name you@example.com" python3 eval/research/fetch_sec.py

Everything fetched is a public filing or public price data. Nothing here is trading advice.
"""
import csv, io, json, os, re, subprocess, sys, textwrap, time
from html.parser import HTMLParser

HERE = os.path.dirname(os.path.abspath(__file__))
CORPUS, TRUTH = os.path.join(HERE, "corpus"), os.path.join(HERE, "truth")
COMPANIES = {"NVDA": 1045810, "MSFT": 789019, "GOOGL": 1652044, "AMZN": 1018724, "META": 1326801,
             "AMD": 2488, "AVGO": 1730168, "MU": 723125, "INTC": 50863, "TSM": 1046179}
START, END = "2024-11-01", "2025-12-31"
CONTACT = os.environ.get("SEC_CONTACT", "").strip()
GENERIC = "savant-memory-research/0.3"
TAGS = ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "GrossProfit", "CostOfRevenue", "OperatingIncomeLoss",
        "NetIncomeLoss", "ResearchAndDevelopmentExpense", "PaymentsToAcquirePropertyPlantAndEquipment", "InventoryNet",
        "EarningsPerShareDiluted", "CashAndCashEquivalentsAtCarryingValue"]

def get(url, agent):
    for attempt in range(4):
        p = subprocess.run(["curl", "-sS", "-L", "--max-time", "120", "-A", agent, "-w", "\n%{http_code}", url], capture_output=True)
        body, _, code = p.stdout.rpartition(b"\n")
        if code == b"200":
            time.sleep(0.15)
            return body
        if attempt == 3:
            raise RuntimeError("%s -> HTTP %s" % (url, code.decode() or p.stderr.decode()[:80]))
        time.sleep(2 + attempt * 4)

class Text(HTMLParser):
    """Filing HTML to plain text: one line per paragraph or table row, cells separated by ' | '."""
    BLOCK = {"p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "table", "br", "title"}
    SKIP = {"script", "style", "head", "ix:header"}
    def __init__(self):
        super().__init__(convert_charrefs=True); self.out, self.skip = [], 0
    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP: self.skip += 1
        elif tag in self.BLOCK: self.out.append("\n")
        elif tag in ("td", "th"): self.out.append(" | ")
    def handle_endtag(self, tag):
        if tag in self.SKIP: self.skip = max(0, self.skip - 1)
        elif tag in self.BLOCK: self.out.append("\n")
    def handle_data(self, data):
        if not self.skip: self.out.append(data)

def to_text(raw):
    parser = Text(); parser.feed(raw.decode("utf-8", "replace"))
    lines = []
    for line in "".join(parser.out).replace("\xa0", " ").split("\n"):
        line = re.sub(r"(\s*\|\s*)+", " | ", re.sub(r"[ \t]+", " ", line)).strip(" |")
        if line: lines.extend(textwrap.wrap(line, 220) or [line])
    return "\n".join(lines) + "\n"

def stage1():
    os.makedirs(TRUTH, exist_ok=True); os.makedirs(os.path.join(CORPUS, "prices"), exist_ok=True)
    for ticker, cik in COMPANIES.items():
        try:
            facts = json.loads(get("https://data.sec.gov/api/xbrl/companyfacts/CIK%010d.json" % cik, CONTACT or GENERIC))
            rows = []
            for group in facts.get("facts", {}).values():
                for tag in TAGS:
                    for unit, items in group.get(tag, {}).get("units", {}).items():
                        for it in items:
                            if "2024-06-01" <= it.get("filed", "") <= "2026-01-31":
                                rows.append([tag, unit, it.get("fy"), it.get("fp"), it.get("start", ""), it.get("end"), it.get("val"), it.get("form"), it.get("filed"), it.get("frame", "")])
            with open(os.path.join(TRUTH, ticker + "_facts.csv"), "w", newline="") as f:
                csv.writer(f).writerows([["tag", "unit", "fy", "fp", "start", "end", "val", "form", "filed", "frame"]] + rows)
            print("facts  %-5s %5d rows" % (ticker, len(rows)))
        except Exception as e:
            print("facts  %-5s FAILED %s" % (ticker, e))
        try:
            raw = get("https://raw.githubusercontent.com/yennanliu/finance_data/main/data/prices/%s.csv" % ticker.lower(), GENERIC).decode()
            rows = [r for r in csv.DictReader(io.StringIO(raw)) if START <= r["date"] <= END]
            with open(os.path.join(CORPUS, "prices", ticker + ".csv"), "w") as f:
                f.write("date,open,high,low,close,volume\n" + "".join("%s,%s,%s,%s,%s,%s\n" % (r["date"], r["open"], r["high"], r["low"], r["close"], r["volume"]) for r in rows))
            print("prices %-5s %5d days" % (ticker, len(rows)))
        except Exception as e:
            print("prices %-5s not available (%s)" % (ticker, str(e)[-40:]))

def stage2():
    manifest = []
    for ticker, cik in COMPANIES.items():
        sub = json.loads(get("https://data.sec.gov/submissions/CIK%010d.json" % cik, CONTACT))
        recent = sub["filings"]["recent"]
        picked, six_k_months = [], set()
        for i, form in enumerate(recent["form"]):
            filed = recent["filingDate"][i]
            if not (START <= filed <= END): continue
            items = recent.get("items", [""] * len(recent["form"]))[i] or ""
            if form in ("10-K", "10-Q", "20-F") or (form == "8-K" and "2.02" in items):
                picked.append(i)
            elif form == "6-K" and filed[:7] not in six_k_months:
                six_k_months.add(filed[:7]); picked.append(i)
        os.makedirs(os.path.join(CORPUS, ticker), exist_ok=True)
        for i in picked:
            form, filed, acc = recent["form"][i], recent["filingDate"][i], recent["accessionNumber"][i].replace("-", "")
            base = "https://www.sec.gov/Archives/edgar/data/%d/%s/" % (cik, acc)
            names = [recent["primaryDocument"][i]]
            if form in ("8-K", "6-K"):
                try:
                    listing = json.loads(get(base + "index.json", CONTACT))["directory"]["item"]
                    extra = [x["name"] for x in listing if re.search(r"\.html?$", x["name"], re.I) and re.search(r"ex-?99|exhibit|press|earn|commentary|cfo", x["name"], re.I)]
                    names += [n for n in extra if n not in names][:3]
                except Exception as e:
                    print("  no file list for", ticker, filed, e)
            for name in names:
                try:
                    text = to_text(get(base + name, CONTACT))
                except Exception as e:
                    print("  skipped", ticker, filed, name, e); continue
                if len(text) < 400: continue
                slug = re.sub(r"[^A-Za-z0-9]+", "-", os.path.splitext(name)[0]).strip("-")[:40]
                path = os.path.join(ticker, "%s_%s_%s.txt" % (filed, form, slug))
                header = "SOURCE: SEC EDGAR | COMPANY: %s | FORM: %s | FILED: %s | PERIOD: %s | URL: %s%s\n\n" % (ticker, form, filed, recent["reportDate"][i], base, name)
                open(os.path.join(CORPUS, path), "w").write(header + text)
                manifest.append([ticker, form, filed, recent["reportDate"][i], len(text), path, base + name])
        print("filings %-5s %3d documents" % (ticker, sum(1 for m in manifest if m[0] == ticker)))
    with open(os.path.join(CORPUS, "MANIFEST.csv"), "w", newline="") as f:
        csv.writer(f).writerows([["company", "form", "filed", "period", "chars", "file", "url"]] + sorted(manifest, key=lambda m: (m[2], m[0])))
    total = sum(m[4] for m in manifest)
    print("TOTAL %d documents, %.1f million characters (about %.1f million tokens)" % (len(manifest), total / 1e6, total / 3.6e6))

if __name__ == "__main__":
    if "--skip-stage1" not in sys.argv: stage1()
    if "@" in CONTACT: stage2()
    else: print('\nFilings not fetched. Run again with: SEC_CONTACT="Your Name you@example.com" python3 %s --skip-stage1' % os.path.relpath(__file__))
