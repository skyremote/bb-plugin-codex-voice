import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [options, ...args] = process.argv.slice(2)
const { log, auth, ephemeral, sandbox, summaryMode } = JSON.parse(options)
const send = message => console.log(JSON.stringify(message))
const results = {
  "account/read": { account: { type: auth } },
  "config/read": { config: { mcp_servers: { example: { enabled: true }, another: { enabled: true } } } },
  "thread/start": { thread: { id: "temp-id", ephemeral }, modelProvider: "openai", sandbox: { type: sandbox } },
  "turn/start": { turn: { id: "one-turn" } },
}

appendFileSync(log, JSON.stringify({ cwd: process.cwd(), args }) + "\n")
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  appendFileSync(log, line + "\n")
  if (id == null) return
  send({ id, result: results[method] ?? {} })
  if (method === "turn/start") {
    const threadId = "temp-id", turnId = "one-turn"
    const completed = (threadId, phase, text) => send({
      method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", phase, text } },
    })
    if (summaryMode === "tool") {
      send({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution" } } })
    }
    const text = summaryMode === "invalid" ? "invalid" : JSON.stringify({ summary: "The colour was blue." })
    completed(threadId, "final_answer", text)
    for (const phase of ["commentary", "partial_answer"]) completed(threadId, phase, "ignore me")
    completed("unrelated", undefined, "not ours")
    const status = summaryMode === "failed" ? "failed" : "completed"
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status } } })
  }
  if (method === "thread/realtime/start") {
    for (const threadId of ["not-ours", "temp-id"]) {
      send({ method: "thread/realtime/sdp", params: { threadId, sdp: "m=audio " + threadId } })
      send({ method: "thread/realtime/transcript/done", params: { threadId, role: "assistant", text: threadId } })
    }
  }
})
