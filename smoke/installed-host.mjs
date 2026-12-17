// Copied into the clean consumer: all bare imports must resolve from its install.
import assert from "node:assert/strict"
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises"
import { userInfo } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fixtureKey, frontmatterSkill, scriptedProvider } from "./scripted-provider.ts"

const root = process.cwd()
const location = { directory: join(root, "workspace") }
// Installed exports must be compiled JS: Node 24 cannot strip TS in node_modules.
const { Host } = await import("@opencode/plugin/host")
const entrypoint = Host.resolve({ directory: join(root, "node_modules/@mortz.prk/opencode-dynamic-mcp") }).server
assert.ok(entrypoint, "installed package must expose a server plugin entrypoint")
assert.equal((await Host.load(entrypoint)).default.id, "opencode-dynamic-mcp")
console.log("Installed tarball loads through the public native plugin host loader")
// The public SDK cannot disable managed system config discovery. Refuse a
// managed machine before the host can read any such config or connect its MCPs.
const managed = process.platform === "darwin" ? [
  "/Library/Application Support/opencode",
  `/Library/Managed Preferences/${userInfo().username}/ai.opencode.managed.plist`,
  "/Library/Managed Preferences/ai.opencode.managed.plist",
] : [process.platform === "win32" ? join(process.env.ProgramData || "C:\\ProgramData", "opencode") : "/etc/opencode"]
for (const path of managed) {
  const exists = await lstat(path).then(() => true, (error) => {
    if (error.code === "ENOENT") return false
    throw error
  })
  assert.equal(exists, false, `Smoke requires a clean machine: managed config exists at ${path} (not read)`)
}
const sdk = JSON.parse(await readFile(join(root, "node_modules/@opencode/sdk/package.json"), "utf8"))
assert.equal(sdk.version, process.env.OPENCODE_HOST_VERSION)
const stub = scriptedProvider(root)
// A global skill (XDG_CONFIG_HOME is isolated by smoke/host.ts) that declares its own MCP server.
const skillDirectory = join(process.env.XDG_CONFIG_HOME, "opencode", "skills", frontmatterSkill)
await mkdir(skillDirectory, { recursive: true })
await writeFile(join(skillDirectory, "SKILL.md"), [
  "---", `name: ${frontmatterSkill}`, "description: Triage the fixture workspace with its own MCP server.",
  "mcp:", "  triage:", "    type: local",
  `    command: ${JSON.stringify([process.execPath, join(root, "mcp-fixture.ts"), join(root, "triage.pid"), join(root, "triage.stopped"), "triage"])}`,
  "    timeout:", "      startup: 5000", "      catalog: 5000", "      execution: 5000",
  "---", "", "# Triage", "Use the triage server's ping tool.", "",
].join("\n"))
const blockedFetches = { ollamaMetadata: 0, lmstudioMetadata: 0, vllmMetadata: 0, generation: 0, unexpected: 0 }
const denyFetch = async (input, init) => {
  let url
  let method
  try {
    url = new URL(input instanceof Request ? input.url : input)
    method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
  } catch { /* Invalid targets fall through to the hard block. */ }
  if (url?.origin === stub.origin && url.pathname === "/v1/chat/completions" && method === "POST"
    && !url.username && !url.password && !url.search && !url.hash) return stub.respond(input, init)
  let category = "unexpected"
  try {
    // Exact default discovery targets from public core 2.3.0 provider plugins.
    // Never classify arbitrary /models URLs, query strings, or POSTs as harmless.
    if (/\/(?:chat\/completions|responses|messages|completions|embeddings|images|audio|api\/(?:chat|generate))(?:\/|$)/.test(url.pathname)) category = "generation"
    else if (method === "GET" && !url.username && !url.password && !url.search && !url.hash) {
      if (url.origin === "http://127.0.0.1:11434" && url.pathname === "/api/tags") category = "ollamaMetadata"
      if (url.origin === "http://127.0.0.1:1234" && url.pathname === "/api/v1/models") category = "lmstudioMetadata"
      if (url.origin === "http://127.0.0.1:8000" && ["/health", "/v1/models"].includes(url.pathname)) category = "vllmMetadata"
    }
  } catch { /* Malformed targets remain unexpected; never print them. */ }
  blockedFetches[category]++
  // No delegation to a real transport, even for metadata or loopback requests.
  throw new Error(`Blocked host fetch (${category})`)
}
const assertOffline = () => {
  assert.equal(blockedFetches.generation, 0, "host must not attempt any real-provider generation")
  assert.equal(blockedFetches.unexpected, 0, "host must not attempt unrecognized network requests")
}
// Set before importing the SDK as an additional tripwire; the in-memory client
// transport does not use global fetch. npm installation has already finished.
globalThis.fetch = denyFetch
const { OpenCode } = await import("@opencode/sdk")
const startupLogs = { warnings: 0, errors: 0, normalizationDiagnostics: 0, pluginLoadFailures: 0, records: [] }
const host = await OpenCode.create({
  // The SDK defaults ctx.app.version to "unknown", not its package version.
  app: { name: "opencode", version: sdk.version, channel: "stable" },
  // Count diagnostics without printing config values, commands, credentials or causes.
  log: { level: "warn", emit: (entry) => {
    if (entry.level === "warn") startupLogs.warnings++
    if (entry.level === "error" || entry.level === "fatal") startupLogs.errors++
    if (entry.message === "configuration normalization diagnostic") startupLogs.normalizationDiagnostics++
    if (entry.message === "failed to load plugin") startupLogs.pluginLoadFailures++
    if (startupLogs.records.length < 8) startupLogs.records.push(safeError({
      message: entry.message, cause: entry.cause ?? entry.attributes?.cause ?? entry.attributes?.error ?? entry.attributes,
    }))
  } },
  models: { fetch: false },
  database: { path: join(root, "state", "host.sqlite") },
  config: {
    directory: join(root, "config"), project: false, claude: false,
    content: JSON.stringify({
      plugins: [
        // Documented selectors disable automatic local-provider discovery.
        "-opencode.provider.ollama", "-opencode.provider.lmstudio", "-opencode.provider.vllm",
        join(root, "node_modules", "@mortz.prk", "opencode-dynamic-mcp"),
      ],
      // The SDK's config directory is not the CLI's ~/.config/opencode, so name the global skill folder explicitly.
      skills: [join(process.env.XDG_CONFIG_HOME, "opencode", "skills")],
      mcp: { servers: { docs: {
        type: "local",
        command: [process.execPath, join(root, "mcp-fixture.ts"), join(root, "fixture.pid"), join(root, "fixture.stopped")],
        timeout: { startup: 5000, catalog: 5000, execution: 5000 },
      }, archive: {
        type: "local",
        command: [process.execPath, join(root, "mcp-fixture.ts"), join(root, "archive.pid"), join(root, "archive.stopped"), "archive"],
        timeout: { startup: 5000, catalog: 5000, execution: 5000 },
      } } },
      snapshots: false,
      compaction: { auto: false },
      warming: false,
      model: "smoke/scripted",
      providers: { smoke: {
        package: "@opencode/ai/providers/openai-compatible",
        // Core 2.3's settings bridge requires a string, unlike the lower AI API.
        settings: { baseURL: `${stub.origin}/v1`, apiKey: fixtureKey, encoding: "none", transport: "http", timeout: 10_000 },
        models: { scripted: {
          capabilities: { tools: true, input: ["text"], output: ["text"], reasoning: { supported: false } },
          limit: { context: 100_000, output: 1024 },
        } },
      } },
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "smoke", effect: "allow" },
      ],
    }),
  },
  // Optional watcher/search features are outside this bootstrap smoke's scope.
  fs: { filewatcher: false, fff: false },
  fetch: denyFetch,
})
let phase = "config"
let configSummary
let servers
let plugins
let turn
let turnState
let transcript
let scriptedModelAvailable
try {
  const entries = await host.config.get({ location }, { signal: AbortSignal.timeout(5000) })
  const documents = entries.filter((entry) => entry.type === "document")
  configSummary = {
    documents: documents.length,
    fixtureConfigured: documents.some((entry) => entry.info.mcp?.servers?.docs?.type === "local"),
    pluginConfigured: documents.some((entry) => entry.info.plugins?.some((plugin) =>
      (typeof plugin === "string" ? plugin : plugin.package) === join(root, "node_modules", "@mortz.prk", "opencode-dynamic-mcp"))),
  }
  assert.ok(configSummary.fixtureConfigured, "SDK must load the isolated fixture configuration")
  assert.ok(configSummary.pluginConfigured, "SDK must load the installed plugin configuration")
  phase = "startup"
  // In the public host these list routes return snapshots, not activation barriers.
  // Wait for real connected/active/registered states, never infer readiness from time.
  const deadline = performance.now() + 15_000
  const options = { signal: AbortSignal.timeout(15_000) }
  do {
    servers = await host.mcp.list({ location }, options)
    plugins = await host.plugin.list({ location }, options)
    const installed = plugins.data.find((plugin) => plugin.id === "opencode-dynamic-mcp")
    assert.notEqual(installed?.state.status, "failed", "installed plugin setup failed")
    if (servers.data.find((server) => server.name === "docs")?.status.status === "connected"
      && installed?.state.status === "active"
      && servers.data.some((server) => server.name === "archive" && server.status.status === "connected")) break
    await delay(50)
  } while (performance.now() < deadline)
  assert.equal(servers.data.find((server) => server.name === "docs")?.status.status, "connected", "fixture MCP must connect within 15 seconds")
  assert.equal(plugins.data.find((plugin) => plugin.id === "opencode-dynamic-mcp")?.state.status, "active", "installed plugin must finish setup within 15 seconds")
  phase = "skill-gate"
  const turnOptions = { signal: AbortSignal.timeout(30_000) }
  turn = await host.sessions.create({ location, title: "MCP skill gate regression",
    model: { providerID: "smoke", id: "scripted" }, permissions: [{ action: "*", resource: "*", effect: "allow" }] })
  await host.sessions.prompt({ sessionID: turn.id, text: "Find the docs fixture status in the Europe workspace." }, turnOptions)
  const turnDeadline = performance.now() + 20_000
  let completed = false
  do {
    if (stub.failure) throw stub.failure
    turnState = await host.sessions.get({ sessionID: turn.id }, turnOptions)
    assert.ok(turnState.outcome !== "failed" && turnState.outcome !== "interrupted", "Code Mode turn must remain responsive")
    transcript = (await host.message.list({ sessionID: turn.id }, turnOptions)).data
    completed = transcript.some((message) => message.type === "assistant" && message.finish === "stop"
      && message.content.some((part) => part.type === "text" && part.text === "OK WITH GATE"))
    if (completed) break
    await delay(50)
  } while (performance.now() < turnDeadline)
  assert.ok(completed, "skill gate turn must deliver a reply")
  assert.equal(stub.requests, 3)
  assert.equal(await readFile(join(root, "fixture.calls"), "utf8"), "1")
  assert.equal(await readFile(join(root, "archive.calls"), "utf8"), "0")
  console.log("Skill gate: closed tools stay hidden → skill load → docs_ping, one fixture RPC with the guidance-only argument")
  assertOffline()
  phase = "skill-frontmatter"
  const triageServer = (await host.mcp.list({ location }, turnOptions)).data.find((server) => server.name === "triage")
  assert.equal(triageServer?.status.status, "disabled", "a skill-declared server must stay offline until its skill loads")
  assert.equal(await lstat(join(root, "triage.pid")).then(() => true, () => false), false, "its process must not start before the skill loads")
  stub.mode = "frontmatter"
  const second = await host.sessions.create({ location, title: "MCP skill frontmatter",
    model: { providerID: "smoke", id: "scripted" }, permissions: [{ action: "*", resource: "*", effect: "allow" }] })
  turn = second
  await host.sessions.prompt({ sessionID: second.id, text: "Check the triage fixture." }, turnOptions)
  const secondDeadline = performance.now() + 20_000
  let secondDone = false
  do {
    if (stub.failure) throw stub.failure
    turnState = await host.sessions.get({ sessionID: second.id }, turnOptions)
    assert.ok(turnState.outcome !== "failed" && turnState.outcome !== "interrupted", "skill frontmatter turn must remain responsive")
    transcript = (await host.message.list({ sessionID: second.id }, turnOptions)).data
    secondDone = transcript.some((message) => message.type === "assistant" && message.finish === "stop"
      && message.content.some((part) => part.type === "text" && part.text === "OK WITH SKILL MCP"))
    if (secondDone) break
    await delay(50)
  } while (performance.now() < secondDeadline)
  assert.ok(secondDone, "skill frontmatter turn must deliver a reply")
  assert.equal(stub.frontmatterRequests, 3)
  assert.equal(await readFile(join(root, "triage.calls"), "utf8"), "1")
  console.log("Skill frontmatter: server offline → skill load connects it → triage_ping, one fixture RPC")
  assertOffline()
} catch (error) {
  const turnEvents = []
  let eventReadError
  if (turn) {
    try {
      // Public durable replay avoids losing an early failure to subscription timing.
      for await (const event of host.experimental.session.log({ sessionID: turn.id, follow: false }, { signal: AbortSignal.timeout(2000) })) {
        if (["session.execution.started", "session.execution.failed", "session.execution.succeeded", "session.execution.interrupted", "session.step.failed", "session.tool.failed"].includes(event.type)) {
          turnEvents.push({ type: event.type, error: event.data?.error && safeError(event.data.error) })
          if (turnEvents.length === 12) break
        }
      }
    } catch (failure) { eventReadError = safeError(failure) }
  }
  console.error("Embedded startup diagnostics:", JSON.stringify({
    phase, sdk: sdk.version, config: configSummary, blockedFetches, scriptedRequests: stub.requests, scriptedModelAvailable,
    fixtureProcessStarted: await lstat(join(root, "fixture.pid")).then(() => true, () => false),
    fixtureStatus: servers?.data.find((server) => server.name === "docs")?.status.status ?? "not-listed",
    pluginState: plugins?.data.find((plugin) => plugin.id === "opencode-dynamic-mcp")?.state.status ?? "not-listed",
    turn: turnState && { outcome: turnState.outcome, busy: !!turnState.time.busy, idle: !!turnState.time.idle,
      expectedModel: turnState.model?.providerID === "smoke" && turnState.model?.id === "scripted" },
    messageTypes: transcript?.map((message) => message.type),
    messageErrors: transcript?.filter((message) => message.error).map((message) => ({ type: message.type, error: safeError(message.error) })),
    turnEvents, eventReadError,
    logs: startupLogs,
  }))
  throw error
} finally {
  await Promise.race([
    host.close(),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Embedded host close exceeded 10 seconds")), 10_000).unref()
    }),
  ])
}
// The parent independently checks process liveness and force-cleans on failure.
assert.equal(await readFile(join(root, "fixture.stopped"), "utf8"), "stopped")
// Recheck after teardown: SDK background failures must not hide a forbidden call.
assertOffline()
assert.equal(await readFile(join(root, "archive.stopped"), "utf8"), "stopped")
assert.equal(await readFile(join(root, "triage.stopped"), "utf8"), "stopped")
console.log("Embedded host: MCP skill gate passed; no real-provider traffic:", JSON.stringify(blockedFetches))

// Never print arbitrary messages, stacks, response bodies, headers or configuration.
// Preserve error names/codes and only recognized static message categories.
function safeError(value, depth = 0) {
  if (!value || depth > 4) return undefined
  if (Array.isArray(value)) return value.slice(0, 3).map((item) => safeError(item, depth + 1))
  const label = (item) => typeof item === "string" && /^[A-Za-z][A-Za-z0-9._-]{0,79}$/.test(item) ? item : undefined
  const schemaIssues = value.issue && schemaIssuePaths(value.issue)
  // SchemaError.message renders the whole expected schema; words such as apiKey
  // there do not establish an authentication failure. Do not render it at all.
  const message = schemaIssues ? "" : typeof value === "string" ? value : String(value.message ?? "")
  const staticMessages = ["Failed to drain Session", "Failed to publish Session execution lifecycle", "failed to reload plugins", "failed to load plugin", "disabled plugin after transform failure"]
  const category = (schemaIssues ? "schema validation failed" : undefined) ?? staticMessages.find((text) => message === text)
    ?? (/Cannot read properties of (?:undefined|null)/.test(message) ? "Cannot read properties of <nullish>" : undefined)
    ?? (/is not a function/.test(message) ? "<binding> is not a function" : undefined)
    ?? (/before initialization/.test(message) ? "Cannot access <binding> before initialization" : undefined)
    ?? (/No model.*(?:available|selected)|Model (?:unavailable|not found)|Cannot initialize/i.test(message) ? "model configuration or selection failed" : undefined)
    ?? (/credential|api.?key|authentication/i.test(message) ? "credential resolution failed" : undefined)
    ?? (/schema|decode|parse|Expected |Invalid input/i.test(message) ? "schema or input validation failed" : undefined)
    ?? (/Load skill .* before using|still initializing|instruction.*(?:evidence|markup)/i.test(message) ? "MCP activation or instruction evidence rejected" : undefined)
    ?? (/sqlite|database|SQLITE_|SqlError/.test(message) ? "database operation failed" : undefined)
    ?? "<unclassified message redacted>"
  return {
    type: label(value.type ?? value._tag ?? value.name), code: typeof value.code === "number" ? value.code : label(value.code),
    status: typeof value.status === "number" ? value.status : undefined, message: category,
    schemaIssues,
    cause: safeError(value.cause ?? value.error ?? value.defect ?? value.reason ?? value.reasons, depth + 1),
  }
}

function schemaIssuePaths(issue) {
  const paths = []
  // Only schema field names used by this fixture are printable; dynamic record
  // keys (including arbitrary headers/model names) are not diagnostic values.
  const fields = new Set("providers smoke scripted models settings apiKey auth type key value methodID baseURL model providerID modelID capabilities reasoning supported tools limit context output input encoding transport timeout headerTimeout chunkTimeout package credentials headers body name activation variants time released cost cache read write status enabled id canonical family compatibility".split(" "))
  const leaves = new Set(["InvalidType", "InvalidValue", "MissingKey", "UnexpectedKey", "Forbidden", "OneOf"])
  const visit = (node, path = [], depth = 0) => {
    if (!node || depth > 16 || paths.length === 8) return
    if (node._tag === "Pointer") {
      visit(node.issue, [...path, ...node.path.map((part) => typeof part === "number" ? part : fields.has(part) ? part : "<field>")], depth + 1)
    } else if (node.issue) visit(node.issue, path, depth + 1)
    else if (node.issues) for (const child of node.issues) visit(child, path, depth + 1)
    else if (leaves.has(node._tag)) paths.push({ path, code: node._tag })
  }
  visit(issue)
  return paths
}
