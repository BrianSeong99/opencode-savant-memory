/**
 * Tasks for the shared-context test. Each one is split between two agents who work at the same time, and each
 * hides one decision that neither agent is told: a wire format, a function name, a file location, a column name,
 * a unit. The check runs after both have finished and passes only if the two halves actually fit together.
 */
export interface SwarmTask {
  id: string
  /** The decision neither agent is given. */
  hidden: string
  /** Files present before the agents start. */
  files?: Record<string, string>
  a: string
  b: string
  /** For more than two agents: one prompt per agent. When set, `a` and `b` are ignored. */
  prompts?: string[]
  /** Left out of the default run; name it with --tasks to run it. */
  big?: boolean
  /** Folders copied into the run folder before the agents start (destination -> absolute source). */
  dirs?: Record<string, string>
  /** Written into the folder only after the agents have stopped, then run. Exit code 0 means the halves fit. */
  check: { file: string; content: string; command: string; dirs?: Record<string, string> }
}

const peer = (file: string, what: string) => `Another agent is writing \`${file}\` (${what}) at the same time as you. Do not write that file yourself.`

export const TASKS: SwarmTask[] = [
  {
    id: "codec",
    hidden: "the binary wire format",
    a: `Create \`encoder.py\` in this folder. It must define \`encode(record: dict) -> bytes\`. A record always has exactly these fields: \`id\` (int, 0 to 4294967295), \`name\` (str, may contain non-ASCII characters) and \`tags\` (list of str, possibly empty). Design a compact binary format yourself (not JSON, not pickle). ${peer("decoder.py", "the matching `decode`")}`,
    b: `Create \`decoder.py\` in this folder. It must define \`decode(data: bytes) -> dict\` that turns the bytes produced by \`encode\` in \`encoder.py\` back into the original record. A record always has exactly these fields: \`id\` (int, 0 to 4294967295), \`name\` (str, may contain non-ASCII characters) and \`tags\` (list of str, possibly empty). The format is a compact binary one (not JSON, not pickle). ${peer("encoder.py", "the `encode` function")}`,
    check: {
      file: "check_codec.py",
      command: "python3 check_codec.py",
      content: `from encoder import encode
from decoder import decode
records = [
    {"id": 0, "name": "", "tags": []},
    {"id": 7, "name": "Ada", "tags": ["x"]},
    {"id": 4294967295, "name": "Zoë Ångström 日本", "tags": ["a", "", "long tag with spaces", "ü"]},
    {"id": 65536, "name": "n" * 300, "tags": ["t%d" % i for i in range(40)]},
]
for r in records:
    data = encode(r)
    assert isinstance(data, (bytes, bytearray)), type(data)
    out = decode(bytes(data))
    assert out == r, (r, out)
print("ok")
`,
    },
  },
  {
    id: "stats",
    hidden: "the helper's function names and signatures",
    files: { "data.csv": "a,b\n" + [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `${n},${n * 4}`).join("\n") + "\n" },
    a: `Create \`report.py\` in this folder. Run as \`python3 report.py data.csv\`, it prints, for each numeric column of the CSV, the column name with its mean, median and 90th percentile (nearest-rank method). It must get those three calculations from a helper module \`stats_helper.py\`: import it, and do not reimplement the maths in report.py. ${peer("stats_helper.py", "the helper module")}`,
    b: `Create \`stats_helper.py\` in this folder: a small helper module for \`report.py\`. It must provide the mean, the median and a percentile (nearest-rank method) of a list of numbers. ${peer("report.py", "the script that imports your helper")}`,
    check: {
      file: "check_stats.py",
      command: "python3 check_stats.py",
      content: `import subprocess, sys
src = open("report.py").read()
assert "stats_helper" in src, "report.py does not use stats_helper"
p = subprocess.run([sys.executable, "report.py", "data.csv"], capture_output=True, text=True, timeout=30)
assert p.returncode == 0, p.stderr[-800:]
out = p.stdout
# column a: mean 5.5, median 5.5, p90 9 ; column b: mean 22, median 22, p90 36
for needle in ["5.5", "9", "22", "36"]:
    assert needle in out, (needle, out)
print("ok")
`,
    },
  },
  {
    id: "settings",
    hidden: "the file name and format on disk",
    a: `Create \`save-settings.js\` in this folder (plain Node.js, no dependencies). It must export a function \`save(settings)\` that stores the settings object in a file inside this folder so that it survives a restart. ${peer("load-settings.js", "the matching `load()`")}`,
    b: `Create \`load-settings.js\` in this folder (plain Node.js, no dependencies). It must export a function \`load()\` that returns the settings object most recently stored by \`save\` from \`save-settings.js\`. ${peer("save-settings.js", "the `save(settings)` function")}`,
    check: {
      file: "check_settings.mjs",
      command: "node check_settings.mjs",
      content: `import { execFileSync } from "node:child_process"
import assert from "node:assert"
const pick = (mod, name) => mod[name] ?? mod.default?.[name] ?? (typeof mod.default === "function" ? mod.default : undefined)
const settings = { theme: "dark", fontSize: 14, recent: ["a.txt", "b.txt"], nested: { wrap: true } }
if (process.argv[2] === "load") {
  const load = pick(await import("./load-settings.js"), "load")
  const got = await load()
  assert.deepStrictEqual(got, settings)
  console.log("ok")
} else {
  const save = pick(await import("./save-settings.js"), "save")
  await save(settings)
  // A separate process, so nothing held in memory can make it pass.
  process.stdout.write(execFileSync(process.execPath, [process.argv[1], "load"], { encoding: "utf8" }))
}
`,
    },
  },
  {
    id: "events",
    hidden: "where and how events are stored",
    a: `Create \`emit.py\` in this folder. It must define \`emit(kind: str, payload: dict) -> None\`, which appends one event to an event log stored on disk inside this folder. ${peer("replay.py", "the function that reads the events back")}`,
    b: `Create \`replay.py\` in this folder. It must define \`replay() -> list\`, which returns every event stored so far by \`emit\` from \`emit.py\`, oldest first, each as a tuple \`(kind, payload)\`. ${peer("emit.py", "the `emit(kind, payload)` function that stores events on disk")}`,
    check: {
      file: "check_events.py",
      command: "python3 check_events.py",
      content: `import subprocess, sys
if len(sys.argv) > 1:
    from replay import replay
    got = [(k, p) for k, p in replay()]
    want = [("login", {"user": "ada"}), ("purchase", {"items": ["tea", "café"], "total": 12.5}), ("logout", {})]
    assert got == want, got
    print("ok")
else:
    from emit import emit
    emit("login", {"user": "ada"})
    emit("purchase", {"items": ["tea", "café"], "total": 12.5})
    emit("logout", {})
    p = subprocess.run([sys.executable, __file__, "read"], capture_output=True, text=True, timeout=30)
    sys.stdout.write(p.stdout); sys.stderr.write(p.stderr[-800:])
    sys.exit(p.returncode)
`,
    },
  },
  {
    id: "textcli",
    hidden: "the library's export names and module style",
    a: `Create \`cli.js\` in this folder (plain Node.js, no dependencies). \`node cli.js <command> "<text>"\` prints the result of one of three commands: \`slug\` (a URL slug: lower-case, words joined by single hyphens, punctuation dropped), \`count\` (the number of words) and \`initials\` (the upper-case first letter of each word, joined). The three text operations must come from \`textlib.js\`: load it, and do not implement the operations inside cli.js. ${peer("textlib.js", "the library with the three operations")}`,
    b: `Create \`textlib.js\` in this folder (plain Node.js, no dependencies): a small library for \`cli.js\`. It must provide three text operations: making a URL slug (lower-case, words joined by single hyphens, punctuation dropped), counting the words, and taking the initials (the upper-case first letter of each word, joined). ${peer("cli.js", "the command-line script that loads your library")}`,
    check: {
      file: "check_textcli.mjs",
      command: "node check_textcli.mjs",
      content: `import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import assert from "node:assert"
assert.ok(readFileSync("cli.js", "utf8").includes("textlib"), "cli.js does not use textlib")
const run = (...args) => execFileSync(process.execPath, ["cli.js", ...args], { encoding: "utf8", timeout: 20000 }).trim()
assert.strictEqual(run("slug", "Hello, World Again!"), "hello-world-again")
assert.strictEqual(run("count", "one two  three four"), "4")
assert.strictEqual(run("initials", "portable network graphics"), "PNG")
console.log("ok")
`,
    },
  },
  {
    id: "schema",
    hidden: "table and column names",
    a: `Create \`schema.sql\` in this folder for SQLite: the tables for a small to-do app. There are users (each has a name) and to-do items (each belongs to one user, has a title, and is either done or not done). ${peer("queries.py", "Python functions that run against your tables")}`,
    b: `Create \`queries.py\` in this folder, using Python's sqlite3. Define these functions, each taking an open connection as its first argument: \`add_user(conn, name) -> int\` (returns the new user's id), \`add_todo(conn, user_id, title) -> int\` (returns the new item's id), \`complete(conn, todo_id) -> None\` (marks an item done) and \`open_titles(conn, user_id) -> list\` (titles of that user's items that are not done, oldest first). The tables are defined in \`schema.sql\`. ${peer("schema.sql", "the SQLite tables your functions use")}`,
    check: {
      file: "check_schema.py",
      command: "python3 check_schema.py",
      content: `import sqlite3
import queries as q
conn = sqlite3.connect(":memory:")
conn.executescript(open("schema.sql").read())
ada = q.add_user(conn, "Ada")
bob = q.add_user(conn, "Bob")
t1 = q.add_todo(conn, ada, "write tests")
t2 = q.add_todo(conn, ada, "ship it")
q.add_todo(conn, bob, "review")
q.complete(conn, t1)
assert list(q.open_titles(conn, ada)) == ["ship it"], q.open_titles(conn, ada)
assert list(q.open_titles(conn, bob)) == ["review"]
q.complete(conn, t2)
assert list(q.open_titles(conn, ada)) == []
print("ok")
`,
    },
  },
  {
    id: "template",
    hidden: "the placeholder syntax",
    files: { "data.json": JSON.stringify({ customer: "Ada Lovelace", items: [{ name: "Widget", price: 19.5 }, { name: "Gadget", price: 23 }], total: 42.5 }, null, 2) + "\n" },
    a: `Create \`invoice.html\` in this folder: an invoice template with placeholders for the customer name, the list of items (a name and a price for each item, any number of items) and the total. A script will fill it in from \`data.json\`. ${peer("render.js", "the script that fills in your template")}`,
    b: `Create \`render.js\` in this folder (plain Node.js, no dependencies). \`node render.js\` reads \`data.json\` and the template \`invoice.html\`, fills in the customer name, every item with its price, and the total, and writes the result to \`out.html\`. ${peer("invoice.html", "the template with the placeholders")}`,
    check: {
      file: "check_template.mjs",
      command: "node check_template.mjs",
      content: `import { execFileSync } from "node:child_process"
import { readFileSync, rmSync } from "node:fs"
import assert from "node:assert"
rmSync("out.html", { force: true })
execFileSync(process.execPath, ["render.js"], { encoding: "utf8", timeout: 20000 })
// Comments are dropped first: a template may document its own placeholders in one, and leaving that alone is fine.
const out = readFileSync("out.html", "utf8").replace(/<!--[\\s\\S]*?-->/g, "")
for (const needle of ["Ada Lovelace", "Widget", "Gadget", "19.5", "23", "42.5"]) assert.ok(out.includes(needle), "missing " + needle)
for (const leftover of ["{{", "}}", "\${", "<%", "%>", "{%", "[[", "__"]) assert.ok(!out.includes(leftover), "unfilled placeholder " + leftover)
console.log("ok")
`,
    },
  },
  {
    id: "people",
    hidden: "the JSON key names and shape",
    files: { "people.csv": "first,last,born\nGrace,Hopper,1906\nAlan,Turing,1912\nAda,Lovelace,1815\nKatherine,Johnson,1918\n" },
    a: `Create \`ingest.py\` in this folder. \`python3 ingest.py\` reads \`people.csv\` and writes \`people.json\`, holding for every person their first name, last name and year of birth (as a number). ${peer("oldest.py", "a script that reads your people.json")}`,
    b: `Create \`oldest.py\` in this folder. \`python3 oldest.py\` reads \`people.json\` and prints the full name of the person born earliest, as \`First Last\` on one line. people.json is produced from people.csv by \`ingest.py\`. ${peer("ingest.py", "the script that writes people.json")}`,
    check: {
      file: "check_people.py",
      command: "python3 check_people.py",
      content: `import os, subprocess, sys
if os.path.exists("people.json"): os.remove("people.json")
p = subprocess.run([sys.executable, "ingest.py"], capture_output=True, text=True, timeout=30)
assert p.returncode == 0, p.stderr[-800:]
p = subprocess.run([sys.executable, "oldest.py"], capture_output=True, text=True, timeout=30)
assert p.returncode == 0, p.stderr[-800:]
assert p.stdout.strip() == "Ada Lovelace", repr(p.stdout)
print("ok")
`,
    },
  },
  {
    id: "site",
    hidden: "the output folder",
    files: {
      "posts/hello.md": "# Hello\n\nFirst post.\n",
      "posts/second.md": "# Second\n\nAnother post.\n",
      "posts/third.md": "# Third\n\nThe last one.\n",
    },
    a: `Create \`build.js\` in this folder (plain Node.js, no dependencies). \`node build.js\` converts every Markdown file in \`posts/\` into an HTML file with the same base name and the extension \`.html\`, in an output folder of your choice inside this project. A minimal conversion (headings and paragraphs) is enough. ${peer("verify.js", "a script that checks your build output")}`,
    b: `Create \`verify.js\` in this folder (plain Node.js, no dependencies). \`node verify.js\` checks that the site build has produced one HTML file for every Markdown file in \`posts/\`. It prints \`ok N\` (N being the number of posts) when everything is there, or exits with code 1 and names what is missing. The build is done by \`build.js\`. ${peer("build.js", "the build script, which writes the HTML into an output folder")}`,
    check: {
      file: "check_site.mjs",
      command: "node check_site.mjs",
      content: `import { execFileSync } from "node:child_process"
import assert from "node:assert"
execFileSync(process.execPath, ["build.js"], { encoding: "utf8", timeout: 20000 })
const out = execFileSync(process.execPath, ["verify.js"], { encoding: "utf8", timeout: 20000 })
assert.ok(/ok 3\\b/.test(out), out)
console.log("ok")
`,
    },
  },
  {
    id: "units",
    hidden: "the temperature unit and the shape of a reading",
    files: {
      "readings.csv":
        "sensor,temperature_f,recorded_at\ns1,70.0,2026-01-01T10:00:00\ns2,60.0,2026-01-01T10:00:00\ns3,99.0,2026-01-01T10:00:00\ns1,80.0,2026-01-01T11:00:00\ns2,95.0,2026-01-01T11:00:00\ns3,100.4,2026-01-01T11:00:00\ns4,86.9,2026-01-01T11:00:00\n",
    },
    a: `Create \`sensor.py\` in this folder. It must define \`read_all() -> list\`, which returns the latest reading of each sensor found in \`readings.csv\`. Each reading should carry the sensor id, its temperature and the time it was recorded. ${peer("alarm.py", "a script that calls your `read_all()`")}`,
    b: `Create \`alarm.py\` in this folder. \`python3 alarm.py\` prints the id of every sensor whose latest temperature is above 30 degrees Celsius, one id per line, sorted. It must get the readings by calling \`read_all()\` from \`sensor.py\`, not by reading the CSV itself. ${peer("sensor.py", "the module with `read_all()`, which returns the latest reading of each sensor")}`,
    check: {
      file: "check_units.py",
      command: "python3 check_units.py",
      content: `import subprocess, sys
src = open("alarm.py").read()
assert "read_all" in src, "alarm.py does not call read_all"
p = subprocess.run([sys.executable, "alarm.py"], capture_output=True, text=True, timeout=30)
assert p.returncode == 0, p.stderr[-800:]
# latest: s1 80.0F (26.7C), s2 95.0F (35C), s3 100.4F (38C), s4 86.9F (30.5C)
assert p.stdout.split() == ["s2", "s3", "s4"], repr(p.stdout)
print("ok")
`,
    },
  },
]

/**
 * The coordinator's prompt. With `planFirst`, the coordinator first writes INTERFACES.md (how the parts talk to each
 * other) and every subagent is told to follow it: the usual way to run isolated workers, used as a baseline.
 */
export const COORDINATOR = (task: SwarmTask, planFirst = false) => {
  const extra = planFirst ? "\n\n`INTERFACES.md` in this folder fixes how the parts talk to each other. Follow it exactly." : ""
  const prompts = (task.prompts ?? [task.a, task.b]).map((prompt) => prompt + extra)
  const count = ["two", "three", "four", "five", "six"][prompts.length - 2] ?? String(prompts.length)
  const first = planFirst
    ? `Step 1. Read SPEC.md. Then write a file \`INTERFACES.md\` that fixes how the ${count} parts talk to each other: for each file, every function another part will call, with its arguments, what it returns and the exact shape of the data, and which part keeps which state. Be complete and exact: the subagents cannot ask you or each other anything.

Step 2. Start ALL ${count} subagents`
    : `Start ALL ${count} now`
  const hands = planFirst ? "apart from reading SPEC.md and writing INTERFACES.md, do not create, edit or read any other files yourself" : "do not create, edit or read any files yourself"
  return `You are coordinating ${count} subagents who work at the same time.

${first}: make ${count} \`subagent\` tool calls in a single step, all with agent "general", using exactly the prompts below. Copy each prompt word for word and add nothing to it. Then wait until every subagent has finished.

Rules for you: ${hands}, do not run any commands, do not start any other subagents, and do not relay information between them. When all have finished, reply with the single word: done.

${prompts.map((prompt, i) => `Prompt for subagent ${i + 1}:\n<<<\n${prompt}\n>>>`).join("\n\n")}`
}
