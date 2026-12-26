import test from "node:test"
import assert from "node:assert/strict"
import { visibleText } from "../lib/redact.ts"

const omitted = "[private value omitted]"

test("redact quoted credentials in inline, nested and line-wrapped JSON", () => {
  for (const key of ["password", "api_key", "apiKey", "AccessToken", "refresh_token", "client_secret"]) {
    const body = JSON.stringify({ auth: { [key]: "example-marker" } })
    assert.equal(visibleText("Config: " + body), omitted)
    assert.equal(visibleText(JSON.stringify(body)), omitted)
    assert.equal(visibleText(body.replace(':"example-marker"', ':\r\n  "example-marker"')), omitted)
  }
})

test("hide common configuration, headers, connection strings and multiline values", () => {
  const examples = [
    "export DB_PASSWORD='example-marker'",
    "AWS_SECRET_ACCESS_KEY = example-marker",
    "'api-key' = 'example-marker'",
    "Authorization: Basic example-marker",
    "Authorization: Bearer\nexample-marker",
    "Cookie: session=example-marker",
    "postgres://myuser:example-marker@localhost/db",
    "password:\n\n  example-marker",
    '{"secret":"one", "password":\n  "example-marker"}',
    "private_key: |- # config\n  example-marker\n  more private text",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nexample-marker\n-----END OPENSSH PRIVATE KEY-----",
  ]
  for (const example of examples) {
    assert.equal(visibleText("Before\n" + example + "\nAfter"), "Before\n" + omitted + "\nAfter")
  }
  assert.equal(visibleText("-----BEGIN PRIVATE KEY-----\nexample-marker"), omitted)
})

test("do not transmit indented or unfinished code and respect the opening fence length", () => {
  const tick = "\x60".repeat(3)
  const source = ["Before", "  ~~~json", "example-marker", "  ~~~",
    tick + "\x60", tick, "example-marker", tick + "\x60", "After", tick, "example-marker"]
  assert.equal(visibleText(source.join("\r\n")), "Before\n[code omitted]\n[code omitted]\nAfter\n[code omitted]")
  assert.equal(visibleText("password:\n" + tick + "\nexample-marker\n" + tick), omitted + "\n[code omitted]")
})

test("keep ordinary discussion, nonsecret JSON, inline code and surrounding text", () => {
  const text = "We discussed password resets, API key rotation and token limits.\n" +
    '{"tokenCount":3,"passwordPolicy":"strict","url":"https://example.test/"}\n' +
    "Read \x60secrets.json\x60 for setup."
  assert.equal(visibleText(text), text)
  for (const prefix of ["sk-", "ghp_", "github_pat_"]) {
    assert.equal(visibleText("Before " + prefix + "x".repeat(32) + " after"), "Before " + omitted + " after")
  }
})
