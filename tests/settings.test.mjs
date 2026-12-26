import { test } from "node:test"
import assert from "node:assert/strict"
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing"
import { Calls } from "../lib/calls.ts"
import plugin from "../server.ts"

async function setup(t, settings = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "codex-voice", settings })
  t.after(() => harness.lifecycle.dispose())
  const begin = t.mock.method(Calls.prototype, "begin", () => ({}))
  await plugin(bb)
  async function check(expected, options = {}) {
    const request = {
      threadId: "thr_example", sessionId: crypto.randomUUID(), offer: "test-offer", providerId: "claude-code", ...options,
    }
    assert.deepEqual(await harness.behavior.callRpc("begin", request), {})
    const { threadId, sessionId, providerId, offer } = request
    assert.deepEqual(begin.mock.calls.at(-1).arguments, [{ threadId, sessionId }, providerId, offer, expected])
  }
  return { harness, check }
}

test("chat sharing defaults on for existing chats and respects explicit voice-only calls", async t => {
  const { harness, check } = await setup(t)
  const field = harness.inspection.registrations.settingsDescriptors.includeContext
  assert.equal(field.type, "boolean")
  assert.equal(field.default, true)
  await check(true)
  await check(false, { includeContext: false })
  await check(false, { threadId: null, includeContext: true })
})

test("a client cannot override the host's privacy setting and the next call uses updated settings", async t => {
  const { harness, check } = await setup(t, { includeContext: false })
  await check(false)
  await check(false, { includeContext: true })
  await harness.behavior.setSettings({ includeContext: true })
  await check(true, { includeContext: true })
  await harness.behavior.setSettings({ includeContext: false })
  await check(false, { includeContext: true })
  await harness.behavior.setSettings({ includeContext: null })
  await check(true)
})
