import type { BbPluginApi } from "@get-bb/plugin-sdk"
import { checkThread, ContextSync } from "./context.ts"
import type { NativeEvents, VoiceLink } from "./native.ts"
import {
  codeOf, LEASE_MS, MAX_CAPTION, MAX_LINES, VoiceError,
  type Caption, type Handle, type Problem, type ProviderId, type Speaker,
} from "./shared.ts"

type Threads = BbPluginApi["sdk"]["threads"]
type LinkFactory = (events: NativeEvents) => VoiceLink
type Phase = "connecting" | "ready" | "closed"
export type Snapshot = {
  phase: Phase
  revision: number
  sdp?: string
  error?: Problem
  captions: Caption[]
  more?: boolean
  contextCount: number
  thinking: boolean
}

export function validOffer(sdp: string) {
  const media = sdp.split(/\r?\n/).filter(line => line.startsWith("m="))
  return /^v=0\r?\n/.test(sdp) && media.length === 2 &&
    media.some(line => line.startsWith("m=audio ")) &&
    media.some(line => line.startsWith("m=application ") && line.includes("webrtc-datachannel")) &&
    /^a=fingerprint:sha-256 /im.test(sdp) && !sdp.includes("\0")
}

export class Captions {
  lines: Caption[] = []
  private number = 0
  private lastBatch?: { revision: number; completed: Set<number> }

  update(role: Speaker, text: string, final: boolean) {
    // User and assistant can overlap. Final notifications replace their partial text.
    let line = this.lines.find(item => item.role === role && !item.final)
    if (!line) {
      if (!text.trim()) return
      line = { id: ++this.number, role, text: "", final: false }
      this.lines.push(line)
    }
    if (final && text.trim().length > MAX_CAPTION) throw new VoiceError("captionLong")
    line.text = final ? text.trim() : (line.text + text).slice(0, MAX_CAPTION)
    line.final = final
    if (final && !line.text) this.lines = this.lines.filter(item => item !== line)
  }

  // The next read confirms receipt of the previous revision. Release only
  // the completed lines that were actually sent in that batch.
  acknowledge(revision: number) {
    if (revision !== this.lastBatch?.revision) return
    const { completed } = this.lastBatch
    this.lines = this.lines.filter(line => !completed.has(line.id))
    this.lastBatch = undefined
  }

  batch(revision: number) {
    const lines = this.lines.slice(0, MAX_LINES).map(line => ({ ...line }))
    this.lastBatch = { revision, completed: new Set(lines.filter(line => line.final).map(line => line.id)) }
    return lines
  }
}

class Call {
  readonly handle: Handle
  readonly providerId: ProviderId
  private context?: ContextSync
  private link?: VoiceLink
  private done?: Promise<void>
  private phase: Phase = "connecting"
  private error?: Problem
  private thinking = false
  private revision = 0
  private sdp?: string
  private captions = new Captions()
  private contextCount = 0
  private cursor = 0
  private target = 0
  private syncing = false
  private wake?: () => void
  private endTime = Date.now() + LEASE_MS
  private deadline?: ReturnType<typeof setTimeout>

  constructor(handle: Handle, providerId: ProviderId) {
    this.handle = handle
    this.providerId = providerId
  }

  get closed() { return this.phase === "closed" }
  get expires() { return this.endTime }

  private notify() {
    this.revision++
    this.wake?.()
  }

  async connect(offer: string, create: LinkFactory, threads: Threads, includeContext: boolean) {
    this.deadline = setTimeout(() => void this.stop("timeout"), 38_000)
    try {
      const { threadId } = this.handle
      if (threadId !== null) {
        if (includeContext) this.context = new ContextSync(threads, threadId, this.providerId)
        else checkThread(await threads.get({ threadId }), threadId, this.providerId)
      }
      const initial = await this.context?.read() ?? { items: [], cursor: 0 }
      if (this.closed) return
      this.cursor = initial.cursor
      this.contextCount = initial.items.length
      this.link = create({
        ready: sdp => {
          if (this.closed || this.phase !== "connecting") return
          clearTimeout(this.deadline)
          this.sdp = sdp
          this.phase = "ready"
          this.notify()
          void this.sync()
        },
        caption: (role, text, final) => {
          if (this.closed) return
          try { this.captions.update(role, text, final) }
          catch (error) { void this.stop(codeOf(error, "captionLong")); return }
          this.notify()
        },
        thinking: active => { this.thinking = active; this.notify() },
        fail: error => void this.stop(error.code),
      })
      await this.link.start(offer, initial.items, threadId === null, this.providerId, !!this.context)
    } catch (error) {
      await this.stop(codeOf(error, "codex"))
    }
  }

  changed(sequence: number) {
    this.target = Math.max(sequence, this.target)
    void this.sync()
  }

  private async sync() {
    if (!this.context || this.syncing || this.phase !== "ready" || !this.link) return
    this.syncing = true
    try {
      let retryTarget = 0
      while (!this.closed && this.target > this.cursor) {
        const target = this.target
        const update = await this.context.read()
        if (this.closed) return
        if (update.cursor < retryTarget) throw new VoiceError("context")
        for (const item of update.items) {
          if (this.closed) return
          await this.link.append(item)
          this.contextCount++
        }
        this.cursor = update.cursor
        if (update.items.length) this.notify()
        if (this.cursor < target) {
          retryTarget = target
          await new Promise(resolve => setTimeout(resolve, 100))
        }
      }
    } catch (error) {
      void this.stop(codeOf(error, "context"))
    } finally {
      this.syncing = false
    }
  }

  async read(revision: number, answered: boolean): Promise<Snapshot> {
    if (!this.closed) this.endTime = Date.now() + LEASE_MS
    if (answered) this.sdp = undefined
    this.captions.acknowledge(revision)
    if (this.revision === revision && !this.closed) {
      this.wake?.()
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => this.wake?.(), 2_500)
        this.wake = () => { clearTimeout(timer); this.wake = undefined; resolve() }
      })
    }
    const current = this.revision
    const captions = this.captions.batch(current)
    const more = this.captions.lines.length > captions.length
    if (more) this.revision++
    return {
      phase: this.phase, revision: current, contextCount: this.contextCount,
      captions, thinking: this.thinking,
      ...(more ? { more } : {}),
      ...(this.sdp ? { sdp: this.sdp } : {}), ...(this.error ? { error: this.error } : {}),
    }
  }

  stop(error?: Problem) {
    if (this.done) return this.done
    this.phase = "closed"
    this.error = error
    this.endTime = Date.now() + 15_000
    if (error === "thread" || error === "contextCleared" || error === "expired" ||
        (error && error !== "disconnected" && this.sdp)) {
      this.captions.lines = []
    }
    this.sdp = undefined
    this.thinking = false
    this.context = undefined
    clearTimeout(this.deadline)
    this.notify()
    this.done = this.link?.close().catch(() => {}) ?? Promise.resolve()
    return this.done
  }
}

export class Calls {
  // One New thread slot per BB host, with the same random session guard as a chat.
  private calls = new Map<Handle["threadId"], Call>()
  private threads: Threads
  private create: LinkFactory
  private disposed = false

  constructor(threads: Threads, factory: LinkFactory) {
    this.threads = threads
    this.create = factory
  }

  begin(handle: Handle, providerId: ProviderId, offer: string, includeContext = true): { error?: Problem } {
    if (this.disposed || !validOffer(offer)) return { error: "realtime" }
    const existing = this.calls.get(handle.threadId)
    if (existing && !existing.closed) return { error: "busy" }
    const call = new Call(handle, providerId)
    this.calls.set(handle.threadId, call)
    void call.connect(offer, this.create, this.threads, includeContext)
    return {}
  }

  private find(handle: Handle) {
    const call = this.calls.get(handle.threadId)
    return call?.handle.sessionId === handle.sessionId ? call : undefined
  }

  async read(handle: Handle, revision: number, answered: boolean): Promise<Snapshot> {
    return this.find(handle)?.read(revision, answered) ?? {
      phase: "closed", revision: 0, captions: [], contextCount: 0, error: "expired", thinking: false,
    }
  }

  async end(handle: Handle) {
    const call = this.find(handle)
    if (!call) return null
    const done = call.stop()
    const last = await call.read(-1, false)
    if (!last.more) void done.then(() => {
      if (this.find(handle) === call) this.calls.delete(handle.threadId)
    })
    return last
  }

  events(thread: Parameters<typeof checkThread>[0], sequence: number) {
    const call = this.calls.get(thread.id)
    if (!call || call.closed || call.handle.threadId === null) return
    try { checkThread(thread, call.handle.threadId, call.providerId) }
    catch { void call.stop("thread"); return }
    call.changed(sequence)
  }

  closeThread(threadId: string) {
    void this.calls.get(threadId)?.stop("thread")
  }

  sweep(now = Date.now()) {
    for (const call of this.calls.values()) {
      if (call.expires <= now) {
        void call.stop("expired")
        this.calls.delete(call.handle.threadId)
      }
    }
  }

  async dispose() {
    this.disposed = true
    await Promise.all([...this.calls.values()].map(call => call.stop("expired")))
    this.calls.clear()
  }
}
