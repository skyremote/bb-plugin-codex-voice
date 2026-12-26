import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk"
import { z } from "zod"
import { Calls } from "./lib/calls.ts"
import { NativeVoice } from "./lib/native.ts"
import { SummaryJobs } from "./lib/summary.ts"
import {
  errors, MAX_ANSWER, MAX_CAPTION, MAX_LINES, MAX_OFFER, MAX_SUMMARY_INPUT,
  MAX_SUMMARY_OUTPUT, providerIds, type Problem,
} from "./lib/shared.ts"

const threadId = z.string().regex(/^thr_[a-z0-9_-]{1,128}$/i).nullable()
const providerId = z.enum(providerIds)
const handle = z.strictObject({
  threadId,
  sessionId: z.uuid(),
})
const problem = z.enum(Object.keys(errors) as [Problem, ...Problem[]])
const job = z.strictObject({ threadId, jobId: z.uuid() })
const summary = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("running") }),
  z.strictObject({ status: z.literal("ready"), text: z.string().min(1).max(MAX_SUMMARY_OUTPUT) }),
  z.strictObject({ status: z.literal("failed"), error: problem }),
])
const speech = z.strictObject({
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1).max(MAX_CAPTION),
})
const snapshot = z.strictObject({
  phase: z.enum(["connecting", "ready", "closed"]),
  revision: z.number().int().nonnegative(),
  sdp: z.string().max(MAX_ANSWER).optional(),
  error: problem.optional(),
  contextCount: z.number().int().nonnegative(),
  thinking: z.boolean(),
  more: z.boolean().optional(),
  captions: z.array(speech.extend({
    id: z.number().int().positive(),
    final: z.boolean(),
  })).max(MAX_LINES),
})

export const rpcContract = defineRpcContract({
  begin: {
    input: handle.extend({ providerId, offer: z.string().min(1).max(MAX_OFFER), includeContext: z.boolean().optional() }),
    output: z.strictObject({ error: problem.optional() }),
  },
  read: {
    input: handle.extend({ revision: z.number().int().min(-1), answered: z.boolean() }),
    output: snapshot,
  },
  end: { input: handle, output: snapshot.nullable() },
  summaryStart: {
    input: job.extend({ providerId, turns: z.array(speech).min(1).max(MAX_SUMMARY_INPUT / 30) }),
    output: summary,
  },
  summaryRead: { input: job, output: summary },
  summaryCancel: { input: job, output: z.null() },
})

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    includeContext: {
      type: "boolean",
      label: "Share chat messages with Codex Voice",
      description: "During calls, OpenAI receives recent and new messages from the chat, including replies from Claude Code and Antigravity. Changes apply to the next call.",
      default: true,
    },
  })
  const calls = new Calls(bb.sdk.threads, events => new NativeVoice(events))
  const summaries = new SummaryJobs(bb.sdk.threads)
  bb.rpc.register(rpcContract, {
    async begin({ offer, providerId, includeContext, ...handle }) {
      const share = handle.threadId !== null && includeContext !== false && (await settings.get()).includeContext
      return calls.begin(handle, providerId, offer, share)
    },
    read: ({ revision, answered, ...handle }) => calls.read(handle, revision, answered),
    end: handle => calls.end(handle),
    summaryStart: ({ turns, providerId, ...handle }) => summaries.start(handle, providerId, turns),
    summaryRead: handle => summaries.read(handle),
    summaryCancel: handle => { summaries.cancel(handle); return null },
  })
  bb.events.on("experimental_thread.events", ({ thread, sequence }) => {
    calls.events(thread, sequence)
    summaries.events(thread)
  })
  const closeThread = (id: string) => {
    calls.closeThread(id)
    summaries.closeThread(id)
  }
  bb.events.on("thread.deleted", ({ thread }) => closeThread(thread.id))
  bb.events.on("thread.archived", ({ thread }) => closeThread(thread.id))
  const sweep = setInterval(() => { calls.sweep(); summaries.sweep() }, 5_000)
  sweep.unref()
  bb.onDispose(async () => {
    clearInterval(sweep)
    await Promise.all([calls.dispose(), summaries.dispose()])
  })
}
