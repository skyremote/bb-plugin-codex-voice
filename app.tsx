import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
  definePluginApp, experimental_useThread as useThread, useBbContext, useComposer, useRpc, useSdk, useSettings,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app"
import { BrowserCall, initial, type CallState } from "./lib/browser.ts"
import {
  addTextToDraft, addToDraft, completedCall, discussion, hasDraft, makeSummary,
  requestText, sendRequest, sendText, watchNewThread,
} from "./lib/handoff.ts"
import { codeOf, errors, isSupported, providers, type Caption, type Problem, type Target } from "./lib/shared.ts"
import type { rpcContract } from "./server.ts"
import "./voice.css"

function Wave() {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeWidth="2.2" aria-hidden="true">
    <path d="M3 10v4m4.5-8v12M12 3v18m4.5-13v8M21 10v4"/>
  </svg>
}

type Launcher = { start: () => void; providerId: Target["providerId"]; share: boolean }
const launchers = new Map<string, Launcher>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function composerKey({ key, scope, selection }: PluginComposerApi) {
  return JSON.stringify([key, scope.kind, scope.projectId, scope.kind === "thread" && scope.threadId, selection?.providerId])
}

function VoiceAction() {
  const key = composerKey(useComposer())
  const launcher = useSyncExternalStore(subscribe, () => launchers.get(key))
  const disclosure = useId()
  if (!launcher) return null
  const { start, providerId, share } = launcher
  const agent = providers[providerId]
  const note = providerId === "codex" ? "" : share
    ? `A call shares your voice and this chat's recent and new messages with OpenAI, including ${agent} replies.`
    : `A call shares your voice with OpenAI. Only what you send goes to ${agent}.`
  return <>
    <button type="button" className="bb-codex-voice-action" aria-label="Start Codex Voice"
      title={note ? "Codex Voice\n" + note : "Codex Voice"}
      aria-describedby={note ? disclosure : undefined} onClick={start}>
      <Wave/>
    </button>
    {note && <span hidden id={disclosure}>{note}</span>}
  </>
}

function Mic({ muted }: { muted: boolean }) {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
    {muted ? <path d="m3 3 18 18M9 5a3 3 0 0 1 6 0v6M9 9v3a3 3 0 0 0 4 2.8M5 11v1a7 7 0 0 0 12 5m2-4v-2"/> :
      <path d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11v1a7 7 0 0 0 14 0v-1"/>}
    <path d="M12 19v3"/>
  </svg>
}

function Timer() {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const start = Date.now()
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1_000)
    return () => clearInterval(timer)
  }, [])
  return <span className="cv-time">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
}

type Share = "transcript" | "summary"
type Receipt = { key: string; delivery: "sent" | "queued"; count: number; mode: Share }

function VoicePanel({ threadId, providerId }: Target) {
  const target: Target = { threadId, providerId }
  const agent = providers[providerId]
  const settings = useSettings()
  const shareChat = threadId !== null && settings.values?.includeContext !== false
  const loading = threadId !== null && settings.isLoading
  const rpc = useRpc<typeof rpcContract>()
  const sdk = useSdk()
  const composer = useComposer()
  const call = useRef<BrowserCall | null>(null)
  const [state, setState] = useState<CallState>(initial)
  const [includeContext, setIncludeContext] = useState(shareChat)
  const [reviewed, setReviewed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [sent, setSent] = useState<{ id: number; delivery: "sent" | "queued" }>()
  const [receipts, setReceipts] = useState<Partial<Record<Share, Receipt>>>({})
  const [notice, setNotice] = useState<Receipt>()
  const [sharing, setSharing] = useState<"summarising" | Share>()
  const [shareError, setShareError] = useState<Problem>()
  const [summary, setSummary] = useState<{ key: string; text: string }>()
  const background = useRef<AbortController | null>(null)
  const [edit, setEdit] = useState<{ request: Caption; context: string; include: boolean }>()
  const sending = useRef(false)
  const [working, setWorking] = useState(false)
  const busy = working || !!sharing
  const first = threadId === null
  const started = first && !!(sent || receipts.transcript || receipts.summary)
  const draftMode = first && !started && hasDraft(composer)
  const finishing = state.phase === "finishing"
  const needsReview = !reviewed && state.phase === "ended" && state.captions.length > 0 && !!state.error
  const unavailable = busy || started || finishing || needsReview || (first && composer.isSubmitting)
  const [added, setAdded] = useState(false)
  const [actionError, setActionError] = useState<Problem>()
  const log = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const ended = state.phase === "ended"
  const live = state.phase === "live"
  const latest = state.captions.filter(item => item.role === "user").at(-1)
  const snapshot = useMemo(() => completedCall(state.captions), [state.captions])
  const count = snapshot.turns.length
  const request = edit?.request ?? latest
  const delivered = request && sent?.id === request.id ? sent.delivery : undefined

  useEffect(() => () => {
    const previous = call.current
    call.current = null
    background.current?.abort()
    previous?.stop()
  }, [])
  useEffect(() => {
    if (log.current && !expanded && stick.current) log.current.scrollTop = log.current.scrollHeight
  }, [state.captions, expanded])
  useEffect(() => {
    setAdded(false)
    setActionError(undefined)
  }, [request?.id])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(undefined), 8_000)
    return () => clearTimeout(timer)
  }, [notice])

  const start = useCallback(() => {
    if (loading || busy || (call.current && !ended)) return
    setIncludeContext(shareChat)
    setSent(undefined)
    setReviewed(false)
    setReceipts({})
    setNotice(undefined)
    setSummary(undefined)
    setShareError(undefined)
    setEdit(undefined)
    setAdded(false)
    setActionError(undefined)
    setExpanded(false)
    stick.current = true
    const next = new BrowserCall(rpc, { threadId, providerId }, value => {
      if (call.current !== next) return
      if (value.error === "contextCleared" || value.error === "thread") {
        background.current?.abort()
        setEdit(undefined)
        setSummary(undefined)
        setShareError(undefined)
        setActionError(undefined)
      }
      setState(value)
    })
    call.current = next
    void next.start(shareChat)
  }, [loading, busy, ended, shareChat, rpc, threadId, providerId])

  const key = composerKey(composer)
  useLayoutEffect(() => {
    if (state.phase !== "idle" || loading) return
    const launcher = { start, providerId, share: shareChat }
    launchers.set(key, launcher)
    listeners.forEach(notify => notify())
    return () => {
      if (launchers.get(key) !== launcher) return
      launchers.delete(key)
      listeners.forEach(notify => notify())
    }
  }, [key, state.phase, loading, start, providerId, shareChat])

  const share = async (mode: Share) => {
    if (!snapshot.hasUser || unavailable || sending.current || receipts[mode]?.key === snapshot.key) return
    sending.current = true
    const active = call.current
    const controller = new AbortController()
    background.current = controller
    const current = () => !controller.signal.aborted && call.current === active
    const assertDestination = first ? watchNewThread(composer) : undefined
    let posting = false
    setActionError(undefined)
    setShareError(undefined)
    setNotice(undefined)
    try {
      // Capture the exact completed turns from this tap. Later speech belongs to a new snapshot.
      let text = snapshot.transcript
      if (mode === "summary") {
        if (summary?.key === snapshot.key) text = summary.text
        else {
          setSharing("summarising")
          text = await makeSummary(rpc, target, snapshot.turns, controller.signal)
          if (!current()) return
          setSummary({ key: snapshot.key, text })
        }
      }
      if (!current()) return
      posting = true
      assertDestination?.()
      if (draftMode) {
        addTextToDraft(composer, target, text)
        setAdded(true)
        return
      }
      setSharing(mode)
      const delivery = await sendText(sdk.threads, composer, target, text, controller.signal)
      if (current()) {
        if (first) active?.stop()
        const receipt = { key: snapshot.key, count, delivery, mode }
        setReceipts(previous => ({ ...previous, [mode]: receipt }))
        setNotice(receipt)
        if (mode === "summary") setSummary(undefined)
      }
    } catch (error) {
      if (current()) setShareError(codeOf(error, !posting ? "summary" : draftMode ? "draft" :
        mode === "summary" ? "summaryDelivery" : "transcriptDelivery"))
    } finally {
      if (background.current === controller) {
        background.current = null
        sending.current = false
        setSharing(undefined)
      }
    }
  }
  const transfer = async (send: boolean) => {
    if (!request || !request.text.trim() || (!request.final && !edit) || unavailable || sending.current || (send && delivered)) return
    sending.current = true
    const active = call.current
    const controller = new AbortController()
    background.current = controller
    const context = edit?.include ? edit.context : ""
    // The edit field is a frozen copy. Only a deliberate action in this
    // editor can confirm words from a still-unfinished transcription.
    const confirmed = edit ? { ...edit.request, final: true } : request
    setWorking(true)
    setActionError(undefined)
    setShareError(undefined)
    try {
      if (send) {
        const delivery = await sendRequest(sdk.threads, composer, target, confirmed, context, controller.signal)
        if (call.current === active) {
          if (first) active?.stop()
          setSent({ id: request.id, delivery })
          setEdit(undefined)
        }
      } else {
        addToDraft(composer, target, confirmed, context)
        setAdded(true)
        setEdit(undefined)
      }
    } catch (error) {
      setActionError(codeOf(error, send ? "handoff" : "draft"))
    } finally {
      if (background.current === controller) background.current = null
      sending.current = false
      setWorking(false)
    }
  }
  if (state.phase === "idle") return null

  const speaking = state.captions.some(line => line.role === "assistant" && !line.final)
  const title = ended ? "Call ended" : finishing ? "Finishing transcript…" : state.phase === "permission" ? "Waiting for microphone" :
    !live ? "Connecting" : state.muted ? "Muted" : speaking ? "Speaking" : state.thinking ? "Thinking" : "Listening"
  const rows = state.captions.slice(-2)
  const error = shareError ?? actionError ?? state.error
  const fullReceipt = receipts.transcript?.key === snapshot.key ? receipts.transcript : undefined
  const summaryReceipt = receipts.summary?.key === snapshot.key ? receipts.summary : undefined
  return <section className="bb-codex-voice cv-panel" aria-label="Codex Voice">
    <div className="cv-header">
      <div className="cv-name">
        <span className={live && !state.muted ? "cv-live" : ""}><Wave/></span>
        <div><strong>Codex Voice</strong>
          <div className="cv-status"><span role="status">{title}</span>{live && <Timer/>}</div>
        </div>
      </div>
      {!ended && live && <button type="button" className="cv-quiet" onClick={() => call.current?.mute(!state.muted)}
        aria-label={state.muted ? "Unmute microphone" : "Mute microphone"} aria-pressed={state.muted}>
        <Mic muted={state.muted}/>{state.muted ? "Unmute" : "Mute"}
      </button>}
      {ended ? <>
        <button type="button" onClick={start} disabled={busy || loading}>{state.error ? "Retry" : "New call"}</button>
        <button type="button" className="cv-quiet" disabled={busy} onClick={() => {
          call.current = null
          setNotice(undefined)
          setReceipts({})
          setSummary(undefined)
          setEdit(undefined)
          setState(initial)
        }}>Done</button>
      </> : !finishing && <button type="button" className="cv-end" onClick={() => call.current?.stop()}>
        {live ? "End call" : "Cancel"}
      </button>}
    </div>
    {state.blocked && <button type="button" className="cv-primary" title={errors.playback}
      onClick={() => void call.current?.play()}>Tap to hear Codex</button>}
    {error && <div className="cv-error" role="alert">{errors[error]}</div>}
    {needsReview && <div className="cv-help">
      Check the last words before sending. You can edit your request if anything is missing.
      <button type="button" onClick={() => setReviewed(true)}>I've checked the transcript</button>
    </div>}
    {summary && shareError && <div className="cv-log cv-preview">{summary.text}</div>}
    {!ended && !finishing && !state.captions.length && <div className="cv-help">
      {first ? "Start talking. BB creates a thread only when you send." :
        !includeContext ? "Voice only. Messages from this chat stay out of the call." :
        <>{live ? (state.contextCount ? "Recent messages from this chat are in context." : "Ready for your first question.") :
          "Using your ChatGPT sign-in and recent messages from this chat."}
          {" "}Speak freely. Only requests you send run in BB.</>}
    </div>}
    {(!!rows.length || edit) && <>
      {edit ? <div className="cv-editor">
        <label>
          <strong>Request for this chat</strong>
          <textarea autoFocus aria-label="Request for this chat" value={edit.request.text}
            rows={3} disabled={working} placeholder="Type your request or add details"
            onKeyDown={event => event.stopPropagation()}
            onChange={event => setEdit({ ...edit, request: { ...edit.request, text: event.target.value } })}/>
        </label>
        {!edit.request.final && <div className="cv-help" role="status">
          This copy came from an unfinished transcript. Check the wording before sending.
        </div>}
        {edit.context && <label className="cv-include">
          <input type="checkbox" checked={edit.include} disabled={working}
            onChange={event => setEdit({ ...edit, include: event.target.checked })}/>
          Include the conversation for context
        </label>}
        {edit.include && edit.request.text.trim() && <div className="cv-log cv-preview" aria-label="Message to BB">
          {requestText({ ...edit.request, final: true }, edit.context)}
        </div>}
      </div> : expanded ? <div className="cv-log cv-expanded cv-preview" tabIndex={0} role="region"
        aria-label="Full transcript to send">{snapshot.transcript}</div> :
      <div className="cv-log" ref={log}
        onScroll={event => {
          const el = event.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16
        }}>
        {rows.map(item => <div key={item.id} className="cv-line">
          <span>{item.role === "user" ? "You" : "Codex"}</span>
          <div>{item.text}{!item.final && <span className="cv-tail">…</span>}</div>
        </div>)}
      </div>}
      {first && !started && !busy ? <div className="cv-help" role="status">
        {draftMode ? added ? "Added to your draft. Review it below and press Send to start the thread." :
          "You have a draft. Add to it and review before sending, or clear the box to send by voice." :
          `Sending starts a new ${agent} thread and ends this call.`}
      </div> : added && !composer.isEmpty && <div className="cv-help" role="status">Added to the message box below. You can edit it there.</div>}
      <div className="cv-actions">
        {!edit && snapshot.hasUser && <button type="button" className="cv-quiet cv-view" aria-expanded={expanded}
          title="Preview the exact completed turns that Send full transcript will post"
          onClick={() => { stick.current = true; setExpanded(!expanded) }}>{expanded ? "Latest" : "Transcript"}</button>}
        {edit ? <>
          <button type="button" className="cv-quiet" disabled={working} onClick={() => setEdit(undefined)}>Back</button>
          <button type="button" className="cv-quiet" title="Append to your unsent message below"
            disabled={unavailable || !edit.request.text.trim() || composer.isSubmitting}
            onClick={() => void transfer(false)}>Add to draft</button>
        </> : !expanded && request && !delivered && <button type="button" className="cv-quiet" disabled={unavailable}
          onClick={() => setEdit({ request, context: discussion(state.captions, request), include: false })}>
          Edit request
        </button>}
        {(!expanded || edit) && !(edit && draftMode) && request && (request.final || edit || delivered) &&
          <button type="button" className="cv-request" disabled={unavailable || !!delivered || !request.text.trim()}
            title={draftMode ? "Append to your unsent message below" : first ? "Start a new thread with this request" :
              "Send this request directly to the current thread. Your draft stays as it is."}
            onClick={() => void transfer(!draftMode)}>{working ? "Sending…" : delivered === "queued" ? "Queued" :
              delivered ? "Sent" : draftMode ? "Add last request" : edit ? `Send to ${agent}` : "Send last request"}</button>}
      </div>
      {!edit && snapshot.hasUser && <div className="cv-share">
        {notice && notice.key !== snapshot.key && <div className="cv-help cv-receipt" role="status">
          {notice.mode === "summary" ? "Summary" : "Transcript"} {notice.delivery} for {notice.count}
          {notice.count === 1 ? " turn" : " turns"}. New speech is available.
        </div>}
        <div className="cv-share-info" role="status">
          {sharing === "summarising" ? <>Codex is summarising the call…
            <button type="button" className="cv-quiet" onClick={() => background.current?.abort()}>Cancel</button></> :
            <>{count} completed {count === 1 ? "turn" : "turns"} · You and Codex
              {state.captions.length > count && " · Unfinished speech excluded"}</>}
        </div>
        <button type="button" className="cv-primary" disabled={unavailable || !!fullReceipt}
          onClick={() => void share("transcript")} title={draftMode ? "Append all completed turns to the draft" : "Post all completed voice turns to this BB chat"}>
          {sharing === "transcript" ? "Sending…" : fullReceipt ? "Transcript " + fullReceipt.delivery :
            draftMode ? "Add full transcript" : "Send full transcript"}
        </button>
        <button type="button" className="cv-summary" disabled={unavailable || !!summaryReceipt}
          onClick={() => void share("summary")} title={draftMode ? "Append a Codex summary to the draft" :
            "A separate Codex agent summarises the call. Only the summary goes to this BB chat."}>
          {sharing === "summarising" ? "Summarising…" : sharing === "summary" ? "Sending…" :
            summaryReceipt ? "Summary " + summaryReceipt.delivery : draftMode ? "Summarise and add" :
            summary?.key === snapshot.key ? "Retry summary" : "Summarise and send"}
        </button>
      </div>}
    </>}
  </section>
}

function ThreadBanner({ threadId, picked }: { threadId: string; picked?: string }) {
  const { thread } = useThread(threadId)
  if (!thread || !isSupported(thread.providerId) || thread.archivedAt || thread.deletedAt) return null
  // Picking another provider in an existing chat makes BB hand off to a new thread.
  // Voice would then be about one chat and the message box about another.
  if (picked && picked !== thread.providerId) return null
  return <VoicePanel key={JSON.stringify([threadId, thread.providerId])} threadId={threadId} providerId={thread.providerId} />
}

function Banner() {
  const composer = useComposer()
  const route = useBbContext()
  if (composer.scope.kind === "new-thread") {
    const providerId = composer.selection?.providerId
    if (route.threadId || !isSupported(providerId)) return null
    return <VoicePanel key={JSON.stringify([composer.key, composer.scope.projectId, providerId])} threadId={null} providerId={providerId} />
  }
  if (composer.scope.kind !== "thread" || composer.scope.threadId !== route.threadId) return null
  return <ThreadBanner threadId={composer.scope.threadId} picked={composer.selection?.providerId} />
}

export default definePluginApp(app => {
  app.composer.customize({
    id: "codex-voice",
    scopes: ["thread", "new-thread"],
    actions: [{ id: "start", component: VoiceAction }],
    banners: [{ id: "call", chrome: "bare", component: Banner }],
  })
})
