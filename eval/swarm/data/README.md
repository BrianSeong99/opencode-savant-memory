# Price data

`nvda-2025.csv`: NVIDIA (NVDA) daily open and close for the 250 trading days of 2025, split- and dividend-adjusted.
Taken on 2026-12-12 from the public dataset github.com/yennanliu/finance_data (`data/prices/nvda.csv`), which mirrors
Yahoo Finance. Seven rows (2025-10-23 to 2025-10-31) were checked against stockanalysis.com and matched to the cent.

It is used as replay input for a correctness test. Nothing in this repository is trading advice, and the result of
running a toy rule over it says nothing about future returns.
