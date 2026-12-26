const omitted = "[private value omitted]"
const field = /(?:api[_-]?key|password|passwd|secret(?:[_-]?(?:access[_-]?)?key)?|private[_-]?key|token|authorization|cookie)(?:\\?["'])?\s*[:=]|\bBearer(?=\s|$)/gi
const credentialsInUrl = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]+:[^\s/@]+@/i
const token = /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9_]{24,}|github_pat_[a-zA-Z0-9_]{20,})/g

export function visibleText(source: string) {
  const lines = source
    .replace(/\r\n?/g, "\n")
    .replace(/<oai-mem-citation>[\s\S]*?(?:<\/oai-mem-citation>|$)/gi, "")
    .replace(/^::[\w-]+\{.*\}\s*$/gm, "")
    .replace(/data:[^\s,]{1,120};base64,[a-z0-9+/=]+/gi, "[attachment]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, omitted)
    .split("\n")
  const result: string[] = []
  let fence = ""
  let nextValue = false
  let blockIndent = -1
  for (const line of lines) {
    const marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = ""
      continue
    }
    if (marker) {
      nextValue = false
      fence = marker
      result.push("[code omitted]")
      continue
    }
    const indent = line.search(/\S/)
    if (blockIndent >= 0 && (indent < 0 || indent > blockIndent)) continue
    blockIndent = -1
    let valueStart = -1
    for (const key of line.matchAll(field)) valueStart = key.index + key[0].length
    if (valueStart >= 0) {
      const value = line.slice(valueStart).trim()
      nextValue = !value
      if (/^[|>][-+0-9]*(?:\s+#.*)?$/.test(value)) blockIndent = indent
      result.push(omitted)
    } else if (nextValue) {
      nextValue = indent < 0
    } else {
      result.push(credentialsInUrl.test(line) ? omitted : line.replace(token, omitted))
    }
  }
  return result.join("\n").replace(/\n{3,}/g, "\n\n").trim()
}
