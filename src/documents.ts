import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"

/**
 * Reads whole files into one text for Savant to see in a single request, next to the task's history.
 *
 * This is the part of the plugin that needs a long window: a question such as "is this claim backed by any of these
 * 139 documents?" is answered by showing the model all of them at once, with no index and no retrieval step.
 * The text is built in path order, whatever order the files were asked for, so a second question over the same
 * files starts with the same bytes and SubQ serves the read from its cache.
 */
export interface Gathered {
  text: string
  /** Paths read, relative to the project. */
  files: string[]
  /** Paths asked for but not read, each with the reason. */
  left: string[]
  chars: number
}

const SKIP = new Set([".git", ".opencode", "node_modules", ".venv", "__pycache__", "dist", "build"])
const MAX_FILE_BYTES = 8 * 1024 * 1024

export function gather(root: string, base: string, names: string[], maxChars: number, clean: (text: string) => string = (text) => text): Gathered {
  const wanted = new Map<string, string>()
  const left: string[] = []
  const add = (file: string) => wanted.set(path.relative(root, file), file)
  const walk = (dir: string, depth: number) => {
    if (depth > 12) return
    for (const name of readdirSync(dir).sort()) {
      if (SKIP.has(name) || name.startsWith(".")) continue
      const p = path.join(dir, name)
      let s
      try { s = statSync(p) } catch { continue }
      if (s.isDirectory()) walk(p, depth + 1)
      else if (s.isFile()) add(p)
    }
  }
  for (const name of names) {
    const p = path.resolve(base, String(name))
    const rel = path.relative(root, p)
    // Only files of this project: a recall must not become a way to read the rest of the machine.
    if (rel.startsWith("..") || path.isAbsolute(rel)) { left.push(`${name} (outside the project)`); continue }
    if (rel.split(path.sep).some((part) => SKIP.has(part))) { left.push(`${name} (not readable through memory)`); continue }
    let s
    try { s = statSync(p) } catch { left.push(`${name} (not found)`); continue }
    if (s.isDirectory()) walk(p, 0)
    else if (s.isFile()) add(p)
  }

  const parts: string[] = []
  const files: string[] = []
  let chars = 0
  for (const rel of [...wanted.keys()].sort()) {
    const file = wanted.get(rel)!
    try {
      if (statSync(file).size > MAX_FILE_BYTES) { left.push(`${rel} (larger than 8 MB)`); continue }
      const raw = readFileSync(file, "utf8")
      if (raw.slice(0, 4096).includes("\u0000")) { left.push(`${rel} (not text)`); continue }
      const block = `=== DOCUMENT: ${rel} ===\n${clean(raw)}`
      if (chars + block.length > maxChars) { left.push(`${rel} (no room left)`); continue }
      parts.push(block)
      files.push(rel)
      chars += block.length + 2
    } catch {
      left.push(`${rel} (could not be read)`)
    }
  }
  return { text: parts.join("\n\n"), files, left, chars }
}
