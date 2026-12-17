import assert from "node:assert/strict"
import { test } from "node:test"
import { configKey, expandEnv, isTrusted, readSkillMcp, trustedSkillRoots, type ServerConfig } from "../src/skill-mcp.ts"

const doc = (frontmatter: string, body = "# Skill\nBody.\n") => `---\n${frontmatter}\n---\n${body}`
const ok = (text: string) => {
  const parsed = readSkillMcp(text)
  assert.equal(parsed.status, "ok", parsed.status === "invalid" ? parsed.error : parsed.status)
  return Object.fromEntries((parsed as Extract<typeof parsed, { status: "ok" }>).servers)
}
const invalid = (text: string, pattern: RegExp) => {
  const parsed = readSkillMcp(text)
  assert.equal(parsed.status, "invalid", JSON.stringify(parsed))
  assert.match((parsed as Extract<typeof parsed, { status: "invalid" }>).error, pattern)
}

test("skills without frontmatter or without mcp declare nothing", () => {
  for (const text of ["# Just markdown", "", doc("name: plain\ndescription: No servers."), doc("name: x\nmcpish: true")])
    assert.deepEqual(readSkillMcp(text), { status: "none" })
})

test("block YAML local and remote servers parse to the OpenCode config shape", () => {
  assert.deepEqual(ok(doc(`name: incident-triage
description: "Triage incidents: uses honeycomb and slack"
metadata:
  opencode/autoinvoke: true
mcp:
  # Comments and blank lines are ignored.

  slack:
    type: local
    command: [npx, -y, "slack-mcp-server@1.2.3"]
    cwd: /tmp/work
    environment:
      SLACK_TOKEN: "{env:SLACK_TOKEN}"   # trailing comment
      MODE: 'read # only'
    timeout:
      startup: 5000
  honeycomb:
    type: remote
    url: https://mcp.honeycomb.io/mcp
    headers:
      Authorization: "Bearer {env:HONEYCOMB_KEY}"
    oauth: false
    protocol: auto
    pool: true
disable-model-invocation: false`)), {
    slack: { type: "local", command: ["npx", "-y", "slack-mcp-server@1.2.3"], cwd: "/tmp/work",
      environment: { SLACK_TOKEN: "{env:SLACK_TOKEN}", MODE: "read # only" }, timeout: { startup: 5000 } },
    honeycomb: { type: "remote", url: "https://mcp.honeycomb.io/mcp",
      headers: { Authorization: "Bearer {env:HONEYCOMB_KEY}" }, oauth: false, protocol: "auto", pool: true },
  })
})

test("block sequences, CRLF, a BOM and an inline JSON mapping are accepted", () => {
  const expected = { docs: { type: "local", command: ["node", "server.js", "--port", "8080"] } }
  assert.deepEqual(ok(doc("mcp:\n  docs:\n    type: local\n    command:\n      - node\n      - server.js\n      - --port\n      - '8080'")), expected)
  assert.deepEqual(ok("\uFEFF" + doc("mcp:\n  docs:\n    type: local\n    command: [node, server.js, --port, '8080']").replace(/\n/g, "\r\n")), expected)
  assert.deepEqual(ok(doc('mcp: {"docs": {"type": "local", "command": ["node", "server.js", "--port", "8080"]}}')), expected)
})

test("numbers and booleans only become typed where the schema expects them", () => {
  invalid(doc("mcp:\n  docs:\n    type: local\n    command: [node, 8080]"), /command must be a non-empty list of strings/)
  invalid(doc("mcp:\n  docs:\n    type: local\n    command: [node]\n    environment:\n      PORT: 8080"), /environment values must be strings/)
  invalid(doc("mcp:\n  docs:\n    type: local\n    command: [node]\n    timeout:\n      startup: '5000'"), /positive integer/)
  invalid(doc("mcp:\n  docs:\n    type: local\n    command: [node]\n    pool: 'yes'"), /pool must be true or false/)
})

test("the plugin owns disabled and codemode; unknown keys and types are rejected", () => {
  invalid(doc("mcp:\n  docs:\n    type: local\n    command: [node]\n    disabled: false"), /disabled is managed by opencode-dynamic-mcp/)
  invalid(doc("mcp:\n  docs:\n    type: local\n    command: [node]\n    codemode: true"), /codemode is managed/)
  invalid(doc("mcp:\n  docs:\n    type: local\n    command: [node]\n    url: https://x"), /url is not a supported local server key/)
  invalid(doc("mcp:\n  docs:\n    type: remote\n    url: https://x\n    command: [node]"), /command is not a supported remote server key/)
  invalid(doc("mcp:\n  docs:\n    type: socket"), /type must be "local" or "remote"/)
  invalid(doc("mcp:\n  docs:\n    type: remote\n    url: ftp://x"), /url must be an http\(s\) URL/)
  invalid(doc("mcp:\n  docs:\n    type: local\n    command: []"), /command must be a non-empty list/)
  invalid(doc("mcp:\n  docs:\n    type: remote\n    url: https://x\n    protocol: v9"), /protocol must be one of/)
  invalid(doc("mcp:\n  docs:\n    type: remote\n    url: https://x\n    oauth:\n      scope: read\n      client_secret: 7"), /client_secret must be a non-empty string/)
})

test("server names must be safe tool namespaces", () => {
  for (const name of ["my server", "-docs", "docs.api", "x\\u0000", "café", "__proto__", "_private"])
    invalid(doc(`mcp:\n  "${name}":\n    type: local\n    command: [node]`), /must match/)
  assert.ok(ok(doc("mcp:\n  docs_api-2:\n    type: local\n    command: [node]"))["docs_api-2"])
  // JSON input can't reach Object.prototype either.
  invalid(doc('mcp: {"__proto__": {"type": "local", "command": ["node"]}}'), /declares no servers|must match/)
  assert.equal(({} as Record<string, unknown>).type, undefined)
})

test("unsupported or ambiguous YAML is rejected instead of guessed", () => {
  for (const [frontmatter, pattern] of [
    ["mcp: docs", /mapping of server names/],
    ["mcp:", /mapping of server names/],
    ["mcp: {not json}", /valid JSON/],
    ["mcp:\n  docs: &anchor\n    type: local", /anchors, tags and block scalars/],
    ["mcp:\n  docs:\n    type: local\n    command: |\n      node", /anchors, tags and block scalars/],
    ["mcp:\n  docs:\n    type: local\n    command: [node, [nested]]", /nested flow collections/],
    ["mcp:\n  docs:\n    type: local\n    command:\n      - a: b", /sequence items must be scalars/],
    ["mcp:\n  docs:\n    type: local\n    type: remote", /duplicate key "type"/],
    ["mcp:\n  docs:\n    type: local\n      command: [node]", /unexpected indentation/],
    ["mcp:\n\tdocs:\n    type: local", /tabs are not allowed/],
    ["mcp:\n  docs:\n    type: local\n    command: [node, 'unterminated]", /single-quoted|unterminated/],
    ["mcp:\n  docs:\n    type: local\n    cwd: a: b", /quote values that contain/],
    ["mcp:\n  docs:\n    type: local\n    command: [node]\nmcp:\n  other:\n    type: local", /declared more than once/],
    ["mcp: {}", /declares no servers/],
  ] as const) invalid(doc(frontmatter), pattern)
  invalid("---\nmcp:\n  docs:\n    type: local\n", /frontmatter is not closed/)
})

test("frontmatter keys outside mcp are never parsed, so they cannot break it", () => {
  assert.ok(ok(doc("description: |\n  anything: [goes, here\nmcp:\n  docs:\n    type: local\n    command: [node]")).docs)
})

test("env expansion replaces every reference and fails closed when a variable is missing", () => {
  const config: ServerConfig = { type: "remote", url: "{env:BASE}/mcp", headers: { Authorization: "Bearer {env:TOKEN}", Plain: "x" } }
  assert.deepEqual(expandEnv("docs", config, { BASE: "https://api.test", TOKEN: "s3cret" }),
    { type: "remote", url: "https://api.test/mcp", headers: { Authorization: "Bearer s3cret", Plain: "x" } })
  assert.deepEqual(expandEnv("docs", { type: "local", command: ["run", "{env:A}{env:A}"] }, { A: "1" }), { type: "local", command: ["run", "11"] })
  assert.throws(() => expandEnv("docs", config, { BASE: "https://api.test" }), /MCP server docs needs environment variable TOKEN/)
  assert.deepEqual(expandEnv("docs", config, { BASE: "", TOKEN: "" }).url, "/mcp")
  assert.equal(config.url, "{env:BASE}/mcp")
})

test("config identity ignores key order but not values", () => {
  assert.equal(configKey({ type: "local", command: ["a"], environment: { X: "1", Y: "2" } }),
    configKey({ environment: { Y: "2", X: "1" }, command: ["a"], type: "local" }))
  assert.notEqual(configKey({ type: "local", command: ["a", "b"] }), configKey({ type: "local", command: ["b", "a"] }))
})

test("only global skill folders are trusted, without prefix or traversal confusion", () => {
  const roots = trustedSkillRoots({}, "/home/u")
  assert.deepEqual(roots, ["/home/u/.config/opencode/skills", "/home/u/.config/opencode/skill"])
  assert.deepEqual(trustedSkillRoots({ XDG_CONFIG_HOME: "/xdg" }, "/home/u")[0], "/xdg/opencode/skills")
  assert.equal(isTrusted("/home/u/.config/opencode/skills/triage/SKILL.md", roots), true)
  assert.equal(isTrusted("/home/u/.config/opencode/skill/x.md", roots), true)
  for (const path of ["/home/u/.config/opencode/skills-evil/x/SKILL.md", "/home/u/.config/opencode/skills",
    "/work/repo/.opencode/skills/x/SKILL.md", "/home/u/.config/opencode/SKILL.md"])
    assert.equal(isTrusted(path, roots), false, path)
})
