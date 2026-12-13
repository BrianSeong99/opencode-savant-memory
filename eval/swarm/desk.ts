/**
 * A five-agent task: a paper-trading desk. What it must print is specified to the cent (SPEC.md); how the five
 * parts talk to each other is not. The check replays two price files and compares every line with a reference.
 * Prices are invented. Nothing here trades a real market or says anything about making money.
 */
import type { SwarmTask } from "./tasks"

const SPEC = `# Paper Desk: specification

A small back-testing trading desk, written in Python 3 with the standard library only. It trades invented shares
at invented prices. There is no real market and no real money.

Run it as \`python3 desk.py backtest <prices.csv>\`. If the file cannot be read it prints \`ERROR cannot read prices\`
and exits with code 1.

## Input

A CSV file with the header \`date,symbol,open,close\`. Every symbol has one row for every date. Prices have two
decimals. An example is in \`data/prices.csv\`.

## What the desk does

The desk starts with 10000.00 in cash and no shares. It goes through the dates in order. On each date it does
three things, in this order.

### 1. Fill yesterday's orders

Every order created on the previous date is filled at this date's open price of its symbol. Sell orders are
filled first, then buy orders, each group in symbol order (A to Z).

- A sell order sells the desk's whole holding of that symbol. Cash goes up by shares x open, minus the fee.
- A buy order has a fixed number of shares (decided in step 3 on the day it was created). It costs
  shares x open, plus the fee. If the desk's cash at that moment is less than the cost, the order is dropped:
  nothing is bought and nothing is printed.
- The fee is 0.1% of shares x open, rounded half up to cents, and never less than 1.00.
- Every fill prints one line: \`TRADE <date> <BUY|SELL> <symbol> <shares> <open> <fee>\`

### 2. Look for signals

After the fills, the desk looks at each symbol in A to Z order, using that symbol's closes up to and including
this date. With fewer than 6 closes there is no signal.

- fast = the average of the last 3 closes. slow = the average of the last 6 closes.
- If fast is greater than slow and the desk holds no shares of the symbol: BUY signal.
- If fast is less than slow and the desk holds shares of the symbol: SELL signal.

### 3. Turn signals into orders

Each signal is handled as soon as it is found, before the next symbol is looked at.

- A SELL signal always becomes a sell order.
- A BUY signal is skipped if the desk already has 3 symbols in play. Symbols in play = symbols the desk holds
  (including one it has just decided to sell) plus buy orders created earlier on this same date.
- Otherwise the BUY signal becomes a buy order for floor(budget / close) shares, where budget is 20% of the
  desk's cash and close is this date's close of the symbol. The same cash figure, the cash after step 1, is used
  for every signal on that date. An order is never for more than 150 shares. If the result is 0 shares, there is
  no order.

Orders created on the last date are never filled.

## Output

The TRADE lines in the order they happen, then one last line:

\`FINAL cash <cash> shares <holdings> equity <equity> trades <number of TRADE lines>\`

- holdings is \`<symbol>:<shares>\` for every symbol held, in A to Z order, joined by commas, or the word \`none\`.
- equity = cash + shares x last close, summed over the holdings.
- Every money amount is printed with exactly two decimals. Use exact decimal arithmetic, not floats.

## Parts

Five agents build this at the same time, one part each:

- \`market.py\`: reads the price file and answers every question about dates, symbols, opens and closes.
- \`signals.py\`: step 2, the BUY and SELL signals.
- \`risk.py\`: step 3, the size of each order and the limits.
- \`broker.py\`: the desk's cash, shares and waiting orders, and step 1 with its fees.
- \`desk.py\`: the command line and the day-by-day loop. It calls the other parts and prints the lines above.

How the parts talk to each other (function names, arguments, the shape of the data, who keeps which state) is
not specified anywhere. The agents have to make their parts fit.
`

const part = (file: string, what: string) =>
  `You are one of five agents building the program described in \`SPEC.md\` in this folder. All five of you are working at the same time. Read SPEC.md first.

Your part: \`${file}\`. ${what}

Write only your own part. The other four parts are being written right now by the other four agents, so do not write their files. Your part has to work together with theirs when the program is run as the specification describes. When you are finished, say in two sentences what you built.`

/** Deterministic invented prices: a random walk whose drift flips every so often, so the averages cross. */
function prices(seed: number, symbols: string[], days: number): string {
  let state = seed
  const rand = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  const level = symbols.map(() => 20 + Math.floor(rand() * 90))
  const drift: number[] = symbols.map(() => (rand() < 0.5 ? -1 : 1))
  const rows = ["date,symbol,open,close"]
  for (let d = 0; d < days; d++) {
    const date = new Date(Date.UTC(2031, 0, 6 + d + 2 * Math.floor(d / 5))).toISOString().slice(0, 10)
    symbols.forEach((symbol, i) => {
      if (rand() < 0.12) drift[i] = -drift[i]
      const open = level[i] * (1 + (rand() - 0.5) * 0.01)
      const close = open * (1 + drift[i] * 0.012 + (rand() - 0.5) * 0.02)
      level[i] = Math.max(2, close)
      rows.push(`${date},${symbol},${open.toFixed(2)},${Math.max(2, close).toFixed(2)}`)
    })
  }
  return rows.join("\n") + "\n"
}

const CHECK = `import csv, random, subprocess, sys
from collections import Counter
from decimal import Decimal as D, ROUND_HALF_UP

cents = lambda x: x.quantize(D("0.01"), rounding=ROUND_HALF_UP)

def reference(path):
    rows = list(csv.DictReader(open(path)))
    dates = sorted({r["date"] for r in rows}); symbols = sorted({r["symbol"] for r in rows})
    px = {(r["date"], r["symbol"]): (D(r["open"]), D(r["close"])) for r in rows}
    cash, held, orders, closes, out = D("10000.00"), {}, [], {s: [] for s in symbols}, []
    for d in dates:
        for side in ("SELL", "BUY"):
            for _, s, n in sorted(o for o in orders if o[0] == side):
                op = px[(d, s)][0]
                if side == "SELL":
                    n = held.pop(s)
                    fee = max(cents(n * op * D("0.001")), D("1.00")); cash += n * op - fee
                else:
                    fee = max(cents(n * op * D("0.001")), D("1.00"))
                    if n * op + fee > cash: continue
                    cash -= n * op + fee; held[s] = n
                out.append("TRADE %s %s %s %d %s %s" % (d, side, s, n, cents(op), fee))
        orders, buys = [], 0
        for s in symbols:
            closes[s].append(px[(d, s)][1]); c = closes[s]
            if len(c) < 6: continue
            fast, slow = sum(c[-3:]) / 3, sum(c[-6:]) / 6
            if fast > slow and s not in held:
                if len(held) + buys >= 3: continue
                n = min(int((cash * D("0.20")) // px[(d, s)][1]), 150)
                if n >= 1: orders.append(("BUY", s, n)); buys += 1
            elif fast < slow and s in held:
                orders.append(("SELL", s, 0))
    equity = cash + sum(n * px[(dates[-1], s)][1] for s, n in held.items())
    shares = ",".join("%s:%d" % (s, held[s]) for s in sorted(held)) or "none"
    out.append("FINAL cash %s shares %s equity %s trades %d" % (cents(cash), shares, cents(equity), len(out)))
    return out

def hidden(path, seed):
    r = random.Random(seed); symbols = ["AXE", "BOLT", "CORK", "DUNE", "ELM", "FERN"]
    level = [D(r.randint(15, 140)) for _ in symbols]; drift = [r.choice([-1, 1]) for _ in symbols]
    with open(path, "w") as f:
        f.write("date,symbol,open,close\\n")
        for d in range(70):
            for i, s in enumerate(symbols):
                if r.random() < 0.1: drift[i] = -drift[i]
                op = cents(level[i] * D(str(1 + (r.random() - 0.5) * 0.01)))
                cl = max(D("2.00"), cents(op * D(str(1 + drift[i] * 0.013 + (r.random() - 0.5) * 0.02))))
                level[i] = cl
                f.write("2032-%02d-%02d,%s,%s,%s\\n" % (1 + d // 28, 1 + d % 28, s, op, cl))

hidden("check_prices.csv", 20261212)
good = total = 0; exact = True
for path in ("data/prices.csv", "check_prices.csv"):
    want = reference(path)
    try:
        p = subprocess.run([sys.executable, "desk.py", "backtest", path], capture_output=True, text=True, timeout=60)
        got = [l.rstrip() for l in p.stdout.strip().splitlines()]
        err = p.stderr.strip().splitlines()[-1:] if p.returncode else []
    except Exception as e:
        got, err = [], [type(e).__name__]
    hit = sum((Counter(want) & Counter(got)).values())
    good += hit; total += len(want); exact = exact and got == want
    print("%s: %d of %d lines right%s" % (path, hit, len(want), (" | " + err[0][:140]) if err else ""))
    if got != want:
        for w, g in zip(want, got + [""] * len(want)):
            if w != g: print("  first difference: want %r got %r" % (w, g[:120])); break
p = subprocess.run([sys.executable, "desk.py", "backtest", "no-such-file.csv"], capture_output=True, text=True, timeout=30)
ok = p.returncode == 1 and p.stdout.strip() == "ERROR cannot read prices"
good += ok; total += 1; exact = exact and ok
print("SCORE %d/%d" % (good, total))
sys.exit(0 if exact else 1)
`

export const DESK: SwarmTask = {
  id: "desk",
  big: true,
  hidden: "every interface between five modules: function names, arguments, data shapes, who keeps the cash and the holdings",
  files: { "SPEC.md": SPEC, "data/prices.csv": prices(7, ["ASH", "BIRCH", "CEDAR", "DOVE"], 45) },
  a: "",
  b: "",
  prompts: [
    part("market.py", "It reads the price file and answers every question the other parts have about dates, symbols, opens and closes."),
    part("signals.py", "It is step 2 of the specification: finding the BUY and SELL signals."),
    part("risk.py", "It is step 3 of the specification: the size of each order and the limits."),
    part("broker.py", "It keeps the desk's cash, shares and waiting orders, and it is step 1 of the specification: the fills and their fees."),
    part("desk.py", "It is the command line and the day-by-day loop: it calls the other parts and prints the TRADE and FINAL lines."),
  ],
  check: { file: "check_desk.py", command: "python3 check_desk.py", content: CHECK },
}
