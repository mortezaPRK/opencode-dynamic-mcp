// Copied into the clean consumer: all bare imports must resolve from its install.
import assert from "node:assert/strict"
import { lstat, readFile } from "node:fs/promises"
import { userInfo } from "node:os"
import { join } from "node:path"

const root = process.cwd()
const location = { directory: join(root, "workspace") }
// Installed exports must be compiled JS: Node 24 cannot strip TS in node_modules.
const { Host } = await import("@opencode/plugin/host")
const entrypoint = Host.resolve({ directory: join(root, "node_modules/opencode-dynamic-mcp") }).server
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
assert.equal(sdk.version, "2.3.0")
let requests = 0
const denyFetch = async (input) => {
  requests++
  throw new Error(`Unexpected outbound host request: ${String(input)}`)
}
// Set before importing the SDK as an additional tripwire; the in-memory client
// transport does not use global fetch. npm installation has already finished.
globalThis.fetch = denyFetch
const { OpenCode } = await import("@opencode/sdk")
const host = await OpenCode.create({
  // The SDK defaults ctx.app.version to "unknown", not its package version.
  app: { name: "opencode", version: sdk.version, channel: "stable" },
  log: { level: "warn", emit: (entry) => console.error(entry) },
  models: { fetch: false },
  database: { path: join(root, "state", "host.sqlite") },
  config: {
    directory: join(root, "config"), project: false, claude: false,
    content: JSON.stringify({
      plugins: [join(root, "node_modules", "opencode-dynamic-mcp")],
      mcp: { servers: { docs: {
        type: "local",
        command: [process.execPath, join(root, "mcp-fixture.mjs"), join(root, "fixture.pid"), join(root, "fixture.stopped")],
        timeout: { startup: 5000, catalog: 5000, execution: 5000 },
      } } },
      snapshots: false,
      policies: [{ action: "provider.use", resource: "*", effect: "deny" }],
    }),
  },
  // Optional watcher/search features are outside this bootstrap smoke's scope.
  fs: { filewatcher: false, fff: false },
  fetch: denyFetch,
})
try {
  const servers = await host.mcp.list({ location })
  assert.equal(servers.data.find((server) => server.name === "docs")?.status.status, "connected", JSON.stringify(servers))
  const skills = await host.skill.list({ location })
  const generated = skills.data.find((skill) => skill.path.startsWith("skill://opencode-dynamic-mcp/"))
  assert.ok(generated, "installed package must register a native skill in the real host")
  assert.match(generated.content, /NOT an empty capability/)
  const session = await host.sessions.create({ location })
  // This route loads native skill content but deliberately does not resume a model.
  await host.experimental.session.skill({ sessionID: session.id, id: generated.id, resume: false })
  const messages = await host.message.list({ sessionID: session.id, type: "skill" })
  assert.ok(messages.data.some((message) => message.type === "skill" && message.skill === generated.id && message.text === generated.content), "native load route must persist the exact skill content")
  assert.equal(requests, 0, "host must not need any outbound HTTP requests")
  console.log("Embedded host: installed plugin, connected local MCP, registered and loaded native skill (no generation)")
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
