import path from "node:path"
import { Journal } from "./journal.js"
import { fingerprint } from "./store.js"

/**
 * What each agent has been shown of the shared log, and where in its conversation it was shown.
 *
 * A delivery is a block of text placed right after one of the agent's own messages (or at the very start). It is
 * stored with its text and put back in the same place on every later request, so a request only ever grows at the
 * end. That is what keeps the provider's prompt cache hitting: Savant caches the longest unchanged start of a request.
 */
export interface Delivery {
  session: string
  /** Where it goes: "" for the start of the conversation, else the fingerprint and occurrence of the message it follows. */
  anchor: string
  /** The log position this delivery covers up to. The next delivery starts after it. */
  upTo: number
  kind: "catchup" | "briefing" | "feed"
  text: string
  t: number
}

type Row = Delivery | { session: string; retire: true; t: number }

export const FEED_TAG = "[shared log]"

export class Feed {
  private readonly journal: Journal<Row>
  private active = new Map<string, Delivery[]>()
  private cursors = new Map<string, number>()
  private started = new Set<string>()

  constructor(dir: string, root: string) {
    this.journal = new Journal<Row>(path.join(dir, `${root}.feed.jsonl`), (row) => {
      if (!row || typeof row.session !== "string") return
      this.started.add(row.session)
      if ("retire" in row) {
        this.active.delete(row.session)
        return
      }
      if (typeof row.text !== "string") return
      const list = this.active.get(row.session) ?? []
      list.push(row)
      this.active.set(row.session, list)
      this.cursors.set(row.session, Math.max(this.cursors.get(row.session) ?? 0, row.upTo))
    })
  }

  /** Has this agent been given anything yet? False exactly once, on its first request. */
  has(session: string): boolean {
    return this.started.has(session)
  }

  /** The log position this agent has been shown up to. */
  cursor(session: string): number {
    return this.cursors.get(session) ?? 0
  }

  /** Moves the cursor without showing anything (used when an agent starts with no catch-up). */
  start(session: string, upTo: number) {
    this.journal.append([{ session, anchor: "", upTo, kind: "feed", text: "", t: Date.now() }])
  }

  deliver(session: string, anchor: string, upTo: number, kind: Delivery["kind"], text: string) {
    this.journal.append([{ session, anchor, upTo, kind, text, t: Date.now() }])
  }

  /**
   * After a compaction the agent's old messages are gone and the hand-over covers what the deliveries said, so they
   * are dropped from future requests. The cursor stays where it was.
   */
  retire(session: string) {
    this.journal.append([{ session, retire: true, t: Date.now() }])
  }

  /** The anchor for "right after the last message of this request". */
  static anchorAfter(messages: readonly any[]): string {
    if (messages.length === 0) return ""
    const last = fingerprint(messages[messages.length - 1])
    let occurrence = 0
    for (const message of messages) if (fingerprint(message) === last) occurrence++
    return `${last}#${occurrence}`
  }

  /** Returns the request's messages with every stored delivery put back in its place. */
  apply(session: string, messages: readonly any[]): any[] {
    const list = (this.active.get(session) ?? []).filter((d) => d.text)
    if (list.length === 0) return messages.slice()
    const byAnchor = new Map<string, Delivery[]>()
    for (const delivery of list) {
      const group = byAnchor.get(delivery.anchor) ?? []
      group.push(delivery)
      byAnchor.set(delivery.anchor, group)
    }
    const asMessage = (d: Delivery) => ({ role: "user", content: [{ type: "text", text: d.text }] })
    const out: any[] = (byAnchor.get("") ?? []).map(asMessage)
    const counts = new Map<string, number>()
    for (const message of messages) {
      out.push(message)
      const print = fingerprint(message)
      const occurrence = (counts.get(print) ?? 0) + 1
      counts.set(print, occurrence)
      for (const delivery of byAnchor.get(`${print}#${occurrence}`) ?? []) out.push(asMessage(delivery))
    }
    return out
  }
}
