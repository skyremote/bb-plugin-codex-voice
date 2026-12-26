import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { AsyncLocalStorage } from "node:async_hooks"
import childProcess from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing"
import plugin from "../server.ts"
import { NativeVoice } from "../lib/native.ts"
import { summarise } from "../lib/summary.ts"

const executable = fileURLToPath(new URL("./fixtures/codex.mjs", import.meta.url))
const fixtureOptions = new AsyncLocalStorage()
const spawn = childProcess.spawn

before(() => {
  childProcess.spawn = (command, args, options) => {
    assert.equal(command, "codex")
    assert.equal(options.shell, false)
    const config = fixtureOptions.getStore()
    assert.ok(config)
    return spawn(process.execPath, [executable, JSON.stringify(config), ...args], options)
  }
  syncBuiltinESMExports()
})

after(() => {
  childProcess.spawn = spawn
  syncBuiltinESMExports()
})

function fixture(t, { auth = "chatgpt", ephemeral = true, sandbox = "readOnly", summaryMode } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codex-voice-spec-"))
  const log = join(dir, "requests")
  const ready = [], captions = [], errors = []
  let voice, result
  t.after(async () => { await voice?.close(); rmSync(dir, { recursive: true, force: true }) })
  fixtureOptions.run({ log, auth, ephemeral, sandbox, summaryMode }, () => {
    if (summaryMode) result = summarise(history, new AbortController().signal)
    else voice = new NativeVoice({
      ready: sdp => ready.push(sdp), caption: (...args) => captions.push(args),
      fail: error => errors.push(error.code), thinking() {},
    })
  })
  return {
    voice, ready, captions, errors, result,
    requests: () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)),
  }
}

const history = [{ role: "user", text: "Remember the colour." }, { role: "assistant", text: "Blue." }]

test("the BB voice-only RPC exchanges a real CLI fixture transcript without reading chat text", async t => {
  const dir = mkdtempSync(join(tmpdir(), "codex voice rpc "))
  const log = join(dir, "requests")
  const thread = { id: "thr_voice", providerId: "claude-code", archivedAt: null, deletedAt: null }
  const handle = { threadId: thread.id, sessionId: crypto.randomUUID() }
  let pages = 0
  const { bb, harness } = createFakePluginHost({ pluginId: "codex-voice", sdk: { threads: {
    get: async () => thread,
    timeline: async () => { pages++; throw Error("Unexpected timeline access") },
  } } })
  t.after(async () => {
    await harness.lifecycle.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await plugin(bb)
  await fixtureOptions.run({ log, auth: "chatgpt", ephemeral: true, sandbox: "readOnly" }, async () => {
    const rpc = (name, data) => harness.behavior.callRpc(name, data)
    const offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AB:CD\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
    assert.deepEqual(await rpc("begin", { ...handle, offer, providerId: thread.providerId, includeContext: false }), {})
    let response = await rpc("read", { ...handle, revision: -1, answered: false })
    for (let i = 0; i < 3 && !response.captions.length && response.phase !== "closed"; i++) {
      response = await rpc("read", { ...handle, revision: response.revision, answered: !!response.sdp })
    }
    assert.equal(response.phase, "ready")
    assert.equal(response.contextCount, 0)
    const last = await rpc("end", handle)
    assert.equal(last.phase, "closed")
    assert.deepEqual(last.captions, [{ role: "assistant", text: "temp-id", id: 1, final: true }])
    assert.equal(pages, 0)
    const requests = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line))
    const rt = requests.find(message => message.method === "thread/realtime/start").params
    assert.deepEqual(rt.initialItems, [])
    assert.match(rt.prompt, /chose not to share the chat/)
    assert.ok(!requests.some(r => r.method === "thread/inject_items"))
  })
})

test("both layers of voice get the same history and can target only the new disposable session", async t => {
  const f = fixture(t)
  await f.voice.start("test-offer", history, false, "codex")
  await f.voice.append({ role: "user", text: "The number is 47" })
  await f.voice.close()
  const [meta, ...requests] = f.requests()
  assert.equal(existsSync(meta.cwd), false)
  assert.deepEqual(meta.args.slice(0, 3), ["app-server", "--listen", "stdio://"])
  assert.ok(meta.args.includes("shell_tool") && meta.args.includes("hooks"))
  const select = method => requests.filter(m => m.method === method).map(m => m.params)
  const start = select("thread/start")[0]
  assert.equal(start.ephemeral, true)
  assert.equal(start.sandbox, "read-only")
  assert.equal(start.modelProvider, "openai")
  assert.deepEqual(start.environments, [])
  assert.deepEqual(start.config.mcp_servers, { example: { enabled: false }, another: { enabled: false } })
  assert.equal(select("thread/resume").length, 0)
  assert.equal(select("turn/start").length, 0)
  for (const { params } of requests) if (params.threadId) assert.equal(params.threadId, "temp-id")
  const rt = select("thread/realtime/start")[0]
  for (const label of ["Send full transcript", "Summarise and send", "Send last request"]) {
    assert.ok(rt.prompt.includes(label))
  }
  assert.deepEqual(rt.transport, { type: "webrtc", sdp: "test-offer" })
  assert.equal(rt.includeStartupContext, false)
  assert.equal(rt.clientManagedHandoffs, false)
  assert.deepEqual(rt.initialItems, history)
  const injected = select("thread/inject_items")
  assert.equal(injected.length, 2)
  assert.deepEqual(injected[0].items.map(i => [i.role, i.content[0].text]), [["user", "Remember the colour."], ["assistant", "Blue."]])
  assert.equal(injected[1].items[0].content[0].text, "The number is 47")
  const append = select("thread/realtime/appendText")[0]
  assert.equal(append.role, "developer")
  assert.match(append.text, /The number is 47/)
  assert.equal(select("thread/realtime/stop").length, 1)
  assert.deepEqual(f.captions, [["assistant", "temp-id", true]])
  assert.deepEqual(f.ready, ["m=audio temp-id"])
  assert.deepEqual(f.errors, [])
})

test("the native summary agent starts its own read-only turn with only the quoted call", async t => {
  const f = fixture(t, { summaryMode: "normal" })
  assert.equal(await f.result, "The colour was blue.")
  const [meta, ...requests] = f.requests()
  assert.equal(existsSync(meta.cwd), false)
  const start = requests.find(message => message.method === "thread/start").params
  assert.equal(start.ephemeral, true)
  assert.equal(start.sandbox, "read-only")
  assert.deepEqual(start.environments, [])
  assert.deepEqual(start.config.mcp_servers, { example: { enabled: false }, another: { enabled: false } })
  const turns = requests.filter(message => message.method === "turn/start")
  assert.equal(turns.length, 1)
  const params = turns[0].params
  assert.equal(params.threadId, "temp-id")
  assert.deepEqual(params.environments, [])
  assert.deepEqual(JSON.parse(params.input[0].text.split("\n").at(-1)), history)
  assert.deepEqual(params.outputSchema.required, ["summary"])
  assert.ok(!requests.some(r => /realtime|inject_items|resume/.test(r.method)))
})

test("summary rejects invalid final output, failed turns, tool use and incompatible accounts", async t => {
  for (const [summaryMode, code] of [
    ["invalid", "summary"], ["failed", "summary"], ["tool", "isolated"], ["apiKey", "account"],
  ]) {
    const f = fixture(t, { summaryMode, auth: summaryMode === "apiKey" ? "apiKey" : "chatgpt" })
    await assert.rejects(() => f.result, { code })
    const [meta, ...requests] = f.requests()
    assert.equal(existsSync(meta.cwd), false)
    if (code === "account") assert.ok(!requests.some(r => r.method === "turn/start"))
  }
})

test("reject API-key sign-in and non-isolated sessions before sharing any context", async t => {
  for (const options of [{ auth: "apiKey" }, { ephemeral: false }, { sandbox: "workspaceWrite" }]) {
    const f = fixture(t, options)
    await assert.rejects(() => f.voice.start("offer", history, false, "codex"), { code: options.auth ? "account" : "isolated" })
    await f.voice.close()
    assert.equal(f.requests().some(m => ["thread/inject_items", "thread/realtime/start"].includes(m.method)), false)
  }
})

test("a voice call before the first message has an accurate prompt and no injected history", async t => {
  const f = fixture(t)
  await f.voice.start("test-offer", [], true, "codex")
  await f.voice.close()
  const messages = f.requests().slice(1)
  const rt = messages.find(message => message.method === "thread/realtime/start").params
  assert.deepEqual(rt.initialItems, [])
  assert.equal(rt.includeStartupContext, false)
  assert.ok(!messages.some(r => r.method === "thread/inject_items"))
  assert.match(rt.prompt, /New thread/)
  assert.match(rt.prompt, /Sending starts a new Codex thread/)
})

test("the voice names the right recipient and never poses as the chat's own agent", async t => {
  for (const [providerId, name] of [["codex", "Codex"], ["claude-code", "Claude Code"], ["acp-antigravity", "Antigravity"]]) {
    for (const newThread of [false, true]) {
      const f = fixture(t)
      await f.voice.start("test-offer", newThread ? [] : history, newThread, providerId)
      await f.voice.close()
      const { prompt } = f.requests().find(message => message.method === "thread/realtime/start").params
      assert.ok(prompt.includes("then tap Send to " + name + "."))
      assert.equal(prompt.includes("Sending starts a new " + name + " thread"), newThread)
      assert.equal(prompt.includes("That agent is " + name + "."), providerId !== "codex")
      assert.equal(prompt.includes("came from that agent, not from you"), providerId !== "codex" && !newThread)
      assert.doesNotMatch(prompt, /Gemini/)
      if (providerId !== "codex") assert.doesNotMatch(prompt, /Send to Codex|new Codex thread/)
    }
  }
})
