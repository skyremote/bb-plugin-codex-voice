Open **New thread**, choose **Codex**, **Claude Code** or **Google Antigravity** and tap **Codex Voice** above the message box. Talk through an idea before you write a prompt. In an existing chat with one of them, you can ask a follow-up about the recent conversation.

The voice is always Codex. Messages you send go to the agent in your chat. Antigravity is where BB runs Gemini, and it can run other models too.

## Choose what goes into BB

- **Send last request** sends your last completed question or instruction. **Edit request** lets you change the words first.
- **Send full transcript** sends the completed turns from both speakers in order. **Transcript** shows exactly what will go into the message.
- **Summarise and send** asks a separate read-only Codex agent for a short recap. Only the recap goes into the thread.

On a blank New thread screen, sending creates the thread and ends the call. If the box already contains a draft or files, you can add to it and review everything before pressing Send. In an existing chat, a voice message leaves your draft alone.

**End call** releases your microphone immediately. Wait for **Finishing transcript…** to disappear, then check your last request. After a connection issue, the panel asks you to review the transcript before sending. You can still send until you choose **Done**, start another call or leave the chat.

## Requirements and privacy

Use BB 0.52 or later with a compatible Codex CLI signed in to ChatGPT on the BB host. Native realtime voice is experimental. You need account access, a microphone and WebRTC. Use HTTPS for remote access. Tested with Codex CLI 0.177.1 on macOS.

OpenAI processes your voice. Existing chats share recent and new messages by default, including replies from Claude Code or Antigravity. For sensitive chats, uncheck **Share recent and new chat messages with Codex Voice** before starting. The plugin then skips the chat history and live updates. New thread always starts without chat history.

Voice and summaries can count towards account limits. The plugin needs no separate API key or speech service. BB runs messages you send with your selected permissions.
