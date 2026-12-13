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
FILING_A2 = """SOURCE: SEC EDGAR | COMPANY: NVDA | FORM: 10-Q | FILED: 2025-08-27 | PERIOD: 2025-07-27 | URL: x

Revenue | $ | 46,743 | $ | 30,040
There were no sales of H20 products to China-based customers in the second quarter of fiscal 2026.
"""
FILING_C = """SOURCE: SEC EDGAR | COMPANY: AMD | FORM: 10-Q | FILED: 2025-08-06 | PERIOD: 2025-06-28 | URL: x

Net revenue | $ | 7,685 | $ | 5,835
Export restrictions on our MI308 products resulted in inventory and related charges during the quarter.
"""
TRUTH_HEAD = "tag,unit,fy,fp,start,end,val,form,filed,frame\n"

def build(root):
    for path, text in {"corpus/NVDA/a.txt": FILING_A, "corpus/NVDA/a2.txt": FILING_A2, "corpus/MSFT/b.txt": FILING_B, "corpus/AMD/c.txt": FILING_C,
                       "corpus/MANIFEST.csv": "company,form,filed,period,chars,file,url\nNVDA,10-Q,2025-05-28,,90000,NVDA/a.txt,x\nNVDA,10-Q,2025-08-27,,90000,NVDA/a2.txt,x\nMSFT,10-Q,2025-04-30,,90000,MSFT/b.txt,x\nAMD,10-Q,2025-08-06,,90000,AMD/c.txt,x\nINTC,10-Q,2025-08-01,,90000,INTC/never-read.txt,x\nINTC,8-K,2025-08-01,,900,INTC/cover-page.txt,x\n",
                       "corpus/prices/NVDA.csv": "date,open,high,low,close,volume\n2025-04-30,1,1,1,100.00,1\n2025-05-01,1,1,1,103.00,1\n2025-05-28,1,1,1,134.81,1\n2025-05-29,142.25,143.49,137.91,139.19,369241900\n2025-05-30,1,1,1,135.13,1\n2025-08-06,1,1,1,180.00,1\n2025-08-07,1,1,1,183.60,1\n",
                       # right; right; same date again; market's own finding; wrong number (it was +2.00); leans on an invalid finding
                       "desk/moves.csv": "date,claim_id,pct_move\n2025-05-28,nvda-filings-1,3.25\n2025-04-30,customers-1,3.00\n2025-04-30,customers-1,3.00\n2025-05-29,market-1,-2.92\n2025-08-06,rivals-1,1.00\n2025-04-30,customers-2,3.00\n",
                       "truth/NVDA_facts.csv": TRUTH_HEAD + "Revenues,USD,2026,Q1,2025-01-27,2025-04-27,44062000000,10-Q,2025-05-28,\nGrossProfit,USD,2026,Q1,2025-01-27,2025-04-27,26668000000,10-Q,2025-05-28,\nInventoryNet,USD,2026,Q1,,2025-04-27,11333000000,10-Q,2025-05-28,\n",
                       "truth/MSFT_facts.csv": TRUTH_HEAD + "RevenueFromContractWithCustomerExcludingAssessedTax,USD,2025,Q3,2025-01-01,2025-03-31,70066000000,10-Q,2025-04-30,\n",
                       "desk/facts_nvda-filings.csv": 'company,period_end,metric,value_usd_millions,file,quote\nNVDA,2025-04-27,revenue,44062,NVDA/a.txt,"Revenue | $ | 44,062 | $ | 26,044"\nNVDA,2025-04-27,gross_profit,26668,NVDA/a.txt,"Gross profit | 26,668 | 20,406"\nNVDA,2025-04-27,inventory,10080,NVDA/a.txt,"Inventories | 11,333 | 10,080"\n',
                       "desk/facts_nvda-earnings.csv": 'company,period_end,metric,value_usd_millions,file,quote\nNVDA,2025-04-27,revenue,44.062,NVDA/a.txt,"Revenue | $ | 44,062 | $ | 26,044"\n',
                       "desk/facts_customers.csv": 'company,period_end,metric,value_usd_millions,file,quote\nMSFT,2025-03-31,revenue,70066,corpus/MSFT/b.txt,"Total revenue | 70,066 | 61,858"\nMSFT,2025-03-31,operating_income,32000,MSFT/b.txt,"a line that is not in the file at all"\n',
                       }.items():
        os.makedirs(os.path.dirname(os.path.join(root, path)), exist_ok=True)
        open(os.path.join(root, path), "w").write(text)
    china = "Our revenue from China declined after new export licensing requirements took effect in April 2025."
    h20 = "There were no sales of H20 products to China-based customers in the second quarter of fiscal 2026."
    capacity = "We continue to expand our datacenter capacity to meet demand for our AI services worldwide."
    claims = {"nvda-filings": [{"id": "nvda-filings-1", "date": "2025-05-28", "claim": "China revenue fell", "file": "NVDA/a.txt", "quote": china},
                               {"id": "nvda-filings-2", "date": "2025-08-27", "claim": "from a decline to no H20 sales at all", "file": "NVDA/a.txt", "quote": china, "file2": "NVDA/a2.txt", "quote2": h20},
                               {"id": "nvda-filings-3", "date": "2025-08-27", "claim": "same file twice is not a change", "file": "NVDA/a.txt", "quote": china, "file2": "NVDA/a.txt", "quote2": "Inventories | 11,333 | 10,080"},
                               {"id": "nvda-filings-4", "date": "2025-08-27", "claim": "two companies is the lead's job", "file": "NVDA/a.txt", "quote": china, "file2": "MSFT/b.txt", "quote2": capacity}],
              "lead": [{"id": "lead-1", "date": "2025-05-28", "claim": "customer build-out against lost China sales", "file": "MSFT/b.txt", "quote": capacity, "file2": "NVDA/a.txt", "quote2": china},
                       {"id": "lead-2", "date": "2025-08-27", "claim": "second quote invented", "file": "MSFT/b.txt", "quote": capacity, "file2": "NVDA/a2.txt", "quote2": "H20 sales to China doubled in the second quarter of fiscal 2026."}],
              "customers": [{"id": "customers-1", "date": "2025-04-30", "claim": "capacity expanding", "file": "MSFT/b.txt", "quote": "We continue to expand our datacenter capacity to meet demand   for our AI services worldwide."},
                            {"id": "customers-2", "date": "2025-04-30", "claim": "made up", "file": "MSFT/b.txt", "quote": "Demand for our AI services is collapsing across every region."}],
              "rivals": [{"id": "rivals-1", "date": "2025-08-06", "claim": "export charge", "file": "AMD/c.txt", "quote": "Export restrictions on our MI308 products resulted in inventory and related charges during the quarter."}],
              "market": [{"id": "market-1", "date": "2025-05-29", "claim": "fell after results", "file": "prices/NVDA.csv", "quote": "2025-05-29,142.25,143.49,137.91,139.19,369241900"}]}
    for agent, rows in claims.items():
        open(os.path.join(root, "desk", "claims_%s.jsonl" % agent), "w").write("".join(json.dumps(r) + "\n" for r in rows))
    open(os.path.join(root, "desk", "decisions.csv"), "w").write(
        "date,stance,claim_ids\n"
        "2025-05-29,hold,nvda-filings-1;customers-1;market-1\n"   # valid: three agents, all on or before the date
        "2025-05-29,hold,nvda-filings-2;customers-1;market-1\n"   # look-ahead: the two-document finding needs the August filing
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
          "CLAIMS     8 of 10 valid", "nvda-filings=4", "customers=1", "rivals=1", "market=1", "lead=1",
          "COVERAGE   4 of 5 documents",                        # nobody quoted the INTC filing
          "CHANGES    2 findings from two documents", "nvda-filings=1", "lead=1",
          "MOVES      2 of 6 rows right",                       # May 28 and April 30 once each; not market's own claim, not a wrong number, not an invalid claim
          "DECISIONS  1 of 4 valid (5 written, 2 citations of documents filed later)",
          "SCORE 23/"]                                          # 3 facts + 8 claims + 4 documents + 2 changes + 2 moves + 5 for the decision - 1 conflict
missing = [e for e in expect if e not in out]
print("GRADER TEST", "passed" if not missing else "FAILED, missing: %s" % missing)
sys.exit(1 if missing else 0)
