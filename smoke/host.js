// Run explicitly with npm run test:host on clean Node 24 (node:sqlite required).
// Registry access is needed for installation; only the fake provider is served in memory.
// All other host fetches throw before IO. Scripted responses are not real-model evidence.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { fixtureKey, guidance, scriptedProvider } from "./scripted-provider.mjs"

const repository = fileURLToPath(new URL("../", import.meta.url))
const registry = "https://registry.npmjs.org"

test("scripted provider guard rejects current catalog leaks, not unrelated namespaces or history", async () => {
  const base = join(tmpdir(), "opencode")
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, "dynamic-mcp-guard-"))
  try {
    await writeFile(join(root, "fixture.calls"), "0")
    const probe = (system, history = [], description = "Load a skill", stub = scriptedProvider(root), tools) => {
      stub.skillID = "guard-skill"
      return stub.respond(`${stub.origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${fixtureKey}` }, body: JSON.stringify({
        model: "scripted", stream: true,
        messages: [{ role: "system", content: system }, ...history],
        tools: tools ?? [{ type: "function", function: { name: "skill", description, parameters: { type: "object", properties: {} } } }],
      }) })
    }
    for (const leak of ["- docs (1 tool, none shown)", 'tools["docs"].ping({})', "tools['docs'].ping({})", "tools.docs.ping({})", "namespace docs { function ping(): void }"]) {
      await assert.rejects(probe(leak), /Code Mode catalog/)
    }
    await assert.rejects(probe("ordinary system", [], "Partial catalog:\n- docs (1 tool, none shown)"), /Code Mode catalog/)
    for (const role of ["user", "developer"]) {
      await assert.rejects(probe("ordinary system", [{ role, content: guidance.split(":")[0] }]), /MCP instructions/)
      await assert.rejects(probe("ordinary system", [{ role, content: "SMOKE_PING_SCHEMA" }]), /closed schema/)
    }
    await probe('- mail (1 tool, none shown)\ntools["mail"].ping({})\nnamespace mail {}')
    await probe("ordinary system", [
      { role: "assistant", content: '- docs (1 tool, none shown)\ntools["docs"].ping({})' },
      { role: "tool", tool_call_id: "historical", content: "tools.docs.ping({})\nnamespace docs {}" },
    ])
    const loaded = scriptedProvider(root)
    await probe("ordinary system", [], "Load a skill", loaded)
    await probe(guidance, [
      { role: "assistant", content: 'Historical routing: tools["docs"].ping({})' },
      { role: "tool", tool_call_id: "smoke-skill", content: `[opencode-dynamic-mcp-revision:guard-skill:revision] ${guidance}` },
    ], "Load a skill", loaded, [{ type: "function", function: {
      name: "docs_ping", parameters: { properties: { probe: { description: "SMOKE_PING_SCHEMA" } } },
    } }])
    assert.equal(loaded.requests, 2)
    assert.equal(loaded.failure, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function run(command, args, { timeout = 60_000, onSpawn, ...options }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
    onSpawn?.(child.pid)
    let output = ""
    child.stdout.on("data", (data) => { output += data })
    child.stderr.on("data", (data) => { output += data })
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL")
        else child.kill("SIGKILL")
      } catch (error) { if (error.code !== "ESRCH") reject(error) }
    }, timeout)
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("close", (code, signal) => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error(`${command} ${args.join(" ")} failed (${signal ?? code}):\n${output}`))
      else resolve(output)
    })
  })
}

test("installed npm tarball works in the public 2.3.0 embedded host without real credentials", { timeout: 600_000 }, async () => {
  const base = join(tmpdir(), "opencode")
  await mkdir(base, { recursive: true })
  const root = await realpath(await mkdtemp(join(base, "dynamic-mcp-host-")))
  const consumer = join(root, "consumer")
  let workerPID
  let fixtureStopped = false
  // Whitelist environment: no inherited provider keys, OpenCode variables, NODE_OPTIONS,
  // npm credentials, or user config. Set all paths before the SDK is imported in a child.
  const env = {
    PATH: `${dirname(process.execPath)}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
    HOME: join(root, "home"), USERPROFILE: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
    TMPDIR: join(root, "tmp"), TMP: join(root, "tmp"), TEMP: join(root, "tmp"),
    NPM_CONFIG_USERCONFIG: join(root, "npmrc"), NPM_CONFIG_GLOBALCONFIG: join(root, "global-npmrc"),
    NPM_CONFIG_CACHE: join(root, "npm-cache"), NPM_CONFIG_REGISTRY: registry,
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
  }
  try {
    await Promise.all([consumer, env.HOME, env.TMPDIR, join(consumer, "workspace"), join(consumer, "state"), join(consumer, "config")].map((path) => mkdir(path, { recursive: true })))
    await Promise.all([env.NPM_CONFIG_USERCONFIG, env.NPM_CONFIG_GLOBALCONFIG].map((path) => writeFile(path, "")))
    const npm = (args, cwd, timeout = 60_000) => run("npm", args, { cwd, env, timeout })
    // prepare builds ignored dist/ in the checkout; only the tarball goes here.
    const packed = JSON.parse(await npm(["--silent", "pack", "--json", "--pack-destination", root], repository))[0]
    assert.ok(packed.files.some((file) => file.path === "dist/index.js"))
    assert.ok(packed.files.some((file) => file.path === "dist/index.d.ts"))
    assert.ok(packed.files.every((file) => !/^(?:src|test|smoke|node_modules)\//.test(file.path)))
    await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "dynamic-mcp-host-consumer", private: true, type: "module" }))
    await npm(["install", "--save-exact", "--registry", registry, "--no-audit", "--no-fund", join(root, packed.filename), "@opencode/sdk@2.3.0"], consumer, 180_000)
    const installed = JSON.parse(await readFile(join(consumer, "node_modules/opencode-dynamic-mcp/package.json"), "utf8"))
    assert.deepEqual(installed.exports["."], { types: "./dist/index.d.ts", import: "./dist/index.js" })
    for (const [name, version] of Object.entries(installed.dependencies)) {
      assert.equal(JSON.parse(await readFile(join(consumer, "node_modules", name, "package.json"), "utf8")).version, version)
    }
    await Promise.all(["installed-host.mjs", "mcp-fixture.mjs", "scripted-provider.mjs"].map((file) => copyFile(new URL(file, import.meta.url), join(consumer, file))))
    console.log(await run(process.execPath, ["installed-host.mjs"], {
      cwd: consumer, env, onSpawn: (pid) => { workerPID = pid },
    }))
    const pid = Number(await readFile(join(consumer, "fixture.pid"), "utf8"))
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "host.close() must reap its fixture child")
    fixtureStopped = true
  } finally {
    // Cleanup also covers startup assertions and host.close() failures. Never touch
    // user state; the only removable tree is this test's own mkdtemp result.
    try {
      if (!fixtureStopped && workerPID && process.platform !== "win32") {
        // The detached worker owns this group, including its stdio MCP child.
        // Never signal a recorded fixture PID after observing successful shutdown.
        try { process.kill(-workerPID, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
      } else if (!fixtureStopped && workerPID) {
        const stopped = await readFile(join(consumer, "fixture.stopped"), "utf8").catch(() => "")
        const pid = Number(await readFile(join(consumer, "fixture.pid"), "utf8").catch(() => ""))
        if (!stopped && Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})
