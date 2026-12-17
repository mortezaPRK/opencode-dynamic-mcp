import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { host, mcpText, tool } from "./host.js"

// Global skills live in XDG_CONFIG_HOME/opencode/skills; a temp XDG root keeps the user's real config out.
const sandbox = await realpath(await mkdtemp(join(process.env.SKILL_TEST_TMP ?? tmpdir(), "dynamic-mcp-skills-")))
process.env.XDG_CONFIG_HOME = join(sandbox, "xdg")
process.env.TRIAGE_TOKEN = "t0ken"
const globalDir = join(sandbox, "xdg", "opencode", "skills")
const projectDir = join(sandbox, "repo", ".opencode", "skills")

let counter = 0
async function skillFile(dir, id, frontmatter) {
  const path = join(dir, `${id}-${++counter}`, "SKILL.md")
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(path, `---\nname: ${id}\ndescription: Skill ${id}.\n${frontmatter}\n---\n\n# ${id}\nBody of ${id}.\n`)
  return { id, name: id, description: `Skill ${id}.`, path, content: `# ${id}\nBody of ${id}.` }
}
const server = (name, extra = "") => `  ${name}:\n    type: local\n    command: [node, ${name}.js]\n${extra}`

// A plugin-added server only produces tools while it is connected, like the real MCP producer.
async function setup({ skills, statuses = {}, servers = [], options = {}, storage, history } = {}) {
  const h = await host({ servers, tools: [tool("triage"), tool("search"), tool("other")], skills,
    options, storage, history, dynamic: { status: (name) => statuses[name] } })
  return h
}
const load = (h, sessionID, id) => h.call(sessionID, "skill", { id })
// The host runs the prompt hook when input arrives, before it fixes that request's tool list.
const prompt = (h, sessionID) => h.fire("session", "prompt", { sessionID, messageID: "message", prompt: { text: "go" }, delivery: "queue" })
const texts = (event) => event.system.map((part) => part.text).join("\n")
const context = (h, sessionID, entries = {}) => h.context(sessionID, entries)
const visible = async (h, sessionID, entries) => Object.keys((await context(h, sessionID, entries)).tools).filter((id) => id.endsWith("_lookup"))
const until = async (check, ms = 2000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)) }
  return false
}

test("a skill's servers stay disconnected and invisible until that skill is loaded", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}${server("search")}`)
  const h = await setup({ skills: [triage] })
  assert.deepEqual(h.started, [])
  const statuses = (await h.ctx.mcp.list()).data.map((entry) => [entry.name, entry.status.status, entry.config.codemode])
  assert.deepEqual(statuses, [["triage", "disabled", false], ["search", "disabled", false]])
  assert.deepEqual(await visible(h, "one"), [])
  assert.equal((await h.ctx.skill.list()).data.some((skill) => skill.id.startsWith("mcp-triage")), false)

  const result = await load(h, "one", "triage-skill")
  assert.match(result.content, /Body of triage-skill/)
  assert.match(result.content, /MCP servers connected for this skill: triage \(1 tool\), search \(1 tool\)/)
  assert.deepEqual(h.started.sort(), ["search", "triage"])
  assert.deepEqual((await visible(h, "one")).sort(), ["search_lookup", "triage_lookup"])
  assert.equal((await h.call("one", "triage_lookup")).content, "triage executed")
  await h.cleanup()
})

test("other sessions cannot see or call a shared connection they did not load", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}`)
  const h = await setup({ skills: [triage] })
  await load(h, "one", "triage-skill")
  assert.deepEqual(await visible(h, "two"), [])
  await assert.rejects(h.call("two", "triage_lookup"), /available only after loading skill triage-skill/)
  const executor = (await h.ctx.tool.list()).find((entry) => entry.id === "triage_lookup")
  await assert.rejects(executor.execute({}, { sessionID: "two" }), /available only after loading skill triage-skill/)
  await assert.rejects(h.assertNativePermission("triage_lookup", "two"), /available only after loading skill/)
  await h.assertNativePermission("triage_lookup", "one")
  for (const helper of ["opencode_list_mcp_resources", "opencode_read_mcp_resource"]) {
    await assert.rejects(h.fire("tool", "execute.before", { sessionID: "two", tool: helper, input: { server: "triage" } }), /available only after loading/)
    await assert.rejects(h.fire("tool", "execute.before", { sessionID: "two", tool: helper, input: {} }), /available only after loading/)
    await h.fire("tool", "execute.before", { sessionID: "one", tool: helper, input: { server: "triage" } })
  }
  await h.cleanup()
})

test("server instructions reach only sessions that loaded the skill", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}`)
  const h = await setup({ skills: [triage] })
  await load(h, "one", "triage-skill")
  const opened = await context(h, "one", { triage: "Always pass region=eu." })
  assert.match(opened.system.at(-1).text, /Instructions for MCP server triage[\s\S]*Always pass region=eu\./)
  assert.equal(texts(opened).match(/region=eu/g).length, 1)
  const closed = await context(h, "two", { triage: "Always pass region=eu." })
  assert.doesNotMatch(texts(closed), /region=eu/)
  await h.cleanup()
})

test("grants survive a restart; the server reconnects on the session's next request", async () => {
  const storage = new Map()
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}`)
  const first = await setup({ skills: [triage], storage })
  await load(first, "one", "triage-skill")
  await first.cleanup()
  const second = await setup({ skills: [triage], storage })
  assert.deepEqual(second.started, [])
  assert.equal((await second.ctx.tool.list()).some((entry) => entry.id === "triage_lookup"), false)
  await prompt(second, "one")
  assert.deepEqual(await visible(second, "one"), ["triage_lookup"])
  assert.deepEqual(second.started, ["triage"])
  await second.call("one", "triage_lookup")
  assert.deepEqual(await visible(second, "two"), [])
  await second.emit({ type: "session.deleted", data: { sessionID: "one" } })
  assert.equal(storage.has("skill-grants/one"), false)
  await second.cleanup()
})

test("skills loaded in history (forks, attachments) grant their servers", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}`)
  const history = new Map([["fork", [{ type: "skill", skill: "triage-skill", text: "Body of triage-skill." }]]])
  const h = await setup({ skills: [triage], history })
  await context(h, "fork")
  assert.ok(await until(async () => (await visible(h, "fork")).includes("triage_lookup")))
  await h.cleanup()
})

test("project skills cannot start servers in v1, and the model is told why", async () => {
  const project = await skillFile(projectDir, "repo-skill", `mcp:\n${server("triage")}`)
  const h = await setup({ skills: [project] })
  assert.deepEqual((await h.ctx.mcp.list()).data, [])
  const result = await load(h, "one", "repo-skill")
  assert.match(result.content, /only global skills .* may do so/)
  assert.deepEqual(h.started, [])
  await h.cleanup()
})

test("invalid frontmatter and missing env vars connect nothing and explain the error", async () => {
  const broken = await skillFile(globalDir, "broken-skill", "mcp:\n  triage:\n    type: socket")
  const env = await skillFile(globalDir, "env-skill", `mcp:\n${server("search", "    environment:\n      KEY: '{env:NOT_SET_ANYWHERE}'\n")}`)
  const h = await setup({ skills: [broken, env] })
  assert.match((await load(h, "one", "broken-skill")).content, /mcp frontmatter is invalid.*type must be "local" or "remote"/)
  assert.match((await load(h, "one", "env-skill")).content, /needs environment variable NOT_SET_ANYWHERE/)
  assert.deepEqual(h.started, [])
  await h.cleanup()
})

test("env references are expanded into the registered config", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage", "    environment:\n      TOKEN: '{env:TRIAGE_TOKEN}'\n")}`)
  const h = await setup({ skills: [triage] })
  const registered = (await h.ctx.mcp.list()).data.find((entry) => entry.name === "triage")
  assert.deepEqual(registered.config.environment, { TOKEN: "t0ken" })
  await h.cleanup()
})

test("two skills may share one server; conflicting definitions block both", async () => {
  const a = await skillFile(globalDir, "a-skill", `mcp:\n${server("search")}`)
  const b = await skillFile(globalDir, "b-skill", `mcp:\n${server("search")}`)
  const c = await skillFile(globalDir, "c-skill", "mcp:\n  other:\n    type: local\n    command: [node, one.js]")
  const d = await skillFile(globalDir, "d-skill", "mcp:\n  other:\n    type: local\n    command: [node, two.js]")
  const h = await setup({ skills: [a, b, c, d] })
  await load(h, "one", "a-skill")
  await load(h, "two", "b-skill")
  assert.deepEqual(h.started, ["search"])
  assert.deepEqual(await visible(h, "two"), ["search_lookup"])
  assert.match((await load(h, "one", "c-skill")).content, /"other" is declared differently by skills c-skill, d-skill/)
  assert.equal((await h.ctx.mcp.list()).data.some((entry) => entry.name === "other"), false)
  await h.cleanup()
})

test("a skill server cannot replace or shadow a server from opencode.json", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}`)
  const h = await setup({ skills: [triage], servers: ["triage"] })
  assert.match((await load(h, "one", "triage-skill")).content, /conflicts with the configured MCP server "triage"/)
  const configured = (await h.ctx.mcp.list()).data.find((entry) => entry.name === "triage")
  assert.equal(configured.config.type, "remote")
  await h.cleanup()
})

test("failures and authorization prompts are reported, not hidden", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}${server("search")}`)
  const h = await setup({ skills: [triage], statuses: {
    triage: { status: "failed", error: "spawn node ENOENT" },
    search: { status: "needs_auth", error: "Sign in required" },
  } })
  const result = await load(h, "one", "triage-skill")
  assert.match(result.content, /triage failed to connect: spawn node ENOENT/)
  assert.match(result.content, /search needs authorization: Sign in required/)
  assert.deepEqual(await visible(h, "one"), [])
  await h.cleanup()
})

test("a failed server isn't retried on every request, only when the skill is loaded again", async () => {
  const statuses = { triage: { status: "failed", error: "boom" } }
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}`)
  const h = await setup({ skills: [triage], statuses })
  await load(h, "one", "triage-skill")
  let reloads = 0
  const reload = h.ctx.mcp.reload
  h.ctx.mcp.reload = async () => { reloads++; return reload() }
  for (let i = 0; i < 3; i++) await context(h, "one")
  assert.equal(reloads, 0)
  delete statuses.triage
  assert.match((await load(h, "one", "triage-skill")).content, /connected for this skill: triage/)
  h.ctx.mcp.reload = reload
  await h.cleanup()
})

test("idle servers disconnect and reconnect on the next request", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}`)
  const h = await setup({ skills: [triage], options: { idleMinutes: 0.0005 } })
  await load(h, "one", "triage-skill")
  const status = async () => (await h.ctx.mcp.list()).data.find((entry) => entry.name === "triage").status.status
  assert.equal(await status(), "connected")
  assert.ok(await until(async () => await status() === "disabled"), "idle server must disconnect")
  assert.equal((await h.ctx.tool.list()).some((entry) => entry.id === "triage_lookup"), false)
  await prompt(h, "one")
  assert.deepEqual(await visible(h, "one"), ["triage_lookup"])
  assert.deepEqual(h.started, ["triage", "triage"])
  await h.cleanup()
})

test("editing skills rescans: a new mcp block is picked up without restarting", async () => {
  const h = await setup({ skills: [] })
  assert.deepEqual((await h.ctx.mcp.list()).data, [])
  h.skills.push(await skillFile(globalDir, "late-skill", `mcp:\n${server("triage")}`))
  await h.ctx.skill.reload()
  await h.emit({ type: "skill.updated", data: {} })
  assert.equal((await h.ctx.mcp.list()).data.find((entry) => entry.name === "triage")?.status.status, "disabled")
  await load(h, "one", "late-skill")
  assert.deepEqual(await visible(h, "one"), ["triage_lookup"])
  await h.cleanup()
})

test("existing per-server gating still works next to skill-declared servers", async () => {
  const triage = await skillFile(globalDir, "triage-skill", `mcp:\n${server("triage")}`)
  const h = await setup({ skills: [triage], servers: ["other"] })
  await context(h, "one", { other: "Other guidance." })
  await assert.rejects(h.call("one", "other_lookup"), /Load skill mcp-other-/)
  await load(h, "one", "triage-skill")
  await assert.rejects(h.call("one", "other_lookup"), /Load skill mcp-other-/)
  await h.call("one", "triage_lookup")
  await h.cleanup()
})
