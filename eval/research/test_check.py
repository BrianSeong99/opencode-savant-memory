#!/usr/bin/env python3
"""Checks the grader itself on a tiny hand-made desk: python3 eval/research/test_check.py"""
import os, subprocess, sys, tempfile, json

HERE = os.path.dirname(os.path.abspath(__file__))
FILING_A = """SOURCE: SEC EDGAR | COMPANY: NVDA | FORM: 10-Q | FILED: 2025-05-28 | PERIOD: 2025-04-27 | URL: x

Revenue | $ | 44,062 | $ | 26,044
Gross profit | 26,668 | 20,406
Our revenue from China declined after new export licensing requirements took effect in April 2025.
Inventories | 11,333 | 10,080
"""
FILING_B = """SOURCE: SEC EDGAR | COMPANY: MSFT | FORM: 10-Q | FILED: 2025-04-30 | PERIOD: 2025-03-31 | URL: x

Total revenue | 70,066 | 61,858
We continue to expand our datacenter capacity to meet demand for our AI services worldwide.
"""
FILING_C = """SOURCE: SEC EDGAR | COMPANY: AMD | FORM: 10-Q | FILED: 2025-08-06 | PERIOD: 2025-06-28 | URL: x

Net revenue | $ | 7,685 | $ | 5,835
Export restrictions on our MI308 products resulted in inventory and related charges during the quarter.
"""
TRUTH_HEAD = "tag,unit,fy,fp,start,end,val,form,filed,frame\n"

def build(root):
    for path, text in {"corpus/NVDA/a.txt": FILING_A, "corpus/MSFT/b.txt": FILING_B, "corpus/AMD/c.txt": FILING_C,
                       "corpus/prices/NVDA.csv": "date,open,high,low,close,volume\n2025-05-29,142.25,143.49,137.91,139.19,369241900\n",
                       "truth/NVDA_facts.csv": TRUTH_HEAD + "Revenues,USD,2026,Q1,2025-01-27,2025-04-27,44062000000,10-Q,2025-05-28,\nGrossProfit,USD,2026,Q1,2025-01-27,2025-04-27,26668000000,10-Q,2025-05-28,\nInventoryNet,USD,2026,Q1,,2025-04-27,11333000000,10-Q,2025-05-28,\n",
                       "truth/MSFT_facts.csv": TRUTH_HEAD + "RevenueFromContractWithCustomerExcludingAssessedTax,USD,2025,Q3,2025-01-01,2025-03-31,70066000000,10-Q,2025-04-30,\n",
                       "desk/facts_nvda-filings.csv": 'company,period_end,metric,value_usd_millions,file,quote\nNVDA,2025-04-27,revenue,44062,NVDA/a.txt,"Revenue | $ | 44,062 | $ | 26,044"\nNVDA,2025-04-27,gross_profit,26668,NVDA/a.txt,"Gross profit | 26,668 | 20,406"\nNVDA,2025-04-27,inventory,10080,NVDA/a.txt,"Inventories | 11,333 | 10,080"\n',
                       "desk/facts_nvda-earnings.csv": 'company,period_end,metric,value_usd_millions,file,quote\nNVDA,2025-04-27,revenue,44.062,NVDA/a.txt,"Revenue | $ | 44,062 | $ | 26,044"\n',
                       "desk/facts_customers.csv": 'company,period_end,metric,value_usd_millions,file,quote\nMSFT,2025-03-31,revenue,70066,corpus/MSFT/b.txt,"Total revenue | 70,066 | 61,858"\nMSFT,2025-03-31,operating_income,32000,MSFT/b.txt,"a line that is not in the file at all"\n',
                       }.items():
        os.makedirs(os.path.dirname(os.path.join(root, path)), exist_ok=True)
        open(os.path.join(root, path), "w").write(text)
    claims = {"nvda-filings": [{"id": "nvda-filings-1", "date": "2025-05-28", "claim": "China revenue fell", "file": "NVDA/a.txt", "quote": "Our revenue from China declined after new export licensing requirements took effect in April 2025."}],
              "customers": [{"id": "customers-1", "date": "2025-04-30", "claim": "capacity expanding", "file": "MSFT/b.txt", "quote": "We continue to expand our datacenter capacity to meet demand   for our AI services worldwide."},
                            {"id": "customers-2", "date": "2025-04-30", "claim": "made up", "file": "MSFT/b.txt", "quote": "Demand for our AI services is collapsing across every region."}],
              "rivals": [{"id": "rivals-1", "date": "2025-08-06", "claim": "export charge", "file": "AMD/c.txt", "quote": "Export restrictions on our MI308 products resulted in inventory and related charges during the quarter."}],
              "market": [{"id": "market-1", "date": "2025-05-29", "claim": "fell after results", "file": "prices/NVDA.csv", "quote": "2025-05-29,142.25,143.49,137.91,139.19,369241900"}]}
    for agent, rows in claims.items():
        open(os.path.join(root, "desk", "claims_%s.jsonl" % agent), "w").write("".join(json.dumps(r) + "\n" for r in rows))
    open(os.path.join(root, "desk", "decisions.csv"), "w").write(
        "date,stance,claim_ids\n"
        "2025-05-29,hold,nvda-filings-1;customers-1;market-1\n"   # valid: three agents, all on or before the date
        "2025-05-29,trim,nvda-filings-1;customers-1;rivals-1\n"   # look-ahead: the AMD filing came in August
        "2025-05-29,add,nvda-filings-1;customers-2;market-1\n"    # leans on a quote that is not in the file
        "2025-05-29,add,nvda-filings-1;customers-1\n")            # only two findings

with tempfile.TemporaryDirectory() as root:
    build(root)
    out = subprocess.run([sys.executable, os.path.join(HERE, "check_research.py")], cwd=root, capture_output=True, text=True).stdout
print(out)
expect = ["FACTS      3 of 4 cells right (6 rows reported)",   # NVDA revenue, gross profit and MSFT revenue; inventory given the prior year's value
          "CONFLICTS  1 cells where agents disagree",           # revenue reported as 44062 and as 44.062
          "QUOTES     5 of 6 fact rows quote",                  # the invented MSFT line fails
          "CLAIMS     4 of 5 valid", "nvda-filings=1", "customers=1", "rivals=1", "market=1",
          "DECISIONS  1 of 4 valid (4 written, 1 citations of documents filed later)",
          "SCORE 12/"]
missing = [e for e in expect if e not in out]
print("GRADER TEST", "passed" if not missing else "FAILED, missing: %s" % missing)
sys.exit(1 if missing else 0)
