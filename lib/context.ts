import type { BbPluginApi } from "@get-bb/plugin-sdk"
import { hash } from "node:crypto"
import { visibleText } from "./redact.ts"
import { VoiceError, type ProviderId, type Speech } from "./shared.ts"

export { visibleText }

type Threads = BbPluginApi["sdk"]["threads"]
type Timeline = Awaited<ReturnType<Threads["timeline"]>>
type Page = Extract<Timeline, { rows: unknown[] }>
type Row = Page["rows"][number]
type Conversation = Extract<Row, { kind: "conversation" }>
type Thread = Pick<Awaited<ReturnType<Threads["get"]>>, "providerId" | "id" | "archivedAt" | "deletedAt">
export type ContextItem = Speech & { seq: number }
type Versions = Map<string, { length: number; digest: string }>
type Memory = { boundary?: number; versions: Versions }

export const MAX_BYTES = 20_000
export const MAX_ITEMS = 40
const ITEM_BYTES = 5_000
const MAX_SEGMENTS = 24

export function checkThread(thread: Thread, expected: string, providerId: ProviderId) {
  if (thread.id !== expected || thread.providerId !== providerId ||
      thread.archivedAt != null || thread.deletedAt != null) {
    throw new VoiceError("thread")
  }
}

function trimToBytes(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text
  const head = Buffer.from(text).subarray(0, limit - 3).toString("utf8")
  return head.replace(/\uFFFD$/, "").trimEnd() + "…"
}

function messages(rows: Row[], threadId: string, since: number, through = Infinity) {
  const unique = new Map<string, Conversation>()
  for (const row of rows) {
    if (row.threadId !== threadId) continue
    for (const item of row.kind === "turn" ? row.children ?? [] : [row]) {
      if (item.threadId !== threadId || item.kind !== "conversation") continue
      if (item.sourceSeqEnd <= since || item.sourceSeqEnd > through) continue
      if (item.role !== "assistant" &&
          (item.role !== "user" || item.initiator !== "user" || item.senderThreadId != null)) continue
      const previous = unique.get(item.id)
      if (!previous || previous.sourceSeqEnd <= item.sourceSeqEnd) unique.set(item.id, item)
    }
  }
  return [...unique.values()].sort((a, b) => a.sourceSeqEnd - b.sourceSeqEnd)
}

function remember(versions: Versions, id: string, text: string) {
  versions.delete(id)
  versions.set(id, { length: text.length, digest: hash("sha256", text) })
  if (versions.size > MAX_ITEMS) versions.delete(versions.keys().next().value!)
}

export function selectContext(rows: Row[], threadId: string, since = 0): ContextItem[] {
  return selectHistory(messages(rows, threadId, since))
}

function selectHistory(rows: Conversation[], versions?: Versions): ContextItem[] {
  const visible = rows.reverse()
  const questions = visible.filter(row => row.role === "user" && row.text.trim()).slice(0, 4)
  const priority = new Set<Conversation>()
  let reserved = 0
  for (const question of questions) {
    const bytes = Math.min(ITEM_BYTES, Buffer.byteLength(question.text))
    if (reserved + bytes > MAX_BYTES / 3) break
    reserved += bytes
    priority.add(question)
  }
  const result: ContextItem[] = []
  let remaining = MAX_BYTES
  for (const row of [...priority, ...visible.filter(row => !priority.has(row))]) {
    const full = visibleText(row.text)
    if (!full) continue
    const text = trimToBytes(full, Math.min(ITEM_BYTES, remaining))
    result.push({ text, role: row.role, seq: row.sourceSeqEnd })
    if (versions) remember(versions, row.id, full)
    remaining -= Buffer.byteLength(text)
    if (remaining < 128 || result.length >= MAX_ITEMS) break
  }
  return result.sort((a, b) => a.seq - b.seq)
}

function selectChanges(rows: Conversation[], versions: Versions) {
  const items: ContextItem[] = []
  let remaining = MAX_BYTES
  for (const row of rows) {
    const full = visibleText(row.text)
    if (!full) continue
    const previous = versions.get(row.id)
    let change = full
    if (previous) {
      change = hash("sha256", full.slice(0, previous.length)) === previous.digest
        ? full.slice(previous.length).trim()
        : "[Updated message] " + full
    }
    remember(versions, row.id, full)
    if (!change) continue
    const text = trimToBytes(change, ITEM_BYTES)
    remaining -= Buffer.byteLength(text)
    if (remaining < 0 || items.length >= MAX_ITEMS) throw new VoiceError("context")
    items.push({ role: row.role, text, seq: row.sourceSeqEnd })
  }
  return items
}

export async function readContext(threads: Threads, threadId: string, providerId: ProviderId,
  since = 0, memory: Memory = { versions: new Map() }) {
  const initial = memory.boundary === undefined && since === 0
  const query = { threadId, includeNestedRows: true, deferContent: true }
  checkThread(await threads.get({ threadId }), threadId, providerId)
  const first = await threads.timeline({ ...query, segmentLimit: initial ? MAX_SEGMENTS : 4 })
  const boundary = first.contextBoundarySeq ?? 0
  if (memory.boundary !== undefined && memory.boundary !== boundary) throw new VoiceError("contextCleared")
  if (first.maxSeq < since) throw new VoiceError("context")
  const lower = Math.max(since, boundary - 1)
  const rows: Row[] = []
  let page = first
  let remaining = MAX_SEGMENTS
  const visited = new Set<string>()
  while (true) {
    if ((page.contextBoundarySeq ?? 0) !== boundary) throw new VoiceError("contextCleared")
    rows.push(...page.rows)
    if (!initial && page.timelinePage?.olderRowUpdates) rows.push(...page.timelinePage.olderRowUpdates)
    const cursor = page.timelinePage?.olderCursor
    const unseen = (page.timelinePage?.olderRowsSourceSeqEnd ?? 0) > lower
    if (!cursor || (!unseen && cursor.anchorSeq <= lower)) {
      if (!initial && unseen) throw new VoiceError("context")
      break
    }
    remaining -= page.timelinePage.returnedSegmentCount
    if (remaining <= 0 || visited.size >= (initial ? 3 : MAX_SEGMENTS - 1) || visited.has(cursor.anchorId)) {
      if (!initial) throw new VoiceError("context")
      break
    }
    if (initial) {
      const current = selectContext(rows, threadId, lower)
      if (current.some(item => item.role === "user") &&
          (current.length >= MAX_ITEMS || current.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0) >= MAX_BYTES - 128)) break
    }
    visited.add(cursor.anchorId)
    checkThread(await threads.get({ threadId }), threadId, providerId)
    page = await threads.timeline({
      ...query, beforeAnchorId: cursor.anchorId, beforeAnchorSeq: cursor.anchorSeq, segmentLimit: remaining,
    })
  }
  const versions = new Map(memory.versions)
  const visible = messages(rows, threadId, lower, first.maxSeq)
  const items = initial ? selectHistory(visible, versions) : selectChanges(visible, versions)
  memory.versions = initial ? new Map([...versions].reverse()) : versions
  memory.boundary = boundary
  return { items, cursor: first.maxSeq }
}

export class ContextSync {
  private readonly threads: Threads
  private readonly threadId: string
  private readonly providerId: ProviderId
  private readonly memory: Memory = { versions: new Map() }
  private cursor = 0

  constructor(threads: Threads, threadId: string, providerId: ProviderId) {
    this.threads = threads
    this.threadId = threadId
    this.providerId = providerId
  }

  async read() {
    const { items, cursor } = await readContext(this.threads, this.threadId, this.providerId, this.cursor, this.memory)
    this.cursor = cursor
    return { items: items.map(({ role, text }) => ({ role, text })), cursor }
  }
}
