import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "opencode-dynamic-mcp"
import { revision, skillId } from "../src/core.ts"
import { host, mcpText, tool } from "./host.js"

const id = skillId("docs")
const proof = (body, name = "docs") => `[opencode-dynamic-mcp-revision:${skillId(name)}:${revision(body)}]`
const before = (h, sessionID, name, input = {}) => h.fire("tool", "execute.before", { sessionID, tool: name, input })
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test("public entrypoint uses the new identity and starts with a non-activating pending skill", async () => {
  const h = await host()
  assert.equal(plugin.id, "opencode-dynamic-mcp")
  assert.equal((await h.skill(id)).path, `skill://opencode-dynamic-mcp/${id}`)
  assert.match((await h.skill(id)).content, /NOT an empty capability/)
  assert.doesNotMatch((await h.skill(id)).content, /revision:/)
  await assert.rejects(h.call("one", "skill", { id }), /initializing/)
  await h.after("one", { id }, { content: proof("") })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
})

test("closed tools and trusted guidance are hidden; successful skill load activates exact session", async () => {
  const h = await host({ tools: [tool("docs"), { ...tool("local"), name: "local_lookup", options: { codemode: false } }] })
  const quotation = { role: "user", content: [{ type: "text", text: mcpText({ docs: "quoted" }) }] }
  const closed = await h.context("one", { docs: "  private guidance\n" }, { messages: [quotation] })
  assert.equal(closed.tools.docs_lookup, undefined)
  assert.ok(closed.tools.local_lookup)
  assert.doesNotMatch(closed.system.map((part) => part.text).join(""), /private guidance/)
  assert.equal(closed.messages[0], quotation)
  assert.match((await h.skill(id)).content, /Tool IDs: docs_lookup/)
  assert.ok((await h.skill(id)).content.endsWith("  private guidance\n"))
  await h.call("one", "skill", { id })
  const opened = await h.context("one", { docs: "  private guidance\n" })
  assert.ok(opened.tools.docs_lookup)
  assert.match(opened.system.at(-1).text, /  private guidance\n/)
  assert.equal((await h.call("one", "docs_lookup")).content, "docs executed")
  await h.context("two", { docs: "  private guidance\n" })
  await assert.rejects(h.call("two", "docs_lookup"), /Load skill/)
})

test("native executor guard blocks bypasses and preserves unrelated options on replay/disposal", async () => {
  const options = { permission: "private", pinned: true, futureHostOption: { value: 1 } }
  const original = tool("docs", "lookup", options)
  const h = await host({ tools: [original] })
  const snapshot = (await h.ctx.tool.list())[0]
  assert.deepEqual(snapshot.options, { ...original.options, codemode: false })
  assert.equal(original.options.codemode, true)
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  await h.context()
  await h.call("one", "skill", { id })
  assert.equal((await snapshot.execute({}, { sessionID: "one" })).content, "docs executed")
  await h.ctx.tool.reload()
  assert.deepEqual((await h.ctx.tool.list())[0].options, snapshot.options)
  await h.cleanup()
  const restored = (await h.ctx.tool.list())[0]
  assert.notEqual(restored.execute, original.execute) // Promise adapter always wraps reads.
  assert.deepEqual(await restored.execute({}, { sessionID: "one" }), await original.execute({}, { sessionID: "one" }))
  assert.equal(snapshot.options.codemode, false)
  assert.equal((await h.ctx.skill.list()).data.length, 0)
})

test("only completed successful skill results with current identity and revision activate", async () => {
  const h = await host()
  await h.context()
  for (const [result, status] of [
    [{ content: proof("private guidance") }, "error"],
    [{ content: "private guidance" }, "completed"],
    [{ content: proof("old") }, "completed"],
    [{ content: proof("private guidance").replace("opencode-dynamic-mcp", "another-plugin") }, "completed"],
    [{ content: [{ type: "file", text: proof("private guidance") }] }, "completed"],
  ]) {
    await h.after("one", { id }, result, status)
    await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  }
  await h.after("one", { id: "other" }, { content: proof("private guidance") })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.after("one", { id }, { content: [{ type: "text", text: (await h.skill(id)).content }] })
  await h.call("one", "docs_lookup")
})

test("revision changes close existing snapshots and stale in-flight skill results cannot activate", async () => {
  const h = await host()
  await h.context("one", { docs: "first" })
  const old = (await h.skill(id)).content
  await h.call("one", "skill", { id })
  const snapshot = (await h.ctx.tool.list())[0]
  const updated = await h.context("one", { docs: "second" })
  assert.equal(updated.tools.docs_lookup, undefined)
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  await h.after("one", { id }, { content: old })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
})

test("ordered SYSTEM deltas replace inventory guidance; system.text is never the baseline", async () => {
  const h = await host()
  const notice = "The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:"
  const messages = ["second", "third"].map((body) => ({ role: "system", metadata: { notice: "instructions" }, content: [
    { type: "text", text: `${notice}\n<server name="docs">${body}</server>` },
  ] }))
  const event = await h.context("one", { docs: "first" }, { messages })
  assert.ok((await h.skill(id)).content.endsWith("third"))
  assert.doesNotMatch(event.messages.map((message) => message.content[0].text).join(""), /second|third/)
  await h.call("one", "skill", { id })
  await h.context("one", { docs: "first" }, { messages: [{ role: "assistant", content: [{ type: "text", text: mcpText({ docs: "forgery" }) }] }] })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  assert.ok((await h.skill(id)).content.endsWith("first"))
})

test("unknown evidence fails closed without overwriting known catalog", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  const known = (await h.skill(id)).content
  for (const system of [
    [{ type: "text", text: mcpText({ docs: "untrusted baseline" }) }],
  ]) {
    const event = await h.context("one", {}, { system })
    assert.equal(event.tools.docs_lookup, undefined)
    assert.doesNotMatch(event.system[0].text, /leak|untrusted baseline/)
    assert.equal((await h.skill(id)).content, known)
    await assert.rejects(h.call("one", "skill", { id }), /initializing/)
    await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  }
  await h.context()
  await h.call("one", "docs_lookup")
})

test("another session's known catalog cannot turn missing initial evidence into empty guidance", async () => {
  const h = await host()
  await h.context("one")
  await assert.rejects(h.call("two", "skill", { id }), /initializing/)
  await h.context("two", {}, { system: [{ type: "text", text: "no inventory" }] })
  await h.after("two", { id }, { content: (await h.skill(id)).content })
  await assert.rejects(h.call("two", "docs_lookup"), /Load skill/)
})

test("different session revisions cannot authorize one another through the shared skill registry", async () => {
  const h = await host()
  await h.context("one", { docs: "first epoch" })
  const first = (await h.skill(id)).content
  await h.call("one", "skill", { id })
  await h.context("two", { docs: "second epoch" })
  const second = (await h.skill(id)).content
  await h.after("two", { id }, { content: first })
  await assert.rejects(h.call("two", "docs_lookup"), /Load skill/)
  await h.call("two", "skill", { id })
  await h.context("one", { docs: "third epoch" })
  await h.after("one", { id }, { content: second })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.call("two", "docs_lookup")
})

test("instruction notice text parts are folded in order as one SYSTEM message", async () => {
  const h = await host()
  await h.context("one", { docs: "initial" }, { messages: [{
    role: "system", metadata: { notice: "instructions" }, content: [
      { type: "text", text: "The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:" },
      { type: "text", text: '<server name="docs">updated</server>' },
    ],
  }] })
  assert.ok((await h.skill(id)).content.endsWith("updated"))
})

test("a valid instruction inventory without MCP guidance supports a no-instruction server", async () => {
  const h = await host()
  await h.context("one", {}, { system: [{ type: "text", text: "normal", metadata: {
    experimental: { instructions: [{ key: "core/date", text: "today" }] },
  } }] })
  assert.match((await h.skill(id)).content, new RegExp(revision("")))
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
})

test("empty connected tool catalogs remain pending even with known guidance", async () => {
  const h = await host({ tools: [] })
  await h.context()
  assert.match((await h.skill(id)).content, /NOT an empty capability/)
  await h.after("one", { id }, { content: proof("") })
  await assert.rejects(h.call("one", "skill", { id }), /initializing/)
})

test("permission-filtered request omissions neither authorize hidden servers nor delete global catalogs", async () => {
  const h = await host({ servers: ["docs", "mail"], tools: [tool("docs"), tool("mail")] })
  await h.context("one", { docs: "docs body", mail: "mail body" })
  await h.call("one", "skill", { id })
  await h.context("two", {}, { tools: {} })
  assert.ok((await h.skill(id)).content.endsWith("docs body"))
  assert.ok((await h.skill(skillId("mail"))).content.endsWith("mail body"))
  await assert.rejects(h.call("two", "skill", { id }), /initializing/)
  await h.call("one", "docs_lookup")
  const restricted = await h.context("one", {}, { tools: {} })
  assert.doesNotMatch(restricted.system.map((part) => part.text).join(""), /docs body|mail body/)
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
})

test("resource helpers require exact activation and omitted scope checks every connected server", async () => {
  const h = await host({ servers: ["docs", "mail"], tools: [tool("docs"), tool("mail")] })
  await h.context("one", { docs: "docs", mail: "mail" })
  for (const name of ["opencode_list_mcp_resources", "opencode_read_mcp_resource"]) {
    await assert.rejects(before(h, "one", name, { server: "docs" }), /Load skill/)
    await assert.rejects(before(h, "one", name), /Load skill/)
  }
  await h.call("one", "skill", { id })
  await before(h, "one", "opencode_read_mcp_resource", { server: "docs", uri: "resource:test" })
  await assert.rejects(before(h, "one", "opencode_list_mcp_resources"), /Load skill/)
  await h.call("one", "skill", { id: skillId("mail") })
  await before(h, "one", "opencode_list_mcp_resources")
  await assert.rejects(before(h, "two", "opencode_list_mcp_resources"), /Load skill/)
})

test("compatible V2 releases and previews load without an override", async () => {
  for (const version of ["2.3.0+build.1", "2.3.1", "2.10.0", "2.3.0-beta.1", "0.0.0-dev-1415"]) {
    const h = await host({ version })
    assert.ok(await h.skill(id))
    await h.cleanup()
  }
})

test("unsupported versions and incomplete host contracts do not install hooks", async () => {
  for (const version of ["1.99.0", "2.2.7", "3.0.0", "12.3.0", "dev", "v2.3.0", "2.03.0", ""]) {
    const h = await host({ version })
    assert.equal(await h.skill(id), undefined)
    assert.ok((await h.snapshot()).codeMode.has("docs_lookup"))
    await h.cleanup()
  }
  const cleanup = await plugin.setup({ app: { version: "2.4.6" }, mcp: { transform: () => assert.fail("must not mutate incomplete host") } })
  await cleanup()
})

test("renderer SYSTEM updates promote guidance without relying on stored notice metadata", async () => {
  const h = await host()
  await h.context("one", { docs: "original" })
  const notice = "The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:"
  for (const metadata of [undefined, {}, { notice: "other" }]) {
    const event = await h.context("one", { docs: "original" }, { messages: [{
      role: "system", metadata,
      content: [{ type: "text", text: `${notice}\n<server name="docs">updated</server>` }],
    }] })
    assert.ok((await h.skill(id)).content.endsWith("updated"))
    assert.doesNotMatch(event.messages[0].content[0].text, /updated/)
  }
})

test("namespace and final generated skill IDs are checked for collisions", async () => {
  await assert.rejects(host({ servers: ["a.b", "a b"] }), /namespace collision/)
  await assert.rejects(host({ skills: [{ id, content: "existing skill" }] }), /Skill collision/)
})

test("only runtime-connected servers receive skills, but all configured tool producers use native routing", async () => {
  const h = await host({ servers: [
    "docs",
    { name: "off", status: { status: "disabled" }, config: { disabled: true, codemode: true } },
    { name: "pending", status: { status: "pending" }, config: {} },
  ], tools: [tool("docs"), tool("off"), tool("pending")] })
  assert.deepEqual((await h.ctx.skill.list()).data.map((skill) => skill.id), [id])
  assert.deepEqual((await h.ctx.tool.list()).filter((tool) => tool.id !== "skill").map((tool) => tool.options.codemode), [false])
  assert.deepEqual((await h.ctx.mcp.list()).data.map((server) => server.config.codemode), [false, false, false])
})

test("bare instructions for disabled and pending configured servers are suppressed without authorization", async () => {
  const h = await host({ servers: [
    "docs",
    { name: "off", status: { status: "disabled" }, config: { disabled: true } },
    { name: "pending", status: { status: "pending" }, config: {} },
  ] })
  const event = await h.context("one", { docs: "docs guidance" }, {
    system: [{ type: "text", text: 'Keep policy.\n<server name="off">disabled secret</server>', metadata: {
      experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText({ docs: "docs guidance" }) }] },
    } }],
    messages: [{ role: "system", content: [{ type: "text", text:
      '<server name="pending">pending secret</server>\n<server name="unrelated">Keep unrelated policy.</server>',
    }] }],
  })
  assert.equal(event.system[0].text, "Keep policy.\n")
  assert.equal(event.messages[0].content[0].text, '\n<server name="unrelated">Keep unrelated policy.</server>')
  assert.deepEqual((await h.ctx.skill.list()).data.map((skill) => skill.id), [id])
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
})

test("historical baseline names remain recognized after removal and across later requests", async () => {
  const h = await host()
  const event = await h.context("one", { docs: "docs guidance", retired: "old guidance" }, { messages: [
    { role: "system", metadata: { notice: "instructions" }, content: [{ type: "text", text:
      "Instructions for the following MCP servers are no longer available: retired.",
    }] },
    { role: "system", content: [{ type: "text", text:
      'Keep historical policy.\n<server name="retired">historical secret</server>',
    }] },
  ] })
  assert.equal(event.messages[1].content[0].text, "Keep historical policy.\n")
  assert.equal(await h.skill(skillId("retired")), undefined)
  await h.call("one", "skill", { id })
  const later = await h.context("one", { docs: "docs guidance" }, { messages: [{
    role: "system", content: [{ type: "text", text: '<server name="retired">later secret</server>' }],
  }] })
  assert.equal(later.messages[0].content[0].text, "")
  assert.ok(later.tools.docs_lookup)
})

test("native notice groups establish historical bare names, but unrelated bare blocks do not", async () => {
  const h = await host()
  const event = await h.context("one", { docs: "docs guidance" }, { messages: [
    { role: "system", metadata: { notice: "instructions" }, content: [{ type: "text", text:
      'New MCP server instructions are available in addition to those previously listed:\n<server name="retired">retired guidance</server>\nInstructions for the following MCP servers are no longer available: retired.\nOther source policy:\n<server name="unrelated">Keep unrelated policy.</server>',
    }] },
    { role: "system", content: [{ type: "text", text:
      '<server name="retired">historical secret</server>\n<server name="unrelated">Keep other policy.</server>',
    }] },
  ] })
  assert.doesNotMatch(event.messages[0].content[0].text, /retired guidance/)
  assert.match(event.messages[0].content[0].text, /<server name="unrelated">Keep unrelated policy/)
  assert.equal(event.messages[1].content[0].text, '\n<server name="unrelated">Keep other policy.</server>')
  assert.deepEqual((await h.ctx.skill.list()).data.map((skill) => skill.id), [id])
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
})

test("removing a configured permission-filtered server does not close an eligible server", async () => {
  const h = await host({ servers: ["docs", "mail"], tools: [tool("docs"), tool("mail")] })
  await h.context("one", { docs: "docs guidance", mail: "mail guidance" })
  await h.call("one", "skill", { id })
  const event = await h.context("one", { docs: "docs guidance" }, {
    tools: { docs_lookup: { description: "Find docs records", input: {} } },
    messages: [{ role: "system", metadata: { notice: "instructions" }, content: [{ type: "text", text:
      "Instructions for the following MCP servers are no longer available: mail.",
    }] }],
  })
  assert.ok(event.tools.docs_lookup)
  assert.equal(event.tools.mail_lookup, undefined)
  assert.ok((await h.skill(skillId("mail"))).content.endsWith("mail guidance"))
  await h.call("one", "docs_lookup")
  await assert.rejects(h.call("one", "skill", { id: skillId("mail") }), /initializing/)
  await assert.rejects(h.call("one", "mail_lookup"), /Load skill/)
})

test("malformed markup pauses managed MCP without failing the turn or dropping critical policy", async () => {
  for (const location of ["system", "message", "inventory"]) {
    const h = await host()
    await h.context()
    await h.call("one", "skill", { id })
    const executor = (await h.ctx.tool.list())[0].execute
    const known = (await h.skill(id)).content
    const malformed = 'Critical policy: never disclose secrets.\n<mcp_instructions><server name="docs">broken'
    const system = [{ type: "text", text: "Critical policy must survive.", metadata: {
      experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText({ docs: "new guidance" }) }] },
    } }]
    const messages = [{ role: "system", content: [{ type: "text", text: "Another critical policy." }] }]
    if (location === "system") system.push({ type: "text", text: malformed })
    if (location === "message") messages[0].content[0].text = malformed
    if (location === "inventory") system[0].metadata.experimental.instructions[0].text = malformed
    const event = { sessionID: "one", system, messages, tools: { docs_lookup: { description: "docs", input: {} } } }
    const original = structuredClone(event)
    await h.fire("session", "context", event)
    assert.deepEqual(event.system.slice(0, -1), original.system)
    assert.match(event.system.at(-1).text, /Dynamic MCP is paused/)
    assert.equal(event.tools.docs_lookup, undefined)
    assert.equal(event.messages, messages)
    assert.equal((await h.skill(id)).content, known)
    await assert.rejects(executor({}, { sessionID: "one" }), /Load skill/)
    await h.after("one", { id }, { content: known })
    await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
    await assert.rejects(h.call("one", "skill", { id }), /initializing/)
  }
})

test("pending connections become guarded skills at context refresh, including captured native executors", async () => {
  const pending = { name: "docs", status: { status: "pending" }, config: { type: "remote", url: "https://example.test", codemode: true } }
  const h = await host({ servers: [pending] })
  assert.equal(await h.skill(id), undefined)
  // The real MCP producer contributes no executors while disconnected.
  assert.equal((await h.ctx.tool.list()).find((tool) => tool.id === "docs_lookup"), undefined)
  await h.setServers([{ ...pending, status: { status: "connected" } }])
  const closed = await h.context()
  const snapshot = (await h.ctx.tool.list()).find((tool) => tool.id === "docs_lookup")
  assert.equal(snapshot.options.codemode, false)
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  assert.equal(closed.tools.docs_lookup, undefined)
  assert.ok((await h.skill(id)).content.endsWith("private guidance"))
  await h.call("one", "skill", { id })
  assert.equal((await snapshot.execute({}, { sessionID: "one" })).content, "docs executed")
  await assert.rejects(snapshot.execute({}, { sessionID: "two" }), /Load skill/)
})

test("newly configured connections and later tool producers are guarded before the next ordinary request", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  await h.setServers(["docs", "mail"])
  // MCP's one registered producer replays updated discovery data; it does not
  // append a routing override after the plugin's native producer policy.
  await h.setTools([tool("docs"), tool("mail")])
  const event = await h.context("one", { docs: "private guidance", mail: "mail guidance" })
  assert.ok(event.tools.docs_lookup)
  assert.equal(event.tools.mail_lookup, undefined)
  const snapshot = (await h.ctx.tool.list()).find((tool) => tool.id === "mail_lookup")
  assert.equal(snapshot.options.codemode, false)
  assert.ok((await h.skill(skillId("mail"))).content.endsWith("mail guidance"))
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  await h.call("one", "skill", { id: skillId("mail") })
  assert.equal((await snapshot.execute({}, { sessionID: "one" })).content, "mail executed")
})

test("runtime connected status overrides persisted disabled configuration without bypassing activation", async () => {
  const h = await host({ servers: [{ name: "docs", status: { status: "connected" }, config: { disabled: true } }] })
  assert.ok(await h.skill(id))
  assert.equal((await h.ctx.mcp.list()).data[0].config.disabled, true)
  assert.equal((await h.ctx.mcp.list()).data[0].config.codemode, false)
  await h.context()
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
})

test("observed disconnect and removal revoke eligibility even for captured executors and later reconnection", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  const snapshot = (await h.ctx.tool.list())[0]
  await h.setServers([{ name: "docs", status: { status: "pending" }, config: {} }])
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  await h.setServers(["docs"])
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  await h.context()
  const reconnected = (await h.ctx.tool.list()).find((tool) => tool.id === "docs_lookup")
  await reconnected.execute({}, { sessionID: "one" })
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  await h.setServers([])
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  const event = await h.context()
  assert.equal(event.tools.docs_lookup, undefined)
  assert.equal(await h.skill(id), undefined)
})

test("raw resource helper executors share scope guards and preserve original options, inputs and permissions", async () => {
  let calls = 0
  const input = { server: "docs", uri: "resource:test" }
  const context = { sessionID: "one", signal: new AbortController().signal }
  const helpers = ["list_mcp_resources", "read_mcp_resource"].map((name) => ({
    ...tool("opencode", name, { permission: "resources", pinned: true }),
    execute: async (received, invocation) => {
      calls++
      assert.equal(received, input)
      assert.equal(invocation, context)
      return { content: "host permission checked" }
    },
  }))
  const h = await host({ tools: [tool("docs"), ...helpers] })
  const snapshots = (await h.ctx.tool.list()).filter((tool) => tool.id.startsWith("opencode_"))
  for (const helper of snapshots) {
    assert.deepEqual(helper.options, helpers.find((original) => original.id === helper.id).options)
    await assert.rejects(helper.execute(input, context), /Load skill/)
    await assert.rejects(helper.execute({}, context), /Load skill/)
  }
  assert.equal(calls, 0)
  await h.context()
  await h.call("one", "skill", { id })
  for (const helper of snapshots) assert.equal((await helper.execute(input, context)).content, "host permission checked")
  assert.equal(calls, 2)
  await h.setServers(["docs", "mail"])
  for (const helper of snapshots) {
    await assert.rejects(helper.execute({}, context), /Load skill/)
    await assert.rejects(helper.execute({ server: "mail" }, context), /Load skill/)
    await helper.execute(input, context)
  }
  assert.equal(calls, 4)
  await h.setServers([{ name: "docs", status: { status: "pending" }, config: {} }])
  await assert.rejects(snapshots[0].execute(input, context), /Load skill/)
  assert.equal(calls, 4)
})

test("resource executor guards do not turn native permission failures into successful results", async () => {
  const helper = { ...tool("opencode", "read_mcp_resource"), execute: async () => { throw new Error("host permission denied") } }
  const h = await host({ tools: [tool("docs"), helper] })
  await h.context()
  await h.call("one", "skill", { id })
  const snapshot = (await h.ctx.tool.list()).find((tool) => tool.id === helper.id)
  await assert.rejects(snapshot.execute({ server: "docs" }, { sessionID: "one" }), /host permission denied/)
})

test("final tool catalog changes refresh cached skill content and descriptions without instruction changes", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  const cached = await h.skill(id)
  let reloads = 0
  const reload = h.ctx.skill.reload
  h.ctx.skill.reload = async () => { reloads++; await reload() }
  await h.ctx.tool.transform((editor) => {
    editor.update("docs_lookup", (draft) => { draft.description = "Search the final catalog" })
    editor.add(tool("docs", "write", { codemode: false }))
  })
  await h.context()
  const changed = await h.skill(id)
  assert.notEqual(changed, cached)
  assert.match(changed.content, /docs_write/)
  assert.match(changed.description, /Search the final catalog/)
  assert.ok(changed.content.endsWith("private guidance"))
  assert.equal(reloads, 1)
  // Promise API reads may return fresh executors: identity is not a catalog revision.
  await h.setTools([{ ...tool("docs"), execute: async () => ({ content: "fresh executor" }) }])
  await h.context()
  assert.equal(reloads, 1)
  await h.setTools([])
  await h.context()
  assert.equal(reloads, 2)
  assert.doesNotMatch((await h.skill(id)).content, /docs_lookup/)
})

test("another session's catalog cannot return its guidance through an in-flight native skill load", async () => {
  const entered = deferred()
  const release = deferred()
  const h = await host({ skillExecute: async (input, context, prepare) => {
    entered.resolve()
    await release.promise
    return prepare(input)
  } })
  await h.context("one", { docs: "session A guidance" })
  const pending = h.call("one", "skill", { id })
  const rejected = assert.rejects(pending, /no longer matches.*fresh authoritative context update/)
  await entered.promise
  await h.context("two", { docs: "session B secret guidance" })
  assert.ok((await h.skill(id)).content.endsWith("session B secret guidance"))
  release.resolve()
  await rejected
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await assert.rejects(h.call("two", "docs_lookup"), /Load skill/)
  await h.context("one", { docs: "session A guidance" })
  const result = await h.call("one", "skill", { id })
  assert.match(result.content, /session A guidance/)
  assert.doesNotMatch(result.content, /session B secret guidance/)
  await h.call("one", "docs_lookup")
})

test("a prepared session A result still succeeds if only the shared catalog changes to session B", async () => {
  const prepared = deferred()
  const release = deferred()
  const h = await host({ skillExecute: async (input, context, prepare) => {
    const result = await prepare(input)
    prepared.resolve()
    await release.promise
    return { ...result, content: [{ type: "text", text: result.content }] }
  } })
  await h.context("one", { docs: "session A guidance" })
  const pending = h.call("one", "skill", { id })
  await prepared.promise
  await h.context("two", { docs: "session B secret guidance" })
  release.resolve()
  const result = await pending
  assert.ok(result.content[0].text.includes(proof("session A guidance")))
  assert.doesNotMatch(result.content[0].text, /session B secret guidance/)
  await h.call("one", "docs_lookup")
  await assert.rejects(h.call("two", "docs_lookup"), /Load skill/)
})

test("an in-flight skill result is rejected if its own session revision, eligibility or readiness changes", async () => {
  for (const change of ["revision", "unknown", "permissions", "disconnect"]) {
    const prepared = deferred()
    const release = deferred()
    const h = await host({ skillExecute: async (input, context, prepare) => {
      const result = await prepare(input)
      prepared.resolve()
      await release.promise
      return result
    } })
    await h.context("one", { docs: "first revision" })
    const rejected = assert.rejects(h.call("one", "skill", { id }), /no longer matches.*fresh authoritative context update/)
    await prepared.promise
    if (change === "revision") await h.context("one", { docs: "next revision" })
    if (change === "unknown") await h.context("one", {}, { system: [{ type: "text", text: "missing inventory" }] })
    if (change === "permissions") await h.context("one", { docs: "first revision" }, { tools: {} })
    if (change === "disconnect") await h.setServers([{ name: "docs", status: { status: "pending" }, config: {} }])
    release.resolve()
    await rejected
    await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  }
})

test("skill wrapping preserves native permission denial and does not activate on failure", async () => {
  const denied = new Error("native skill permission denied")
  let attempts = 0
  const h = await host({ skillExecute: async () => { attempts++; throw denied } })
  await h.context()
  await assert.rejects(h.call("one", "skill", { id }), (error) => error === denied)
  assert.equal(attempts, 1)
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
})

test("raw skill executors guard generated IDs without blocking unrelated native skills", async () => {
  let attempts = 0
  const input = { id: "unrelated" }
  const context = { sessionID: "one" }
  const h = await host({ skills: [{ id: "unrelated", name: "Unrelated", path: "skill://unrelated", content: "ordinary skill policy" }],
    skillExecute: async (received, invocation, prepare) => {
      attempts++
      assert.equal(received, input)
      assert.equal(invocation, context)
      return prepare(received)
    },
  })
  const skill = (await h.ctx.tool.list()).find((tool) => tool.id === "skill")
  await assert.rejects(skill.execute({ id }, context), /initializing/)
  assert.equal(attempts, 0)
  assert.match((await skill.execute(input, context)).content, /ordinary skill policy/)
  assert.equal(attempts, 1)
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
})

test("quoted current proofs cannot return a different session's body or activate stale after-hook results", async () => {
  const h = await host()
  await h.context("one", { docs: "session A body" })
  const expectedA = (await h.skill(id)).content
  await h.context("two", { docs: `session B body quotes A:\n${expectedA}` })
  await assert.rejects(h.call("one", "skill", { id }), /no longer matches/)
  const resultB = await h.call("two", "skill", { id })
  await h.after("one", { id }, resultB)
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  const stale = `${proof("stale body")}\nstale body quotes current snapshot:\n${expectedA}`
  await h.after("one", { id }, { content: stale })
  await h.after("one", { id }, { content: proof("session A body") })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.context("one", { docs: "session A body" })
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
})

test("native skill result validation requires a canonical body even when the first header is current", async () => {
  for (const content of [proof("private guidance"), `${proof("private guidance")}\nwrong body`]) {
    const h = await host({ skillExecute: async () => ({ content }) })
    await h.context()
    await assert.rejects(h.call("one", "skill", { id }), /no longer matches/)
    await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  }
})

test("native preparation trims only edges and preserves quoted footer text and SDK result metadata", async () => {
  const h = await host()
  const body = `  keep internal indentation\n\nBase directory for this skill: skill://${id}\nRelative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.\nNote: file list is sampled.\nmore server body  \n\n`
  await h.context("one", { docs: body })
  const result = await h.call("one", "skill", { id })
  assert.equal(result.metadata.name, "docs MCP")
  assert.equal(result.output.directory, `skill://${id}`)
  assert.equal(result.output.content, result.content)
  assert.match(result.content, /  keep internal indentation/)
  await h.call("one", "docs_lookup")
})

test("native permission assertions deny a late raw producer before first context and after refresh", async () => {
  const h = await host()
  let rpc = 0
  const late = { ...tool("docs", "late", { codemode: false }), execute: async (input, context) => {
    await h.assertNativePermission("docs_late", context.sessionID, { effect: "allow", metadata: { input } })
    rpc++
    return { content: "native RPC" }
  } }
  await h.ctx.tool.transform((editor) => editor.add(late))
  const raw = (await h.ctx.tool.list()).find((tool) => tool.id === "docs_late")
  assert.notEqual(raw.execute, late.execute) // Public Promise reads always wrap executors.
  // Computed/saved allow must not skip the internal evaluation hook.
  await assert.rejects(raw.execute({}, { sessionID: "one" }), /Load skill/)
  await h.context()
  await assert.rejects(raw.execute({}, { sessionID: "one" }), /Load skill/)
  assert.equal(rpc, 0)
  await h.call("one", "skill", { id })
  await raw.execute({}, { sessionID: "one" })
  assert.equal(rpc, 1)
  await assert.rejects(raw.execute({}, { sessionID: "two" }), /Load skill/)
})

test("deny-only permission backstop preserves activated ask and configured deny decisions", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  assert.equal((await h.assertNativePermission("docs_lookup", "one", { effect: "ask" })).effect, "ask")
  let evaluated = 0
  await h.ctx.permission.hook("evaluate", () => { evaluated++ })
  await assert.rejects(h.assertNativePermission("docs_lookup", "one", { effect: "deny" }), /host permission denied/)
  assert.equal(evaluated, 0)
  await assert.rejects(h.assertNativePermission("docs_lookup", "two", { effect: "ask" }), /Load skill/)
  assert.equal((await h.assertNativePermission("unrelated", "two", { effect: "ask" })).effect, "ask")
})

test("late raw resource producers use exact server metadata/names and enforce pending scope", async () => {
  const h = await host({ servers: ["team", "team:docs", { name: "pending", status: { status: "pending" }, config: {} }],
    tools: [tool("team"), tool("team_docs")],
  })
  let rpc = 0
  const helper = { ...tool("opencode", "read_mcp_resource"), execute: async (input, context) => {
    await h.assertNativePermission("opencode_read_mcp_resource", context.sessionID, {
      resources: [`${input.server}:${input.uri}`], metadata: { server: input.server, uri: input.uri },
    })
    rpc++
    return { content: "resource RPC" }
  } }
  await h.ctx.tool.transform((editor) => editor.add(helper))
  const raw = (await h.ctx.tool.list()).find((tool) => tool.id === helper.id)
  await assert.rejects(raw.execute({ server: "team:docs", uri: "custom:uri" }, { sessionID: "one" }), /Load skill/)
  await h.context("one", { team: "team guidance", "team:docs": "docs guidance" })
  await h.call("one", "skill", { id: skillId("team") })
  await assert.rejects(raw.execute({ server: "team:docs", uri: "custom:uri" }, { sessionID: "one" }), /Load skill/)
  assert.equal(rpc, 0)
  await h.call("one", "skill", { id: skillId("team:docs") })
  await raw.execute({ server: "team:docs", uri: "custom:uri" }, { sessionID: "one" })
  assert.equal(rpc, 1)
  await assert.rejects(h.assertNativePermission("opencode_list_mcp_resources", "one", { resources: ["team", "pending"] }), /Load skill/)
  await h.assertNativePermission("opencode_list_mcp_resources", "one", { resources: ["team:docs"] })
})

test("ambiguous native permission actions fail closed rather than guessing an owner", async () => {
  const h = await host({ servers: ["a", "a_b"], tools: [tool("a"), tool("a_b")] })
  await h.context("one", { a: "A", a_b: "B" })
  await h.call("one", "skill", { id: skillId("a") })
  await h.call("one", "skill", { id: skillId("a_b") })
  await assert.rejects(h.assertNativePermission("a_b_late", "one"), /unique MCP server/)
})

test("persistent guard registration has no refresh-time gap or stacked guards on valid old snapshots", async () => {
  const h = await host()
  await h.context("two")
  await h.call("two", "skill", { id })
  const old = (await h.ctx.tool.list()).find((tool) => tool.id === "docs_lookup")
  const entered = deferred()
  const release = deferred()
  const transform = h.ctx.tool.transform
  let registrations = 0
  h.ctx.tool.transform = async (callback) => { registrations++; return transform(callback) }
  const context = h.ctx.session.context
  h.ctx.session.context = async (input) => {
    const records = await context(input)
    if (input.sessionID !== "one") return records
    entered.resolve()
    await release.promise
    return records
  }
  const pending = h.context("one")
  await entered.promise
  const overlap = (await h.ctx.tool.list()).find((tool) => tool.id === "docs_lookup")
  await assert.rejects(overlap.execute({}, { sessionID: "closed" }), /Load skill/)
  await old.execute({}, { sessionID: "two" })
  await overlap.execute({}, { sessionID: "two" })
  release.resolve()
  await pending
  h.ctx.session.context = context
  h.ctx.tool.transform = transform
  assert.equal(registrations, 0) // PR5 keeps one guard installed; there is no swap window.
  let reads = 0
  const list = h.ctx.mcp.list
  h.ctx.mcp.list = async () => { reads++; return list() }
  await old.execute({}, { sessionID: "two" })
  const baselineReads = reads
  for (let i = 0; i < 3; i++) await h.context("one")
  const latest = (await h.ctx.tool.list()).find((tool) => tool.id === "docs_lookup")
  reads = 0
  await latest.execute({}, { sessionID: "two" })
  assert.ok(baselineReads > 0)
  assert.equal(reads, baselineReads)
  await h.cleanup()
})

test("auxiliary hooks suppress stale guidance without changing primary authority", async () => {
  for (const kind of ["generate", "compaction", "title"]) {
    const h = await host({ servers: ["docs", "mail"], tools: [tool("docs"), tool("mail")] })
    await h.context("one", { docs: "current docs", mail: "current mail" })
    await h.call("one", "skill", { id })
    await h.call("one", "skill", { id: skillId("mail") })
    const event = { sessionID: "one", system: [{ type: "text", text: mcpText({ docs: "stale docs", mail: "stale mail" }), metadata: {
      experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText({ docs: "stale docs", mail: "stale mail" }) }] },
    } }], messages: [], ...(kind === "title" ? {} : { tools: { docs_lookup: { description: "docs", input: {} } } }) }
    await h.fire("session", kind, event)
    const dispatched = event.system.map((part) => part.text).join("\n")
    assert.doesNotMatch(dispatched, /stale docs|stale mail/)
    assert.match(dispatched, /current docs/)
    if (kind !== "title") assert.doesNotMatch(dispatched, /current mail/)
    await h.call("one", "mail_lookup")
    assert.ok((await h.skill(id)).content.endsWith("current docs"))
    const closed = { sessionID: "two", system: [{ type: "text", text: mcpText({ docs: "new guidance" }) }], messages: [], tools: { docs_lookup: {} } }
    await h.fire("session", kind, closed)
    assert.equal(closed.tools.docs_lookup, undefined)
    await assert.rejects(h.call("two", "skill", { id }), /initializing/)
  }
})

test("split system markup is suppressed per logical message without losing policies or metadata", async () => {
  const h = await host()
  const file = { type: "file", uri: "file:policy", mime: "text/plain" }
  const metadata = { policy: "keep" }
  const event = await h.context("one", { docs: "private guidance" }, {
    system: [
      { type: "text", text: 'Keep system policy.\n<mcp_instructions><server name="docs">split', metadata: {
        experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText({ docs: "private guidance" }) }] },
      } },
      { type: "text", text: 'body</server></mcp_instructions>\nKeep final system policy.' },
    ],
    messages: [{ role: "system", metadata, content: [
      { type: "text", text: 'Keep message policy.\n<mcp_instructions><server name="docs">split', metadata },
      file,
      { type: "text", text: 'body</server></mcp_instructions>\nKeep final message policy.', metadata },
    ] }],
  })
  assert.equal(event.system[0].text, "Keep system policy.\n")
  assert.equal(event.system[1].text, "\nKeep final system policy.")
  assert.equal(event.messages[0].metadata, metadata)
  assert.equal(event.messages[0].content[0].metadata, metadata)
  assert.equal(event.messages[0].content[1], file)
  assert.equal(event.messages[0].content[2].text, "\nKeep final message policy.")
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
  const system = [{ type: "text", text: "Keep critical policy." }]
  const messages = [
    { role: "system", content: [{ type: "text", text: "<mcp_instructions>" }] },
    { role: "system", content: [{ type: "text", text: "</mcp_instructions>" }] },
  ]
  const malformed = { sessionID: "one", system, messages, tools: { docs_lookup: {} } }
  await h.fire("session", "generate", malformed)
  assert.deepEqual(malformed.system.slice(0, -1), system)
  assert.equal(malformed.tools.docs_lookup, undefined)
  assert.equal(malformed.messages, messages)
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.context("one", { docs: "split\nbody" })
  await h.call("one", "docs_lookup") // Fresh primary context reestablishes the durable revision.
})
