import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { JSDOM } from "jsdom"
import ts from "typescript"
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing"

// Load only our entry through TypeScript. BB itself handles CSS and JSX in a real build.
const hooks = registerHooks({
  load(url, context, next) {
    if (url === new URL("../voice.css", import.meta.url).href) {
      return { format: "module", source: "", shortCircuit: true }
    }
    if (url !== new URL("../app.tsx", import.meta.url).href) return next(url, context)
    const source = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      fileName: "app.tsx",
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText
    return { format: "module", source, shortCircuit: true }
  },
})
const dom = new JSDOM("<!doctype html><body></body>", { url: "https://bb.example.test/" })
const { window } = dom
Object.defineProperty(window, "isSecureContext", { value: true })
const track = { readyState: "live", stop() { this.readyState = "ended" } }
Object.defineProperty(window.navigator, "mediaDevices", {
  value: { getUserMedia: async () => {
    track.readyState = "live"
    return { getAudioTracks: () => [track], getTracks: () => [track] }
  } },
})
window.RTCPeerConnection = class {
  createDataChannel() { return this.channel = { close() {} } }
  addTrack() {}
  async createOffer() { return { sdp: "test-offer" } }
  async setLocalDescription() {}
  async setRemoteDescription() { this.channel.onopen() }
  close() {}
}
for (const name of ["window", "document", "navigator", "Node", "HTMLElement", "RTCPeerConnection", "MutationObserver"]) {
  Object.defineProperty(globalThis, name, { value: window[name], configurable: true })
}
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app")
const { fireEvent, waitFor, act } = await import("@testing-library/react")
const { createElement, Fragment } = await import("react")
const { useComposer } = await import("@get-bb/plugin-sdk/app")
const app = await loadPluginApp(() => import("../app.tsx"))
hooks.deregister()
const { actions: [action], banners: [panel] } = app.composerCustomizations[0]
function ComposerSlots() {
  const composer = useComposer()
  return createElement(Fragment, {},
    createElement("div", { "data-testid": "banner" }, createElement(panel.component)),
    createElement("div", { "data-testid": "actions" }, composer.layout === "expanded" && createElement(action.component)))
}
const registration = { ...panel, component: ComposerSlots }
const threadId = "thr_example"
const context = { projectId: "proj_test", threadId }

function mount(t, { providerId = "codex", picker = providerId, text = "", delivery = "sent", partial = false,
  extra = [], agent = {}, fresh = false, composer = {}, target = registration, settings } = {}) {
  let end = () => {}
  const deliveries = [], summaries = [], cancelled = [], begins = []
  const slot = renderSlot(target, {}, {
    settings,
    context: fresh ? { ...context, threadId: null } : context,
    sdk: { threads: { send: async payload => {
      deliveries.push(payload)
      return { ok: true, delivery }
    } } },
    threads: { [threadId]: { status: "ready", thread: { id: threadId, providerId } } },
    composer: { text, isRunning: !fresh, selection: { providerId: picker }, layout: "expanded", ...composer },
    rpc: {
      begin: payload => { begins.push(payload); return {} },
      summaryStart: payload => { summaries.push(payload); return { status: "running" } },
      summaryRead: () => ({ status: "ready", text: "A list review was requested." }),
      summaryCancel: payload => { cancelled.push(payload); return null },
      read: ({ revision }) => revision === -1 ? {
        phase: "ready", revision: 1, sdp: "answer", contextCount: 2, thinking: false,
        captions: partial ? [{ id: 1, role: "user", text: "Check the", final: false }] : [
          { id: 1, role: "user", text: "Check the list.", final: true },
          { id: 2, role: "assistant", text: "I can help.", final: true },
          ...extra,
        ],
      } : new Promise(resolve => { end = () => resolve({ phase: "closed", revision: 2, captions: [] }) }),
      end: () => { end(); return { phase: "closed", revision: 2, captions: [] } },
      ...agent,
    },
  })
  t.after(() => slot.lifecycle.unmount())
  return Object.assign(slot, { deliveries, summaries, cancelled, begins })
}

test("only public SDK imports and test dependencies", async () => {
  const result = await experimental_scanPublicSdkOnly(process.cwd(), {
    allow: [/^react$/, /^jsdom$/, /^typescript$/, /^@testing-library\/react$/],
  })
  assert.deepEqual(result.violations, [])
  assert.deepEqual(result.privateDependencies, [])
})

// A component that hands the test its own composer, for changing the pickers.
function withComposer() {
  const held = {}
  const target = { ...registration, component: () => {
    held.composer = useComposer()
    return createElement(registration.component)
  } }
  return { held, target, pick: selection => act(async () => { await held.composer.setSelection(selection) }) }
}

test("hide for unsupported providers and when the picker does not match the chat", t => {
  for (const options of [{ providerId: "acp-opencode" }, { providerId: "acp-grok", picker: undefined },
    { providerId: "acp-opencode", picker: "codex" }, { picker: "acp-cursor" },
    { providerId: "codex", picker: "claude-code" }, { providerId: "claude-code", picker: "acp-antigravity" },
    { providerId: "acp-antigravity", picker: "codex" },
    { fresh: true, picker: "acp-opencode" }, { fresh: true, picker: null }]) {
    const slot = mount(t, options)
    assert.equal(slot.queryAllByRole("button").length, 0)
  }
})

test("one tap sends to a busy thread directly and leaves the BB draft alone", async t => {
  const slot = mount(t)
  assert.equal(slot.inspection.rpcCalls.length, 0)
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  const send = await slot.findByRole("button", { name: "Send last request" })
  const composer = slot.inspection.composer
  assert.equal(composer.submits.length, 0)
  assert.equal(composer.text, "")
  fireEvent.click(send)
  await waitFor(() => assert.equal(slot.deliveries.length, 1))
  assert.equal(slot.deliveries[0].input[0].text, "Check the list.")
  assert.equal(composer.text, "")
  assert.ok((await slot.findByRole("button", { name: "Sent" })).disabled)
  assert.equal(composer.submits.length, 0)
  fireEvent.click(slot.getByRole("button", { name: "End call" }))
  assert.equal(track.readyState, "ended")
})

test("hang-up waits for the correction in transit before enabling any send", async t => {
  const pending = Promise.withResolvers()
  const closing = Promise.withResolvers()
  const monday = { id: 1, role: "user", text: "Use Monday", final: true }
  const friday = { id: 2, role: "user", text: "Use Friday instead", final: true }
  const initial = { phase: "ready", revision: 1, sdp: "answer", captions: [monday], contextCount: 2, thinking: false }
  const slot = mount(t, { providerId: "claude-code", agent: {
    read: ({ revision }) => revision === -1 ? initial : pending.promise,
    end: () => closing.promise,
  } })
  const button = name => slot.getByRole("button", { name })
  fireEvent.click(button("Start Codex Voice"))
  fireEvent.click(await slot.findByRole("button", { name: "End call" }))
  assert.equal(track.readyState, "ended")
  assert.ok(slot.getByText("Finishing transcript…"))
  for (const action of ["Send last request", "Send full transcript", "Summarise and send", "Edit request"]) {
    assert.ok(button(action).disabled)
    fireEvent.click(button(action))
  }
  await act(async () => { closing.resolve({ phase: "closed", revision: 3, captions: [monday] }) })
  assert.ok(button("Send last request").disabled)
  await act(async () => { pending.resolve({ phase: "ready", revision: 2, captions: [friday] }) })
  await slot.findByRole("button", { name: "Done" })
  assert.equal(slot.deliveries.length, 0)
  assert.equal(slot.summaries.length, 0)
  fireEvent.click(button("Send last request"))
  await slot.findByRole("button", { name: "Sent" })
  assert.deepEqual(slot.deliveries.map(d => d.input[0].text), [friday.text])
  fireEvent.click(button("Transcript"))
  assert.equal(slot.getByRole("region", { name: "Full transcript to send" }).textContent,
    "Voice transcript (for context)\n\nYou — Use Monday\n\nYou — Use Friday instead")
})

test("a failed final read requires transcript review before sending", async t => {
  const pending = Promise.withResolvers()
  const slot = mount(t, { agent: {
    read: ({ revision }) => revision === -1 ? {
      phase: "ready", revision: 1, sdp: "answer", contextCount: 1, thinking: false,
      captions: [{ id: 1, role: "user", text: "Check Monday", final: true }],
    } : pending.promise,
    end: () => { pending.reject(new Error("offline")); throw new Error("offline") },
  } })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "End call" }))
  assert.match((await slot.findByRole("alert")).textContent, /words may be missing/)
  const send = slot.getByRole("button", { name: "Send last request" })
  assert.ok(send.disabled)
  fireEvent.click(slot.getByRole("button", { name: "I've checked the transcript" }))
  assert.equal(send.disabled, false)
  assert.equal(slot.deliveries.length, 0)
})

test("the launcher is a single toolbar icon and the bare banner is empty before and after the call", async t => {
  const slot = mount(t)
  const start = slot.getByRole("button", { name: "Start Codex Voice" })
  assert.equal(start.parentElement, slot.getByTestId("actions"))
  assert.equal(start.textContent, "")
  assert.ok(start.querySelector("svg"))
  assert.equal(start.title, "Codex Voice")
  assert.equal(slot.getByTestId("banner").childElementCount, 0)
  assert.equal(slot.queryByRole("checkbox"), null)
  assert.equal(slot.inspection.rpcCalls.length, 0)
  fireEvent.click(start)
  const end = await slot.findByRole("button", { name: "End call" })
  assert.equal(slot.begins[0].includeContext, true)
  assert.equal(slot.queryByRole("button", { name: "Start Codex Voice" }), null)
  fireEvent.click(end)
  fireEvent.click(await slot.findByRole("button", { name: "Done" }))
  const again = await slot.findByRole("button", { name: "Start Codex Voice" })
  assert.equal(slot.getByTestId("banner").childElementCount, 0)
  assert.equal(again.parentElement, slot.getByTestId("actions"))
})

test("a collapsed composer never shows an idle banner", t => {
  const slot = mount(t, { composer: { layout: "compact" } })
  assert.equal(slot.getByTestId("banner").childElementCount, 0)
  assert.equal(slot.queryByRole("button"), null)
})

test("the plugin setting disables chat history and changes the disclosure without adding a checkbox", async t => {
  const slot = mount(t, { providerId: "claude-code", settings: { includeContext: false } })
  assert.equal(slot.queryByRole("checkbox"), null)
  assert.doesNotMatch(slot.getByRole("button", { name: "Start Codex Voice" }).title, /recent and new/)
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  await slot.findByRole("button", { name: "End call" })
  assert.equal(slot.begins[0].includeContext, false)
  assert.equal(slot.begins[0].threadId, threadId)
})

test("keep an unsent draft and release the stream when the composer scope changes", async t => {
  const slot = mount(t, { text: "Keep me" })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  const send = await slot.findByRole("button", { name: "Send last request" })
  assert.ok(!send.disabled)
  fireEvent.click(slot.getByRole("button", { name: "Edit request" }))
  fireEvent.click(slot.getByRole("checkbox"))
  fireEvent.click(slot.getByRole("button", { name: "Add to draft" }))
  const composer = slot.inspection.composer
  await waitFor(() => assert.match(composer.text, /^Keep me[\s\S]+I can help[\s\S]+Check the list./))
  assert.equal(composer.submits.length, 0)
  await slot.behavior.setComposerScope({ kind: "thread", threadId: "thr_another", projectId: "proj_test", environmentId: null })
  assert.equal(track.readyState, "ended")
  assert.equal(slot.queryAllByRole("button").length, 0)
})

test("the editable request is independent of the BB draft and reflects the queue acknowledgement", async t => {
  const slot = mount(t, { text: "Unrelated unsent note", delivery: "queued" })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Edit request" }))
  const editor = slot.getByRole("textbox", { name: "Request for this chat" })
  assert.equal(editor.value, "Check the list.")
  fireEvent.change(editor, { target: { value: "Check the list. Only include Friday." } })
  fireEvent.click(slot.getByRole("button", { name: "Send to Codex" }))
  assert.ok((await slot.findByRole("button", { name: "Queued" })).disabled)
  assert.equal(slot.inspection.composer.text, "Unrelated unsent note")
  assert.equal(slot.inspection.composer.submits.length, 0)
  assert.deepEqual(slot.deliveries, [{ threadId, mode: "steer-if-supported",
    input: [{ type: "text", mentions: [], text: "Check the list. Only include Friday." }] }])
})

test("let the user finish a stalled transcript explicitly, even after hanging up", async t => {
  const slot = mount(t, { partial: true, text: "Unsent" })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  const edit = await slot.findByRole("button", { name: "Edit request" })
  assert.equal(slot.queryAllByRole("button", { name: "Send last request" }).length, 0)
  assert.equal(slot.queryAllByRole("button", { name: "Send full transcript" }).length, 0)
  fireEvent.click(slot.getByRole("button", { name: "End call" }))
  await slot.findByRole("button", { name: "Done" })
  fireEvent.click(edit)
  assert.match(slot.getByText(/unfinished transcript/).textContent, /Check the wording/)
  const editor = slot.getByRole("textbox")
  assert.equal(editor.value, "Check the")
  const send = slot.getByRole("button", { name: "Send to Codex" })
  fireEvent.change(editor, { target: { value: "  " } })
  assert.ok(send.disabled)
  fireEvent.change(editor, { target: { value: "Check the dates." } })
  assert.equal(slot.deliveries.length, 0)
  fireEvent.click(send)
  await slot.findByRole("button", { name: "Sent" })
  assert.deepEqual(slot.deliveries.map(d => d.input[0].text), ["Check the dates."])
  assert.equal(slot.inspection.composer.text, "Unsent")
})

test("send only previewed context and the edited request without repeating the original words", async t => {
  const slot = mount(t)
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Edit request" }))
  const box = slot.getByRole("checkbox", { name: "Include the conversation for context" })
  assert.ok(!box.checked)
  fireEvent.click(box)
  const preview = slot.getByLabelText("Message to BB")
  fireEvent.change(slot.getByRole("textbox"), { target: { value: "Check the dates." } })
  const exact = preview.textContent
  assert.equal(exact, "Voice conversation for context only\n\nCodex — I can help.\n\nMy request\n\nCheck the dates.")
  fireEvent.click(slot.getByRole("button", { name: "Send to Codex" }))
  await slot.findByRole("button", { name: "Sent" })
  assert.deepEqual(slot.deliveries.map(d => d.input[0].text), [
    exact,
  ])
})

test("an unconfirmed send keeps the edited request available without auto-retry or draft changes", async t => {
  const slot = mount(t, { delivery: "unknown", text: "Existing draft" })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Edit request" }))
  fireEvent.change(slot.getByRole("textbox"), { target: { value: "Only Friday." } })
  const send = slot.getByRole("button", { name: "Send to Codex" })
  fireEvent.click(send)
  fireEvent.click(send)
  assert.match((await slot.findByRole("alert")).textContent, /did not confirm/)
  assert.equal(slot.getByRole("textbox").value, "Only Friday.")
  assert.equal(slot.inspection.composer.text, "Existing draft")
  assert.equal(slot.deliveries.length, 1)
  assert.equal(send.disabled, false)
})

test("the full transcript preview equals the BB message after a last-request send and hang-up", async t => {
  const slot = mount(t, { text: "My draft", extra: [
    { id: 3, role: "user", text: "Just Friday.", final: true },
    { id: 4, role: "assistant", text: "OK.", final: true },
    { id: 5, role: "assistant", text: "Unfinished words", final: false },
  ] })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Send last request" }))
  await slot.findByRole("button", { name: "Sent" })
  fireEvent.click(slot.getByRole("button", { name: "End call" }))
  await slot.findByRole("button", { name: "Done" })
  fireEvent.click(slot.getByRole("button", { name: "Transcript" }))
  const preview = slot.getByRole("region", { name: "Full transcript to send" }).textContent
  assert.equal(preview, "Voice transcript (for context)\n\nYou — Check the list.\n\nCodex — I can help.\n\nYou — Just Friday.\n\nCodex — OK.")
  const share = slot.getByRole("button", { name: "Send full transcript" })
  fireEvent.click(share)
  fireEvent.click(share)
  assert.ok((await slot.findByRole("button", { name: "Transcript sent" })).disabled)
  assert.equal(slot.deliveries.length, 2)
  assert.equal(slot.deliveries[0].input[0].text, "Just Friday.")
  assert.deepEqual(slot.deliveries[1], { threadId, mode: "steer-if-supported", input: [{ type: "text", mentions: [], text: preview }] })
  assert.equal(slot.summaries.length, 0)
  assert.equal(slot.inspection.composer.text, "My draft")
  assert.equal(slot.inspection.composer.submits.length, 0)
  assert.equal(slot.getByRole("button", { name: "Summarise and send" }).disabled, false)
})

test("one tap summarises only completed voice turns, then sends just the recap to this busy chat", async t => {
  const slot = mount(t, { text: "Private draft", delivery: "queued", extra: [
    { id: 3, role: "user", text: "I might", final: false },
  ] })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  const share = await slot.findByRole("button", { name: "Summarise and send" })
  fireEvent.click(share)
  fireEvent.click(share)
  assert.ok((await slot.findByRole("button", { name: "Summary queued" })).disabled)
  assert.equal(slot.summaries.length, 1)
  assert.equal(slot.summaries[0].threadId, threadId)
  assert.deepEqual(slot.summaries[0].turns, [
    { role: "user", text: "Check the list." }, { role: "assistant", text: "I can help." },
  ])
  assert.deepEqual(slot.deliveries, [{ threadId, mode: "steer-if-supported", input: [
    { type: "text", mentions: [], text: "Voice call summary (for context)\n\nA list review was requested." },
  ] }])
  assert.equal(slot.inspection.composer.text, "Private draft")
  assert.equal(slot.getByRole("button", { name: "Send full transcript" }).disabled, false)
})

test("a failed summary never silently sends the full transcript", async t => {
  const slot = mount(t, { agent: { summaryRead: () => ({ status: "failed", error: "summary" }) } })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Summarise and send" }))
  assert.match((await slot.findByRole("alert")).textContent, /Nothing was sent/)
  assert.equal(slot.deliveries.length, 0)
  assert.equal(slot.getByRole("button", { name: "Send full transcript" }).disabled, false)
})

test("with an uncertain receipt the generated summary can be retried without another agent", async t => {
  const slot = mount(t, { delivery: "unknown" })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Summarise and send" }))
  await slot.findByRole("alert")
  assert.equal(slot.deliveries.length, 1)
  fireEvent.click(slot.getByRole("button", { name: "Retry summary" }))
  await waitFor(() => assert.equal(slot.deliveries.length, 2))
  assert.equal(slot.summaries.length, 1)
  assert.deepEqual(slot.deliveries[0], slot.deliveries[1])
})

for (const why of ["cancel", "navigation"]) {
  test("a summary finishing after " + why + " must never send", async t => {
    let finish
    const slot = mount(t, { agent: { summaryRead: () => new Promise(resolve => { finish = resolve }) } })
    fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
    fireEvent.click(await slot.findByRole("button", { name: "Summarise and send" }))
    await waitFor(() => assert.ok(finish))
    if (why === "cancel") fireEvent.click(slot.getByRole("button", { name: "Cancel" }))
    else await slot.behavior.setComposerScope({ kind: "thread", threadId: "thr_another", projectId: "proj_test", environmentId: null })
    await waitFor(() => assert.ok(slot.cancelled.length))
    finish({ status: "ready", text: "This must never reach BB." })
    if (why === "cancel") await slot.findByRole("button", { name: "Summarise and send" })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(slot.deliveries.length, 0)
    assert.equal(slot.cancelled[0].jobId, slot.summaries[0].jobId)
  })
}

test("New thread shows Codex Voice before any request and never submits on hang-up", async t => {
  assert.deepEqual(app.composerCustomizations[0].scopes, ["thread", "new-thread"])
  const slot = mount(t, { fresh: true })
  assert.equal(slot.inspection.rpcCalls.length, 0)
  assert.ok(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  await slot.findByRole("button", { name: "Send last request" })
  assert.equal(slot.inspection.rpcCalls[0].input.threadId, null)
  fireEvent.click(slot.getByRole("button", { name: "End call" }))
  await slot.findByRole("button", { name: "Done" })
  assert.equal(slot.deliveries.length, 0)
  assert.equal(slot.inspection.composer.submits.length, 0)
  assert.equal(slot.inspection.composer.text, "")
})

for (const [action, receipt] of [["Send last request", "Sent"], ["Send full transcript", "Transcript sent"],
  ["Summarise and send", "Summary sent"], ["Send to Codex", "Sent"]]) {
  test("New thread uses one native composer submission for " + action, async t => {
    const selection = { providerId: "codex", model: "test-model", reasoningLevel: "high", projectId: context.projectId }
    const slot = mount(t, { fresh: true, composer: { selection } })
    fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
    await slot.findByRole("button", { name: "Edit request" })
    if (action === "Send to Codex") {
      fireEvent.click(slot.getByRole("button", { name: "Edit request" }))
      fireEvent.change(slot.getByRole("textbox"), { target: { value: "Only Friday." } })
    }
    const send = slot.getByRole("button", { name: action })
    fireEvent.click(send)
    fireEvent.click(send)
    assert.ok((await slot.findByRole("button", { name: receipt })).disabled)
    assert.equal(slot.inspection.composer.submits.length, 1)
    assert.deepEqual(slot.inspection.composer.selection, selection)
    assert.deepEqual(slot.inspection.composer.selections, [])
    assert.equal(slot.inspection.composer.text, "")
    assert.deepEqual(slot.deliveries, [])
    assert.equal(track.readyState, "ended")
    if (action === "Summarise and send") assert.equal(slot.summaries[0].threadId, null)
    else assert.equal(slot.summaries.length, 0)
  })
}

for (const [action, expected] of [["Add last request", "Check the list."],
  ["Add full transcript", "Voice transcript (for context)"], ["Summarise and add", "A list review was requested."]]) {
  test("New thread keeps the existing draft and attachment on " + action, async t => {
    const slot = mount(t, { fresh: true, text: "My private note", composer: { attachmentCount: 1 } })
    fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
    const add = await slot.findByRole("button", { name: action })
    assert.equal(slot.queryAllByRole("button", { name: "Send last request" }).length, 0)
    assert.equal(slot.queryAllByRole("button", { name: "Send full transcript" }).length, 0)
    fireEvent.click(add)
    const c = slot.inspection.composer
    await waitFor(() => assert.ok(c.text.includes(expected), c.text))
    assert.ok(c.text.startsWith("My private note"))
    assert.equal(c.attachmentCount, 1)
    assert.deepEqual(c.submits, [])
    assert.deepEqual(slot.deliveries, [])
    fireEvent.click(slot.getByRole("button", { name: "End call" }))
  })
}

test("typing during a New thread summary preserves the draft without submitting or appending", async t => {
  let finish
  const slot = mount(t, { fresh: true, agent: { summaryRead: () => new Promise(resolve => { finish = resolve }) } })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Summarise and send" }))
  await waitFor(() => assert.ok(finish))
  await slot.behavior.setComposerText("Written during the summary.")
  finish({ status: "ready", text: "Test summary" })
  assert.match((await slot.findByRole("alert")).textContent, /settings changed/)
  assert.equal(slot.inspection.composer.text, "Written during the summary.")
  assert.deepEqual(slot.inspection.composer.submits, [])
  assert.deepEqual(slot.deliveries, [])
  fireEvent.click(slot.getByRole("button", { name: "Summarise and add" }))
  await waitFor(() => assert.ok(slot.inspection.composer.text.endsWith("Test summary")))
  assert.equal(slot.summaries.length, 1)
  assert.deepEqual(slot.inspection.composer.submits, [])
})

test("switching projects cancels a New thread summary, releases the mic and leaves the new draft alone", async t => {
  let finish
  const slot = mount(t, { fresh: true, agent: { summaryRead: () => new Promise(resolve => { finish = resolve }) } })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Summarise and send" }))
  await waitFor(() => assert.ok(finish))
  await slot.behavior.setComposerScope({ kind: "new-thread", projectId: "proj_different" })
  await waitFor(() => assert.equal(slot.cancelled.length, 1))
  assert.equal(track.readyState, "ended")
  finish({ status: "ready", text: "Should not be sent." })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(slot.inspection.composer.text, "")
  assert.deepEqual(slot.inspection.composer.submits, [])
})

test("a blocked first message stays in the composer for review without a second send", async t => {
  const slot = mount(t, { fresh: true, composer: { submittingBlockedReason: "Select a machine." } })
  fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
  fireEvent.click(await slot.findByRole("button", { name: "Send full transcript" }))
  assert.match((await slot.findByRole("alert", {}, { timeout: 2500 })).textContent, /waiting for setup/)
  assert.equal(slot.inspection.composer.text, "Voice transcript (for context)\n\nYou — Check the list.\n\nCodex — I can help.")
  assert.deepEqual(slot.inspection.composer.submits, [])
  assert.deepEqual(slot.deliveries, [])
})

for (const change of ["replaced draft", "new model", "new permission mode"]) {
  test("New thread rechecks the original destination after summarising with a " + change, async t => {
    let panel, finish
    const target = { ...registration, component: () => {
      panel = useComposer()
      return createElement(registration.component)
    } }
    const original = change === "replaced draft" ? "My earlier draft." : ""
    const slot = mount(t, { fresh: true, text: original, target,
      agent: { summaryRead: () => new Promise(resolve => { finish = resolve }) } })
    fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
    fireEvent.click(await slot.findByRole("button", { name: original ? "Summarise and add" : "Summarise and send" }))
    await waitFor(() => assert.ok(finish))
    if (original) await slot.behavior.setComposerText("My new draft.")
    else await act(async () => {
      await panel.setSelection(change === "new model" ? { model: "another-model" } : { permissionMode: "default" })
    })
    finish({ status: "ready", text: "Saved recap." })
    assert.match((await slot.findByRole("alert")).textContent, /settings changed/)
    assert.equal(slot.inspection.composer.text, original ? "My new draft." : "")
    assert.deepEqual(slot.inspection.composer.submits, [])
    assert.deepEqual(slot.deliveries, [])
    assert.equal(slot.getByText(/Saved recap/).textContent.includes("Saved recap."), true)
  })
}

const agents = [["codex", "Codex"], ["claude-code", "Claude Code"], ["acp-antigravity", "Antigravity"]]
for (const [providerId, name] of agents) {
  test(name + " existing chat sends the request, transcript and summary to that chat and keeps the draft", async t => {
    const slot = mount(t, { providerId, text: "My draft" })
    fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
    fireEvent.click(await slot.findByRole("button", { name: "Edit request" }))
    fireEvent.change(slot.getByRole("textbox"), { target: { value: "Only Friday." } })
    fireEvent.click(slot.getByRole("button", { name: "Send to " + name }))
    await slot.findByRole("button", { name: "Sent" })
    fireEvent.click(slot.getByRole("button", { name: "Send full transcript" }))
    await slot.findByRole("button", { name: "Transcript sent" })
    fireEvent.click(slot.getByRole("button", { name: "Summarise and send" }))
    await slot.findByRole("button", { name: "Summary sent" })
    assert.deepEqual(slot.deliveries.map(d => [d.threadId, d.mode, d.input.length]),
      Array(3).fill([threadId, "steer-if-supported", 1]))
    assert.deepEqual(slot.deliveries.map(d => d.input[0].text), ["Only Friday.",
      "Voice transcript (for context)\n\nYou — Check the list.\n\nCodex — I can help.",
      "Voice call summary (for context)\n\nA list review was requested."])
    // Model, permissions and other delivery settings stay with BB.
    for (const d of slot.deliveries) assert.deepEqual(Object.keys(d).sort(), ["input", "mode", "threadId"])
    assert.deepEqual([slot.begins[0].threadId, slot.begins[0].providerId], [threadId, providerId])
    assert.deepEqual([slot.summaries[0].threadId, slot.summaries[0].providerId], [threadId, providerId])
    assert.equal(slot.inspection.composer.text, "My draft")
    assert.deepEqual(slot.inspection.composer.submits, [])
    assert.deepEqual(slot.inspection.composer.selections, [])
  })

  test(name + " New thread submits once with its own pickers unchanged", async t => {
    const selection = { providerId, model: "test-model", permissionMode: "accept-edits", projectId: context.projectId }
    const slot = mount(t, { fresh: true, composer: { selection } })
    fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
    await slot.findByRole("button", { name: "Edit request" })
    assert.ok(slot.getByText("Sending starts a new " + name + " thread and ends this call."))
    fireEvent.click(slot.getByRole("button", { name: "Edit request" }))
    fireEvent.click(slot.getByRole("button", { name: "Send to " + name }))
    await slot.findByRole("button", { name: "Sent" })
    assert.deepEqual([slot.begins[0].threadId, slot.begins[0].providerId], [null, providerId])
    assert.equal(slot.inspection.composer.submits.length, 1)
    assert.deepEqual(slot.inspection.composer.selection, selection)
    assert.deepEqual(slot.inspection.composer.selections, [])
    assert.deepEqual(slot.deliveries, [])
    assert.equal(track.readyState, "ended")
  })

  test(name + " says what OpenAI receives before the call starts", t => {
    for (const fresh of [false, true]) {
      const slot = mount(t, { providerId, fresh })
      const start = slot.getByRole("button", { name: "Start Codex Voice" })
      const note = start.getAttribute("aria-describedby")
      if (providerId === "codex") {
        assert.equal(note, null)
        assert.equal(slot.queryAllByText(/OpenAI/).length, 0)
      } else {
        const text = slot.getByText(/OpenAI/)
        assert.equal(text.id, note)
        assert.ok(text.hidden)
        assert.ok(start.title.includes(text.textContent))
        assert.equal(text.textContent, fresh ?
          "A call shares your voice with OpenAI. Only what you send goes to " + name + "." :
          "A call shares your voice and this chat's recent and new messages with OpenAI, including " + name + " replies.")
      }
      assert.deepEqual(slot.inspection.rpcCalls, [])
      slot.lifecycle.unmount()
    }
  })
}

for (const [from, to] of [["codex", "claude-code"], ["claude-code", "acp-antigravity"], ["acp-antigravity", "codex"]]) {
  for (const fresh of [false, true]) {
    test("picking " + to + " during a " + from + (fresh ? " New thread" : " chat") + " call ends it and sends nothing", async t => {
      const { target, pick } = withComposer()
      let finish
      const slot = mount(t, { providerId: from, fresh, target, text: fresh ? "" : "My draft",
        agent: { summaryRead: () => new Promise(resolve => { finish = resolve }) } })
      fireEvent.click(slot.getByRole("button", { name: "Start Codex Voice" }))
      fireEvent.click(await slot.findByRole("button", { name: "Summarise and send" }))
      await waitFor(() => assert.ok(finish))
      await pick({ providerId: to })
      assert.equal(slot.inspection.composer.selection.providerId, to)
      await waitFor(() => assert.equal(slot.cancelled.length, 1))
      assert.equal(track.readyState, "ended")
      finish({ status: "ready", text: "This must never reach BB." })
      await new Promise(resolve => setImmediate(resolve))
      // An existing chat hides voice until the picker matches again. New thread starts afresh.
      assert.equal(slot.queryAllByRole("button", { name: "Start Codex Voice" }).length, fresh ? 1 : 0)
      assert.equal(slot.queryAllByText(/Check the list/).length, 0)
      assert.deepEqual(slot.deliveries, [])
      assert.deepEqual(slot.inspection.composer.submits, [])
      assert.equal(slot.inspection.composer.text, fresh ? "" : "My draft")
      assert.equal(slot.begins.length, 1)
    })
  }
}
