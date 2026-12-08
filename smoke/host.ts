// Run explicitly with npm run test:host on clean Node 24 (node:sqlite required).
// Registry access is needed for installation; only the fake provider is served in memory.
// All other host fetches throw before IO. Scripted responses are not real-model evidence.
import assert from "node:assert/strict"
import { spawn, type SpawnOptions } from "node:child_process"
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { supportedFloor } from "./host-matrix.ts"

const repository = fileURLToPath(new URL("../", import.meta.url))
const registry = "https://registry.npmjs.org"
// Embedded host release to prove against. Defaults to the oldest supported stable
// version; point OPENCODE_HOST_VERSION at another stable or preview release.
const hostVersion = process.env.OPENCODE_HOST_VERSION ?? supportedFloor

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ESRCH"
}

function run(command: string, args: string[], { timeout = 60_000, onSpawn, ...options }: SpawnOptions & { timeout?: number; onSpawn?: (pid: number) => void }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
    const pid = child.pid
    if (pid !== undefined) onSpawn?.(pid)
    let output = ""
    child.stdout.on("data", (data) => { output += data })
    child.stderr.on("data", (data) => { output += data })
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && pid !== undefined) process.kill(-pid, "SIGKILL")
        else child.kill("SIGKILL")
      } catch (error) { if (!isMissing(error)) reject(error) }
    }, timeout)
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("close", (code, signal) => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error(`${command} ${args.join(" ")} failed (${signal ?? code}):\n${output}`))
      else resolve(output)
    })
  })
}

test(`installed npm tarball works in the public ${hostVersion} embedded host without real credentials`, { timeout: 600_000 }, async () => {
  const base = join(tmpdir(), "opencode")
  await mkdir(base, { recursive: true })
  const root = await realpath(await mkdtemp(join(base, "dynamic-mcp-host-")))
  const consumer = join(root, "consumer")
  let workerPID: number | undefined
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
    const npm = (args: string[], cwd: string, timeout = 60_000) => run("npm", args, { cwd, env, timeout })
    const releaseTarball = process.env.OPENCODE_SMOKE_TARBALL
    let tarball: string
    if (releaseTarball) {
      // Release CI exercises the exact artifact later passed to npm publish.
      tarball = await realpath(releaseTarball)
    } else {
      const packed: { filename: string; files: { path: string }[] } = JSON.parse(await npm(["--silent", "pack", "--json", "--pack-destination", root], repository))[0]
      assert.ok(packed.files.some((file) => file.path === "dist/index.js"))
      assert.ok(packed.files.some((file) => file.path === "dist/index.d.ts"))
      assert.ok(packed.files.every((file) => !/^(?:src|test|smoke|node_modules)\//.test(file.path)))
      tarball = join(root, packed.filename)
    }
    await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "dynamic-mcp-host-consumer", private: true, type: "module" }))
    // Make the consumer's host SDK packages explicit, as npm otherwise hoists
    // whichever transitive version it visits first (including the plugin's range).
    await npm(["install", "--save-exact", "--registry", registry, "--no-audit", "--no-fund", tarball,
      `@opencode/sdk@${hostVersion}`, `@opencode/plugin@${hostVersion}`, `@opencode/schema@${hostVersion}`], consumer, 180_000)
    const installed = JSON.parse(await readFile(join(consumer, "node_modules/@mortz.prk/opencode-dynamic-mcp/package.json"), "utf8"))
    assert.deepEqual(installed.exports["."], { types: "./dist/index.d.ts", import: "./dist/index.js" })
    const sdk = JSON.parse(await readFile(join(consumer, "node_modules/@opencode/sdk/package.json"), "utf8"))
    assert.equal(sdk.version, hostVersion)
    // Host SDK packages must dedupe to the host's own copy. A nested second copy
    // breaks Tool.Error and schema class identity across the plugin boundary.
    for (const name of Object.keys(installed.dependencies)) {
      assert.ok(sdk.dependencies[name], `plugin dependency ${name} must also be a host SDK dependency`)
      assert.equal(JSON.parse(await readFile(join(consumer, "node_modules", name, "package.json"), "utf8")).version,
        sdk.dependencies[name], `${name} must resolve to the host's copy`)
      const nested = await lstat(join(consumer, "node_modules/@mortz.prk/opencode-dynamic-mcp/node_modules", name)).then(() => true, (error) => {
        if (error.code === "ENOENT") return false
        throw error
      })
      assert.equal(nested, false, `${name} must not be duplicated inside the plugin`)
    }
    await Promise.all(["installed-host.mjs", "mcp-fixture.ts", "scripted-provider.ts"].map((file) => copyFile(new URL(file, import.meta.url), join(consumer, file))))
    console.log(await run(process.execPath, ["installed-host.mjs"], {
      cwd: consumer, env: { ...env, OPENCODE_HOST_VERSION: hostVersion }, onSpawn: (pid) => { workerPID = pid },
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
        try { process.kill(-workerPID, "SIGKILL") } catch (error) { if (!isMissing(error)) throw error }
      } else if (!fixtureStopped && workerPID) {
        const stopped = await readFile(join(consumer, "fixture.stopped"), "utf8").catch(() => "")
        const pid = Number(await readFile(join(consumer, "fixture.pid"), "utf8").catch(() => ""))
        if (!stopped && Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, "SIGKILL") } catch (error) { if (!isMissing(error)) throw error }
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})
