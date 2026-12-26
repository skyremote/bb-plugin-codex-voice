import test from "node:test"
import assert from "node:assert/strict"
import { ContextSync, MAX_BYTES, MAX_ITEMS, checkThread, readContext, selectContext, visibleText } from "../lib/context.ts"
import { rpcError } from "../lib/stdio.ts"
import { childEnvironment } from "../lib/profile.ts"
import { isSupported, providerIds } from "../lib/shared.ts"

const threadId = "thr_example"
const thread = { id: threadId, providerId: "codex", deletedAt: null, archivedAt: null }
const row = (seq, props = {}) => ({
  kind: "conversation", role: "user", text: "Question " + seq,
  id: "row-" + seq, sourceSeqEnd: seq, initiator: "user", senderThreadId: null, threadId, ...props,
})

test("history only includes this thread's conversation, in visible order", () => {
  const rows = [
    row(1), row(2, { kind: "work" }), row(3, { initiator: "system" }),
    row(4, { threadId: "thr_other" }), row(5, { role: "assistant", text: "Reply" }),
    row(6, { initiator: "agent" }), row(7, { senderThreadId: "thr_other" }),
    row(8, { kind: "turn", children: [row(100, { kind: "work" })] }), row(9, { role: "developer" }), row(10),
  ]
  assert.deepEqual(selectContext(rows, threadId), [
    { role: "user", text: "Question 1", seq: 1 },
    { role: "assistant", text: "Reply", seq: 5 },
    { role: "user", text: "Question 10", seq: 10 },
  ])
  assert.deepEqual(selectContext(rows, threadId, 5).map(x => x.seq), [10])
})

test("remove obvious credentials, attachments, code, embeds and internal citation blocks", () => {
  const source = [
    "Hello", "API_KEY = secret", "Bearer value", "data:image/png;base64,Zm9v",
    "::inline-vis{source=\"thread-storage\"}", "<oai-mem-citation>", "secret", "</oai-mem-citation>",
    "\x60\x60\x60js", "secret", "\x60\x60\x60", "Goodbye", "\x60\x60\x60", "secret",
  ].join("\n")
  const text = visibleText(source)
  assert.match(text, /Hello/)
  assert.match(text, /Goodbye/)
  assert.doesNotMatch(text, /secret|Bearer|value\n|inline-vis|citation|base64/)
})

test("bound text by byte and item count, retaining newest messages", () => {
  const rows = Array.from({ length: 220 }, (_, n) => row(n + 1, { text: "é水".repeat(4_000) }))
  const history = selectContext(rows, threadId)
  assert.equal(history.at(-1).seq, 220)
  assert.ok(history.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0) <= MAX_BYTES)
  assert.ok(history.every(item => !item.text.includes("\uFFFD")))
  assert.equal(selectContext(rows.map((_, n) => row(n + 1)), threadId).length, MAX_ITEMS)
})

test("only the three exact BB provider ids are supported", () => {
  assert.deepEqual(providerIds, ["codex", "claude-code", "acp-antigravity"])
  for (const id of providerIds) assert.ok(isSupported(id))
  for (const id of ["acp-opencode", "acp-grok", "acp-cursor", "gemini", "antigravity", "Codex", "toString", "", null, undefined]) {
    assert.equal(isSupported(id), false, String(id))
  }
})

test("a chat must match the provider the call started on, even when both are supported", () => {
  for (const expected of providerIds) {
    for (const providerId of [...providerIds, "acp-opencode"]) {
      const check = () => checkThread({ ...thread, providerId }, threadId, expected)
      if (providerId === expected) assert.doesNotThrow(check)
      else assert.throws(check, { code: "thread" }, expected + " / " + providerId)
    }
    for (const props of [{ id: "thr_other" }, { deletedAt: 4 }, { archivedAt: 1 }]) {
      assert.throws(() => checkThread({ ...thread, providerId: expected, ...props }, threadId, expected), { code: "thread" })
    }
  }
})

test("a mismatched chat is refused before its timeline is read", async () => {
  let reads = 0
  const threads = { get: async () => ({ ...thread, providerId: "claude-code" }), timeline: async () => { reads++ } }
  await assert.rejects(() => readContext(threads, threadId, "codex"), { code: "thread" })
  assert.equal(reads, 0)
})

test("Claude Code and Antigravity share visible messages, never subagent output or tool rows", async () => {
  for (const providerId of ["claude-code", "acp-antigravity"]) {
    const result = await readContext({
      get: async () => ({ ...thread, providerId }),
      timeline: async () => ({ maxSeq: 9, rows: [
        row(1), row(8, { kind: "turn", children: [
          row(2, { role: "assistant", text: "Reading the plan." }),
          row(5, { kind: "work", workKind: "delegation", output: "private", childRows: [
            row(3, { role: "assistant", text: "A subagent reply" }),
          ] }),
          row(6, { kind: "system", text: "Thinking" }),
        ] }), row(9, { role: "assistant", text: "The plan is ready." }),
      ] }),
    }, threadId, providerId)
    assert.deepEqual(result.items.map(item => item.text), ["Question 1", "Reading the plan.", "The plan is ready."])
  }
})

test("honour a BB context boundary and keep tool rows deferred", async () => {
  const result = await readContext({
    get: async () => thread,
    timeline: async options => {
      assert.equal(options.deferContent, true)
      assert.equal(options.includeNestedRows, true)
      return { rows: [row(1), row(2)], maxSeq: 5, contextBoundarySeq: 2 }
    },
  }, threadId, "codex")
  assert.deepEqual(result, { items: [{ seq: 2, role: "user", text: "Question 2" }], cursor: 5 })
})

test("include folded progress messages, never nested tools or other threads", () => {
  const rows = [
    row(1), row(6, { kind: "turn", children: [
      row(2, { role: "assistant", text: "The test word is mango." }),
      row(3, { kind: "work", text: "internal output" }),
      row(4, { threadId: "thr_other", text: "a different thread" }),
      row(5, { role: "assistant", text: "It worked." }),
    ] }), row(5, { role: "assistant", text: "It worked." }),
    row(7, { threadId: "thr_other", kind: "turn", children: [row(8)] }),
  ]
  assert.deepEqual(selectContext(rows, threadId).map(i => i.seq), [1, 2, 5])
})

test("app server gets no inherited keys, BB controls or language runtime overrides", () => {
  const defaults = childEnvironment({})
  assert.equal(defaults.CODEX_HOME, undefined)
  assert.equal(defaults.XDG_CONFIG_HOME, undefined)
  assert.equal(childEnvironment({ XDG_CONFIG_HOME: "/test-config" }).XDG_CONFIG_HOME, "/test-config")
  const env = childEnvironment({ OPENAI_API_KEY: "private", PATH: "/bin", BB_THREAD_ID: "thr_test",
    NODE_OPTIONS: "--require=bad", GOOGLE_ACCESS_TOKEN: "private", CODEX_HOME: "/test" })
  assert.equal(env.PATH, "/bin")
  assert.equal(env.CODEX_HOME, "/test")
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.BB_THREAD_ID, undefined)
  assert.ok(!JSON.stringify(env).includes("private"))
  assert.equal(rpcError("thread/realtime/start", "429 contains private details").code, "limit")
  assert.doesNotMatch(rpcError("thread/start", "invalid private details").message, /private/)
})

test("do not lose the latest question to a long assistant turn", () => {
  const rows = [row(1), ...Array.from({ length: 60 }, (_, i) => row(i + 2, { role: "assistant" }))]
  const history = selectContext(rows, threadId)
  assert.equal(history.length, MAX_ITEMS)
  assert.equal(history[0].seq, 1)
  assert.equal(history.at(-1).seq, 61)
})

test("read a size-limited older page once and keep the first page's live cursor", async () => {
  const pages = []
  const result = await readContext({
    get: async () => thread,
    timeline: async args => {
      pages.push(args)
      if (args.beforeAnchorId) return {
        maxSeq: 13, rows: [row(1)], timelinePage: { returnedSegmentCount: 1, olderCursor: null },
      }
      return { rows: [row(2, { role: "assistant" })], maxSeq: 10, timelinePage: {
        olderCursor: { anchorId: "r2", anchorSeq: 2 }, returnedSegmentCount: 1,
      } }
    },
  }, threadId, "codex")
  assert.equal(result.cursor, 10)
  assert.deepEqual(result.items.map(item => item.seq), [1, 2])
  assert.equal(pages.length, 2)
  assert.equal(pages[1].beforeAnchorSeq, 2)
  assert.equal(pages[1].beforeAnchorId, "r2")
  assert.equal(pages[1].segmentLimit, 23)
})

function liveContext() {
  let page
  const sync = new ContextSync({
    get: async () => thread,
    timeline: async args => {
      assert.equal(args.threadId, threadId)
      assert.equal(args.includeNestedRows, true)
      assert.equal(args.deferContent, true)
      return typeof page === "function" ? page(args) : page
    },
  }, threadId, thread.providerId)
  return value => {
    page = value
    return sync.read()
  }
}

test("the first streaming row is remembered across repetition, extension and rewrite", async () => {
  const read = liveContext()
  const update = (maxSeq, text, id = "part") => read({
    maxSeq, rows: [row(maxSeq, { role: "assistant", id, text })],
  })
  assert.deepEqual((await update(1, "Alpha\n")).items, [{ role: "assistant", text: "Alpha" }])
  assert.deepEqual(await update(2, "Alpha\n"), { items: [], cursor: 2 })
  assert.deepEqual((await update(3, "Alpha\nBeta")).items, [{ role: "assistant", text: "Beta" }])
  assert.deepEqual((await update(4, "Gamma")).items, [{ role: "assistant", text: "[Updated message] Gamma" }])
  assert.deepEqual((await update(5, "Gamma", "another")).items, [{ role: "assistant", text: "Gamma" }])
})

test("streamed continuations are compared after redaction, including after a long starter", async () => {
  const read = liveContext()
  const update = (maxSeq, text) => read({ maxSeq, rows: [row(maxSeq, { id: "part", text })] })
  const prefix = "A".repeat(6000)
  assert.ok(Buffer.byteLength((await update(1, prefix)).items[0].text) <= 5000)
  assert.deepEqual((await update(2, prefix + "\nNext")).items, [{ role: "user", text: "Next" }])
  const masked = await update(3, prefix + "\nNext\npassword = one")
  assert.doesNotMatch(JSON.stringify(masked), /one/)
  assert.deepEqual((await update(4, prefix + "\nNext\npassword = two")).items, [])
})

test("live reads include messages folded between two events and deduplicate overlapping rows", async () => {
  const read = liveContext()
  await read({ rows: [row(1)], maxSeq: 1 })
  const progress = row(2, { role: "assistant", text: "Progress" })
  const result = await read({
    maxSeq: 5, rows: [
      row(5, { kind: "turn", children: [
        progress, row(3, { kind: "work", text: "hidden" }), row(4, { threadId: "thr_other" }),
      ] }),
      row(5, { role: "assistant", text: "Done" }),
    ],
    timelinePage: { olderCursor: null, olderRowUpdates: [progress] },
  })
  assert.deepEqual(result.items.map(item => item.text), ["Progress", "Done"])
})

test("live reads follow size-limited pages through a split turn, including older row updates", async () => {
  const read = liveContext()
  await read({ rows: [row(1)], maxSeq: 1 })
  const calls = []
  const result = await read(({ beforeAnchorId, beforeAnchorSeq }) => {
    calls.push([beforeAnchorId, beforeAnchorSeq])
    if (beforeAnchorId === "part2") return {
      maxSeq: 5, rows: [row(3)], timelinePage: { returnedSegmentCount: 1, olderCursor: null },
    }
    if (beforeAnchorId === "part1") return {
      maxSeq: 5, rows: [row(4)], timelinePage: {
        olderCursor: { anchorId: "part2", anchorSeq: 1 }, returnedSegmentCount: 1, olderRowsSourceSeqEnd: 3,
      },
    }
    return { maxSeq: 5, rows: [row(5)], timelinePage: {
      olderCursor: { anchorId: "part1", anchorSeq: 5 }, returnedSegmentCount: 1, olderRowUpdates: [row(2)],
    } }
  })
  assert.deepEqual(calls, [[undefined, undefined], ["part1", 5], ["part2", 1]])
  assert.equal(result.cursor, 5)
  assert.deepEqual(result.items.map(item => item.text), [2, 3, 4, 5].map(i => row(i).text))
  assert.deepEqual((await read({ maxSeq: 6, rows: [row(2), row(3), row(4), row(5), row(6)] })).items,
    [{ role: "user", text: row(6).text }])
})

test("older row updates without a cursor stay within the first page's snapshot", async () => {
  const read = liveContext()
  await read({ rows: [row(1)], maxSeq: 1 })
  const result = await read({
    maxSeq: 3, rows: [row(3)], timelinePage: {
      olderCursor: null, olderRowsSourceSeqEnd: 1, olderRowUpdates: [row(2), row(4)],
    },
  })
  assert.deepEqual(result.items.map(item => item.text), [row(2).text, row(3).text])
  assert.deepEqual((await read({ maxSeq: 4, rows: [row(4)] })).items, [{ role: "user", text: row(4).text }])
})

test("a context clear stops even a call that started from an empty timeline", async () => {
  const read = liveContext()
  await read({ maxSeq: 0, rows: [], contextBoundarySeq: null })
  await assert.rejects(read({ maxSeq: 2, rows: [row(2)], contextBoundarySeq: 1 }), { code: "contextCleared" })
})

test("partial catch-up fails without consuming updates when the page cursor repeats or the budget runs out", async () => {
  const read = liveContext()
  await read({ rows: [row(1)], maxSeq: 1 })
  const repeated = { maxSeq: 3, rows: [row(3)], timelinePage: {
    olderCursor: { anchorId: "again", anchorSeq: 3 }, returnedSegmentCount: 1,
  } }
  await assert.rejects(read(repeated), { code: "context" })
  await assert.rejects(read({ maxSeq: 3, rows: [row(3)], timelinePage: {
    olderCursor: null, olderRowsSourceSeqEnd: 2,
  } }), { code: "context" })
  const rows = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => row(i + 2))
  await assert.rejects(read({ maxSeq: rows.length + 1, rows }), { code: "context" })
  const result = await read({ maxSeq: 3, rows: [row(2), row(3)] })
  assert.deepEqual(result.items.map(item => item.text), [row(2).text, row(3).text])
})
