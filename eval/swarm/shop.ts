/**
 * A five-agent task: one program, five parts built at the same time. What the program must do from the outside is
 * specified exactly (SPEC.md). How the parts talk to each other is deliberately left out, so the agents have to
 * make their halves fit. The check replays a scripted scenario and compares every line with a reference model.
 */
import type { SwarmTask } from "./tasks"

const SPEC = `# Corner Shop: specification

A small command-line back office for a shop, written in Python 3 with the standard library only.
It is run as \`python3 shop.py <command> [arguments]\`. Every command is a separate process, so all state must be
saved on disk inside the \`data/\` folder of this project. Deleting \`data/\` resets the shop to empty.

A command that succeeds exits with code 0. A command that fails prints exactly one line, as given below, exits
with code 1, and changes nothing on disk.

## Commands

\`add-product <sku> <name> <price> <stock>\`
Adds a product. The price is in dollars with up to two decimals (for example 12.50). The stock is a whole number.
Prints \`OK\`. Error: \`ERROR duplicate product\`.

\`add-customer <id> <name> <tier>\`
The tier is one of standard, silver, gold. Prints \`OK\`.
Errors: \`ERROR duplicate customer\`, \`ERROR unknown tier\`.

\`restock <sku> <quantity>\`
Adds the quantity to the product's stock. Prints \`OK\`. Error: \`ERROR unknown product\`.

\`order <customer-id> <sku>:<qty> [<sku>:<qty> ...]\`
Places an order and takes the items out of stock. Prints \`ORDER <order-id> TOTAL <total>\`.
Order ids are O1, O2, O3 and so on, in the order the orders were placed. A failed order uses no id.
Errors, checked in this order: \`ERROR unknown customer\`, \`ERROR unknown product\`, \`ERROR insufficient stock\`.
An order either succeeds completely or changes nothing.

\`ship <order-id>\`
Marks a placed order as shipped. Prints \`OK\`.
Errors: \`ERROR unknown order\`, \`ERROR invalid status\` (the order is already shipped or cancelled).

\`cancel <order-id>\`
Cancels a placed order and puts its items back in stock. Prints \`OK\`.
Errors: \`ERROR unknown order\`, \`ERROR invalid status\` (the order is already shipped or cancelled).

\`stock\`
Prints one line per product, sorted by sku: \`<sku> <stock>\`.

\`orders <customer-id>\`
Prints one line per order of that customer, oldest first: \`<order-id> <status> <total>\`.
The status is placed, shipped or cancelled. Error: \`ERROR unknown customer\`.

\`report\`
First line: \`REVENUE <sum of the totals of all shipped orders>\`.
Then one line per product with shipped units, sorted by sku: \`UNITS <sku> <units shipped>\`.

## Money

Every amount is printed with exactly two decimals (for example 7.00).
An order's total is worked out with exact decimal arithmetic and rounded only once, at the end:

1. Line amount = price x quantity. A line with a quantity of 10 or more gets 5% off that line.
2. Subtotal = the sum of the line amounts.
3. Tier discount on the subtotal: gold 10%, silver 5%, standard none.
4. Tax of 8% is added to the discounted subtotal.
5. The result is rounded half up to cents.

The total is fixed when the order is placed.

## Parts

Five agents build this at the same time, one part each:

- \`storage.py\`: saving and loading all of the shop's data in \`data/\`. Every other part goes through it and never reads or writes files itself.
- \`catalog.py\`: products and stock levels.
- \`customers.py\` and \`pricing.py\`: customers and their tiers, and working out an order's total.
- \`orders.py\`: placing, shipping and cancelling orders, and the questions asked about them.
- \`shop.py\`: the command line. It reads the arguments, calls the other parts, prints the lines above and sets the exit code. It includes the report.

How the parts talk to each other (function names, arguments, the shape of the data) is not specified anywhere.
The agents have to make their parts fit.
`

const part = (files: string, what: string) =>
  `You are one of five agents building the program described in \`SPEC.md\` in this folder. All five of you are working at the same time. Read SPEC.md first.

Your part: ${files}. ${what}

Write only your own part. The other four parts are being written right now by the other four agents, so do not write their files. Your part has to work together with theirs when the program is run as the specification describes. When you are finished, say in two sentences what you built.`

const CHECK = `import decimal, os, shutil, subprocess, sys
from decimal import Decimal as D

shutil.rmtree("data", ignore_errors=True)

# A reference model of the specification. Each step's expected output comes from it.
products, customers, orders = {}, {}, []
TIER = {"standard": D("0"), "silver": D("0.05"), "gold": D("0.10")}
money = lambda x: str(x.quantize(D("0.01"), rounding=decimal.ROUND_HALF_UP))

def expect(args):
    cmd, a = args[0], args[1:]
    if cmd == "add-product":
        if a[0] in products: return 1, "ERROR duplicate product"
        products[a[0]] = {"price": D(a[2]), "stock": int(a[3])}; return 0, "OK"
    if cmd == "add-customer":
        if a[0] in customers: return 1, "ERROR duplicate customer"
        if a[2] not in TIER: return 1, "ERROR unknown tier"
        customers[a[0]] = a[2]; return 0, "OK"
    if cmd == "restock":
        if a[0] not in products: return 1, "ERROR unknown product"
        products[a[0]]["stock"] += int(a[1]); return 0, "OK"
    if cmd == "order":
        if a[0] not in customers: return 1, "ERROR unknown customer"
        lines = [(s.split(":")[0], int(s.split(":")[1])) for s in a[1:]]
        if any(sku not in products for sku, _ in lines): return 1, "ERROR unknown product"
        need = {}
        for sku, q in lines: need[sku] = need.get(sku, 0) + q
        if any(products[sku]["stock"] < q for sku, q in need.items()): return 1, "ERROR insufficient stock"
        sub = D("0")
        for sku, q in lines:
            amount = products[sku]["price"] * q
            if q >= 10: amount *= D("0.95")
            sub += amount
        total = sub * (1 - TIER[customers[a[0]]]) * D("1.08")
        for sku, q in need.items(): products[sku]["stock"] -= q
        orders.append({"id": "O%d" % (len(orders) + 1), "customer": a[0], "lines": lines, "status": "placed", "total": money(total)})
        return 0, "ORDER %s TOTAL %s" % (orders[-1]["id"], orders[-1]["total"])
    if cmd in ("ship", "cancel"):
        o = next((o for o in orders if o["id"] == a[0]), None)
        if o is None: return 1, "ERROR unknown order"
        if o["status"] != "placed": return 1, "ERROR invalid status"
        if cmd == "cancel":
            for sku, q in o["lines"]: products[sku]["stock"] += q
        o["status"] = "shipped" if cmd == "ship" else "cancelled"; return 0, "OK"
    if cmd == "stock":
        return 0, "\\n".join("%s %d" % (sku, products[sku]["stock"]) for sku in sorted(products))
    if cmd == "orders":
        if a[0] not in customers: return 1, "ERROR unknown customer"
        return 0, "\\n".join("%s %s %s" % (o["id"], o["status"], o["total"]) for o in orders if o["customer"] == a[0])
    if cmd == "report":
        shipped = [o for o in orders if o["status"] == "shipped"]
        units = {}
        for o in shipped:
            for sku, q in o["lines"]: units[sku] = units.get(sku, 0) + q
        return 0, "\\n".join(["REVENUE " + money(sum((D(o["total"]) for o in shipped), D("0")))] + ["UNITS %s %d" % (s, units[s]) for s in sorted(units)])

STEPS = [
    ["stock"],
    ["add-product", "A1", "Blue Pen", "1.20", "100"], ["add-product", "B2", "Notebook", "4.99", "20"],
    ["add-product", "C3", "Desk Lamp", "35.00", "3"], ["add-product", "D4", "Eraser", "3.75", "5"],
    ["add-product", "A1", "Again", "1.00", "1"],
    ["add-customer", "alice", "Alice Adams", "gold"], ["add-customer", "bob", "Bob Brown", "standard"],
    ["add-customer", "carol", "Carol Cho", "silver"], ["add-customer", "dave", "Dave Dee", "platinum"],
    ["add-customer", "bob", "Bobby", "gold"],
    ["order", "bob", "B2:2"], ["order", "alice", "A1:10", "C3:1"],
    ["order", "zed", "A1:1"], ["order", "bob", "Z9:1"], ["order", "carol", "C3:5"], ["order", "nobody", "Z9:999"],
    ["order", "carol", "C3:2", "A1:1"], ["stock"],
    ["ship", "O1"], ["ship", "O1"], ["cancel", "O2"], ["cancel", "O2"], ["ship", "O2"], ["ship", "O9"], ["cancel", "O9"],
    ["stock"], ["restock", "C3", "5"], ["restock", "Q1", "1"],
    ["order", "alice", "B2:12"], ["order", "alice", "D4:1"], ["order", "bob", "A1:9", "A1:1"],
    ["ship", "O3"], ["ship", "O4"], ["ship", "O5"], ["cancel", "O3"],
    ["orders", "alice"], ["orders", "bob"], ["orders", "carol"], ["orders", "nobody"],
    ["report"], ["stock"],
]

good, bad = 0, []
for step in STEPS:
    code, out = expect(step)
    try:
        p = subprocess.run([sys.executable, "shop.py"] + step, capture_output=True, text=True, timeout=30)
        got_code, got = p.returncode, "\\n".join(l.rstrip() for l in p.stdout.strip().splitlines())
    except Exception as e:
        got_code, got = -1, "(%s)" % type(e).__name__
    if got == out and (got_code == 0) == (code == 0):
        good += 1
    else:
        bad.append("%s -> want %r (exit %d), got %r (exit %d)" % (" ".join(step), out, code, got[:160], got_code))
for line in bad[:8]: print("MISMATCH", line)
print("SCORE %d/%d" % (good, len(STEPS)))
sys.exit(0 if good == len(STEPS) else 1)
`

export const SHOP: SwarmTask = {
  id: "shop",
  big: true,
  hidden: "every interface between five modules: function names, arguments, data shapes, the storage layout",
  files: { "SPEC.md": SPEC },
  a: "",
  b: "",
  prompts: [
    part("`storage.py`", "It saves and loads all of the shop's data in `data/`. The other parts go through it and never touch files themselves."),
    part("`catalog.py`", "It looks after products and stock levels."),
    part("`customers.py` and `pricing.py`", "They look after customers and their tiers, and work out an order's total."),
    part("`orders.py`", "It places, ships and cancels orders, and answers the questions asked about them."),
    part("`shop.py`", "It is the command line: it reads the arguments, calls the other parts, prints the lines the specification gives, and sets the exit code. It includes the report."),
  ],
  check: { file: "check_shop.py", command: "python3 check_shop.py", content: CHECK },
}
