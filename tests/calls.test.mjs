import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing"
import plugin from "../server.ts"
import { Calls, Captions, validOffer } from "../lib/calls.ts"
import { mergeCaptions } from "../lib/browser.ts"
import { completedCall } from "../lib/handoff.ts"
import { MAX_LINES, providerIds, VoiceError } from "../lib/shared.ts"

export const offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AB:CD\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
const id = "thr_one"
const handle = { threadId: id, sessionId: crypto.randomUUID() }
const other = { ...handle, sessionId: crypto.randomUUID() }
const thread = { id, providerId: "codex", archivedAt: null, deletedAt: null }
const row = (n, text = "hello") => ({ threadId: id, id: "r" + n, sourceSeqEnd: n, kind: "conversation", role: "user", initiator: "user", text })

function setup(options = {}) {
  const started = [], updates = [], stopped = [], events = [], rows = [row(1)]
  const calls = new Calls({
    get: async () => thread,
    timeline: async () => ({ rows, maxSeq: rows.length }),
    ...options,
  }, e => {
    events.push(e)
    return {
      async start(sdp, history, newThread, providerId) { started.push({ sdp, history, newThread, providerId }); e.ready("answer") },
      async append(item) { updates.push(item); await tick() },
      async close() { stopped.push(1) },
    }
  })
  return { calls, started, updates, stopped, events, rows }
}

test("only audio and the events channel are negotiated", () => {
  assert.ok(validOffer(offer))
  assert.ok(!validOffer(offer + "m=video 9 RTP/SAVPF 120\r\n"))
  assert.ok(!validOffer(offer.replace("m=application", "m=video")))
  assert.ok(!validOffer("not an offer"))
})

test("overlapping speakers stay separate and the server releases only acknowledged turns", () => {
  const log = new Captions()
  log.update("user", "one ", false)
  log.update("assistant", "yes", false)
  log.update("user", "two", false)
  assert.equal(log.lines[0].text, "one two")
  log.update("user", "One, two.", true)
  log.update("assistant", "Yes.", true)
  assert.deepEqual(log.lines.map(i => i.text), ["One, two.", "Yes."])
  for (let n = 0; n < 60; n++) log.update("user", String(n), true)
  assert.equal(log.lines.length, 62)
  assert.equal(log.batch(77).length, MAX_LINES)
  log.acknowledge(76)
  assert.equal(log.lines.length, 62)
  log.acknowledge(77)
  assert.equal(log.lines.length, 62 - MAX_LINES)
  assert.equal(log.lines.at(-1).text, "59")
})

test("a second tab cannot take over, read or close the first session", async () => {
  const { calls, started, events, stopped } = setup()
  assert.deepEqual(calls.begin(handle, "codex", offer), {})
  assert.equal(calls.begin(other, "codex", offer).error, "busy")
  await tick()
  assert.deepEqual(started[0].history, [{ role: "user", text: "hello" }])
  events[0].caption("user", "private", true)
  const denied = await calls.read(other, -1, false)
  assert.equal(denied.error, "expired")
  assert.equal(denied.sdp, undefined)
  assert.equal(denied.captions.length, 0)
  await calls.end(other)
  assert.equal(stopped.length, 0)
  const result = await calls.read(handle, -1, false)
  assert.equal(result.sdp, "answer")
  assert.equal(result.captions[0].text, "private")
  const waiting = calls.read(handle, result.revision, true)
  events[0].caption("assistant", "hello", true)
  const current = await waiting
  assert.equal(current.captions.length, 1)
  assert.equal(mergeCaptions(result.captions, current.captions).length, 2)
  assert.equal(current.sdp, undefined)
  await calls.end(handle)
  await calls.dispose()
  assert.equal(stopped.length, 1)
})

test("a disconnect wakes the pending read with the last completed correction", async t => {
  const { calls, events } = setup()
  t.after(() => calls.dispose())
  calls.begin(handle, "codex", offer)
  await tick()
  const ready = await calls.read(handle, -1, false)
  const waiting = calls.read(handle, ready.revision, true)
  events[0].caption("user", "Friday instead of Monday", true)
  events[0].fail(new VoiceError("disconnected"))
  const last = await waiting
  assert.equal(last.phase, "closed")
  assert.equal(last.error, "disconnected")
  assert.deepEqual(last.captions.map(c => c.text), ["Friday instead of Monday"])
  assert.deepEqual((await calls.read(other, -1, true)).captions, [])
})

test("hang-up returns unacknowledged lines in bounded batches even with a read in flight", async t => {
  const { calls, events } = setup()
  t.after(() => calls.dispose())
  calls.begin(handle, "codex", offer)
  await tick()
  events[0].caption("user", "already read", true)
  const ready = await calls.read(handle, -1, false)
  const waiting = calls.read(handle, ready.revision, true)
  const expected = Array.from({ length: 2 * MAX_LINES + 1 }, (_, i) => "Line " + i)
  for (const text of expected) events[0].caption("user", text, true)
  let batch = await calls.end(handle)
  let received = (await waiting).captions
  for (let i = 0; i < 5; i++) {
    assert.equal(batch.phase, "closed")
    assert.ok(batch.captions.length <= MAX_LINES)
    received = mergeCaptions(received, batch.captions)
    if (!batch.more) break
    batch = await calls.read(handle, batch.revision, true)
  }
  assert.deepEqual(received.map(c => c.text), expected)
  calls.sweep(Date.now() + 16_000)
  assert.equal((await calls.read(handle, -1, true)).error, "expired")
})

test("clearing context closes the current session before new chat text can reach it", async t => {
  let page = { rows: [row(1)], maxSeq: 1 }
  const { calls, events, updates, stopped } = setup({ timeline: async () => page })
  t.after(() => calls.dispose())
  calls.begin(handle, "codex", offer)
  await tick()
  events[0].caption("user", "old context", true)
  page = { rows: [row(3, "new context")], maxSeq: 3, contextBoundarySeq: 2 }
  calls.events(thread, 3)
  await tick()
  const result = await calls.read(handle, -1, true)
  assert.equal(result.error, "contextCleared")
  assert.deepEqual(result.captions, [])
  assert.deepEqual(updates, [])
  assert.equal(stopped.length, 1)
})

test("a call without chat access validates its provider but never reads the timeline", async t => {
  let lookups = 0, pages = 0
  const { calls, started, updates, stopped } = setup({
    get: async () => { lookups++; return thread },
    timeline: async () => { pages++; throw Error("unexpected access") },
  })
  t.after(() => calls.dispose())
  calls.begin(handle, "codex", offer, false)
  await tick()
  calls.events(thread, 2)
  await tick()
  assert.equal(lookups, 1)
  assert.equal(pages, 0)
  assert.deepEqual(started, [{ sdp: offer, history: [], newThread: false, providerId: "codex" }])
  assert.deepEqual(updates, [])
  calls.events({ ...thread, providerId: "claude-code" }, 3)
  await tick()
  assert.equal(stopped.length, 1)
  calls.begin(other, "claude-code", offer, false)
  await tick()
  assert.equal((await calls.read(other, -1, false)).error, "thread")
  assert.equal(started.length, 1)
})

test("a call longer than the old window keeps every completed turn in order through bursts and retries", async () => {
  const { calls, events } = setup()
  calls.begin(handle, "codex", offer)
  await tick()
  const total = 3 * MAX_LINES + 1
  for (let n = 1; n <= total; n++) events[0].caption(n % 2 ? "user" : "assistant", "Turn " + n, true)
  events[0].caption("assistant", "Not yet", false)
  let all = [], revision = -1
  for (let i = 0; i < 4; i++) {
    const snapshot = await calls.read(handle, revision, true)
    assert.ok(snapshot.captions.length <= MAX_LINES)
    all = mergeCaptions(all, snapshot.captions)
    all = mergeCaptions(all, snapshot.captions)
    revision = snapshot.revision
  }
  const record = completedCall(all)
  assert.equal(record.turns.length, total)
  assert.deepEqual(record.turns.map(line => line.text), Array.from({ length: total }, (_, n) => "Turn " + (n + 1)))
  assert.doesNotMatch(record.transcript, /Not yet/)
  const waiting = calls.read(handle, revision, true)
  events[0].caption("assistant", "Now complete.", true)
  all = mergeCaptions(all, (await waiting).captions)
  assert.equal(completedCall(all).turns.length, total + 1)
  assert.equal(all.at(-1).text, "Now complete.")
  await calls.dispose()
})

test("sync serialises BB updates and ignores other threads, work rows and repeated events", async () => {
  const { calls, rows, updates } = setup()
  calls.begin(handle, "codex", offer)
  await tick()
  rows.push(row(2, "second"))
  calls.events({ ...thread, id: "thr_two" }, 2)
  await tick()
  assert.deepEqual(updates, [])
  calls.events(thread, 2)
  await tick()
  rows.push({ ...row(3), kind: "work" }, { ...row(4, "fourth"), role: "assistant" })
  calls.events(thread, 4)
  calls.events(thread, 4)
  await tick(); await tick(); await tick()
  assert.deepEqual(updates, [{ role: "user", text: "second" }, { role: "assistant", text: "fourth" }])
  await calls.dispose()
})

test("a delayed timeline snapshot never skips ahead to the event's target sequence", async t => {
  let count = 0
  const { calls, updates } = setup({ timeline: async () => ++count < 3
    ? { rows: [row(1)], maxSeq: 1 }
    : { rows: [row(1), row(2, "caught up")], maxSeq: 2 } })
  t.after(() => calls.dispose())
  calls.begin(handle, "codex", offer)
  await tick()
  const ready = await calls.read(handle, -1, false)
  calls.events(thread, 2)
  const updated = await calls.read(handle, ready.revision, true)
  assert.equal(updated.contextCount, 2)
  assert.deepEqual(updates, [{ role: "user", text: "caught up" }])
})

test("cancel while reading history never opens a late native session", async () => {
  let finish
  const { calls, started } = setup({ get: () => new Promise(resolve => { finish = resolve }) })
  calls.begin(handle, "codex", offer)
  await calls.end(handle)
  finish(thread)
  await tick()
  assert.equal(started.length, 0)
  await calls.dispose()
})

test("a stale client, a provider change and a plugin unload all close Codex", async () => {
  for (const reason of ["stale", "provider", "unload", "archived"]) {
    const { calls, stopped } = setup()
    calls.begin(handle, "codex", offer)
    await tick()
    if (reason === "stale") calls.sweep(Date.now() + 38_000)
    if (reason === "provider") calls.events({ ...thread, providerId: "claude-code" }, 4)
    if (reason === "unload") await calls.dispose()
    if (reason === "archived") calls.closeThread(id)
    await tick()
    assert.equal(stopped.length, 1, reason)
    await calls.dispose()
  }
})

test("unavailable threads and native errors close the call without leaking data", async () => {
  const bad = setup({ get: async () => ({ ...thread, providerId: "acp-cursor" }) })
  bad.calls.begin(handle, "codex", offer)
  await tick()
  assert.equal((await bad.calls.read(handle, -1, false)).error, "thread")
  assert.equal(bad.started.length, 0)
  await bad.calls.dispose()
  const { calls, events } = setup()
  calls.begin(handle, "codex", offer)
  await tick()
  events[0].caption("user", "private", true)
  events[0].fail(new VoiceError("limit"))
  const last = await calls.read(handle, -1, false)
  assert.equal(last.error, "limit")
  assert.equal(last.sdp, undefined)
  assert.deepEqual(last.captions, [])
  await calls.dispose()
})

test("BB wire schemas reject forged context, invalid identifiers and oversized offers", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "codex-voice" })
  try {
    await plugin(bb)
    const rpc = (name, args) => harness.behavior.callRpc(name, args)
    assert.equal((await rpc("read", { ...handle, revision: -1, answered: false })).error, "expired")
    for (const changes of [{ initialItems: [] }, { sessionId: "short" }, { threadId: "../other" }, { offer: "x".repeat(90_000) },
      { providerId: "acp-opencode" }, { providerId: "gemini" }, { providerId: null }, { providerId: undefined },
      { includeContext: "false" }]) {
      await assert.rejects(() => rpc("begin", { ...handle, providerId: "codex", offer, ...changes }))
    }
    for (const providerId of providerIds) {
      assert.equal((await rpc("begin", { ...handle, providerId, offer: "bad" })).error, "realtime")
    }
    assert.equal(await rpc("end", handle), null)
  } finally { await harness.lifecycle.dispose() }
})

test("New thread never looks up history or accepts events from an existing chat", async () => {
  const callsMade = []
  const { calls, started, updates, stopped, events } = setup({
    get: async () => { callsMade.push("get"); return thread },
    timeline: async () => { callsMade.push("timeline"); return { rows: [], maxSeq: 0 } },
  })
  const fresh = { threadId: null, sessionId: crypto.randomUUID() }
  const otherWindow = { threadId: null, sessionId: crypto.randomUUID() }
  try {
    assert.deepEqual(calls.begin(fresh, "codex", offer), {})
    assert.equal(calls.begin(otherWindow, "codex", offer).error, "busy")
    await tick()
    assert.deepEqual(started, [{ sdp: offer, history: [], newThread: true, providerId: "codex" }])
    calls.events(thread, 5)
    calls.closeThread(id)
    events[0].caption("user", "A first message", true)
    await tick()
    assert.equal((await calls.read(otherWindow, -1, false)).error, "expired")
    await calls.end(otherWindow)
    const result = await calls.read(fresh, -1, false)
    assert.equal(result.phase, "ready")
    assert.equal(result.contextCount, 0)
    assert.equal(result.captions[0].text, "A first message")
    assert.deepEqual(callsMade, [])
    assert.deepEqual(updates, [])
    await calls.end(fresh)
    assert.equal(stopped.length, 1)
    assert.deepEqual(calls.begin(otherWindow, "codex", offer), {})
  } finally { await calls.dispose() }
})

for (const providerId of providerIds) {
  test("a " + providerId + " chat supplies its own history and live updates, and nothing after it changes provider", async () => {
    const mine = { ...thread, providerId }
    const { calls, started, updates, stopped, rows } = setup({ get: async () => mine })
    calls.begin(handle, providerId, offer)
    await tick()
    assert.deepEqual(started, [{ sdp: offer, history: [{ role: "user", text: "hello" }], newThread: false, providerId }])
    rows.push({ ...row(2, "A new reply"), role: "assistant" })
    calls.events(mine, 2)
    await tick(); await tick(); await tick()
    assert.deepEqual(updates, [{ role: "assistant", text: "A new reply" }])
    assert.equal(stopped.length, 0)
    // Every other provider ends the call, including the supported ones.
    rows.push(row(3, "Not for this call"))
    calls.events({ ...thread, providerId: providerIds.find(id => id !== providerId) }, 3)
    await tick(); await tick()
    assert.equal(updates.length, 1)
    assert.equal(stopped.length, 1)
    assert.equal((await calls.read(handle, -1, false)).error, "thread")
    await calls.dispose()
  })

  test("a call asking for " + providerId + " cannot open another provider's chat", async () => {
    for (const actual of [...providerIds, "acp-opencode"].filter(id => id !== providerId)) {
      let reads = 0
      const { calls, started } = setup({ get: async () => ({ ...thread, providerId: actual }),
        timeline: async () => { reads++; return { rows: [row(1)], maxSeq: 1 } } })
      calls.begin(handle, providerId, offer)
      await tick()
      assert.equal((await calls.read(handle, -1, false)).error, "thread")
      assert.equal(reads, 0)
      assert.equal(started.length, 0)
      await calls.dispose()
    }
  })
}

test("a provider found to have changed during a context update ends the call without sharing it", async () => {
  let providerId = "claude-code"
  const { calls, updates, stopped, rows } = setup({ get: async () => ({ ...thread, providerId }) })
  calls.begin(handle, "claude-code", offer)
  await tick()
  rows.push(row(2, "Not for this call"))
  providerId = "acp-antigravity"
  calls.events({ ...thread, providerId: "claude-code" }, 2)
  await tick(); await tick()
  assert.deepEqual(updates, [])
  assert.equal(stopped.length, 1)
  await calls.dispose()
})

test("New thread can move straight from one provider to another once the first call ends", async () => {
  const { calls, started } = setup()
  const first = { threadId: null, sessionId: crypto.randomUUID() }
  const second = { threadId: null, sessionId: crypto.randomUUID() }
  calls.begin(first, "codex", offer)
  await tick()
  const ending = calls.end(first)
  assert.deepEqual(calls.begin(second, "claude-code", offer), {})
  await ending
  await tick()
  assert.deepEqual(started.map(call => [call.providerId, call.history]), [["codex", []], ["claude-code", []]])
  assert.equal((await calls.read(second, -1, false)).phase, "ready")
  await calls.dispose()
})
