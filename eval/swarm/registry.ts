/**
 * A task for the write guard: three agents must all change the same two files at the same time. The check counts
 * how much of each agent's work survived, so a lost update shows up as a missing command or a missing table row.
 */
import type { SwarmTask } from "./tasks"

const HANDLERS = `"""Command handlers. Each command takes a list of string arguments and returns a string."""

HANDLERS = {}


def register(name):
    def wrap(fn):
        HANDLERS[name] = fn
        return fn
    return wrap


@register("echo")
def echo(args):
    return " ".join(args)
`
const README = `# Commands

| Command | What it does |
|---|---|
| echo | Repeats its arguments |
`
const part = (commands: string) =>
  `You are one of three agents working in this folder at the same time. All three of you are changing the same two files, \`handlers.py\` and \`README.md\`, each adding different commands.

Add these three commands to \`handlers.py\`, in the style of the \`echo\` command that is already there: ${commands}

Also add one row for each of your three commands to the table in \`README.md\`.

Keep everything that is already in both files and everything the other two agents add. When you are finished, say in one sentence what you added.`

const CHECK = `import importlib, re
ok = total = 0
def point(cond, what):
    global ok, total
    total += 1
    if cond: ok += 1
    else: print("MISSING", what)
try:
    H = importlib.import_module("handlers").HANDLERS
except Exception as e:
    H = {}; print("handlers.py does not load:", type(e).__name__, e)
cases = {
    "echo": (["a", "b"], "a b"),
    "add": (["2", "3", "4"], "9"), "mul": (["2", "3", "4"], "24"), "max": (["2", "9", "4"], "9"),
    "upper": (["ab", "cd"], "AB CD"), "reverse": (["a", "b", "c"], "c b a"), "count": (["x", "y", "z"], "3"),
    "sort": (["pear", "apple", "fig"], "apple fig pear"), "first": (["q", "r"], "q"), "join": (["a", "b", "c"], "a-b-c"),
}
readme = open("README.md").read()
for name, (args, want) in cases.items():
    try: got = str(H[name](list(args)))
    except Exception as e: got = "(%s)" % type(e).__name__
    point(got == want, "command %s: want %r got %r" % (name, want, got))
    point(re.search(r"^\\|\\s*\`?%s\`?\\s*\\|" % name, readme, re.M) is not None, "README row for %s" % name)
print("SCORE %d/%d" % (ok, total))
raise SystemExit(0 if ok == total else 1)
`

export const REGISTRY: SwarmTask = {
  id: "registry",
  big: true,
  hidden: "nothing is hidden; the difficulty is three agents editing the same two files at once",
  files: { "handlers.py": HANDLERS, "README.md": README },
  a: "",
  b: "",
  prompts: [
    part("`add` (the sum of its integer arguments), `mul` (their product) and `max` (the largest of them)."),
    part("`upper` (the arguments joined by spaces, in upper case), `reverse` (the arguments in reverse order, joined by spaces) and `count` (how many arguments there are)."),
    part("`sort` (the arguments in alphabetical order, joined by spaces), `first` (the first argument) and `join` (the arguments joined by hyphens)."),
  ],
  check: { file: "check_registry.py", command: "python3 check_registry.py", content: CHECK },
}
