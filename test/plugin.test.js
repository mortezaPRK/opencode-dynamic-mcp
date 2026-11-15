import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "opencode-dynamic-mcp"
import { revision, skillId } from "../src/core.ts"
import { host, mcpText, tool } from "./host.js"

const id = skillId("docs")
const proof = (body, name = "docs") => `[opencode-dynamic-mcp-revision:${skillId(name)}:${revision(body)}]`
const before = (h, sessionID, name, input = {}) => h.fire("tool", "execute.before", { sessionID, tool: name, input })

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
  await h.after("one", { id }, { content: [{ type: "text", text: proof("private guidance") }] })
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

test("startup diagnoses unsupported or unverifiable host versions instead of staying pending", async () => {
  for (const version of ["1.99.0", "2.0.0", "2.2.7", "3.0.0", "12.3.0", "2.3.0-beta.1", "dev", "v2.3.0", "2.03.0", ""]) {
    await assert.rejects(host({ version }), /requires stable OpenCode 2.x >=2.3.0/)
  }
  await assert.rejects(plugin.setup({}), /requires stable OpenCode 2.x >=2.3.0/)
  for (const version of ["2.3.0+build.1", "2.3.1", "2.10.0"]) {
    const h = await host({ version })
    await h.cleanup()
  }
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

test("only runtime-connected servers receive generated skills and native tool transforms", async () => {
  const h = await host({ servers: [
    "docs",
    { name: "off", status: { status: "disabled" }, config: { disabled: true } },
    { name: "pending", status: { status: "pending" }, config: {} },
  ], tools: [tool("docs"), tool("off"), tool("pending")] })
  assert.deepEqual((await h.ctx.skill.list()).data.map((skill) => skill.id), [id])
  assert.deepEqual((await h.ctx.tool.list()).map((tool) => tool.options.codemode), [false])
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

test("malformed markup aborts atomically, preserves critical policy, and revokes existing executors", async () => {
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
    await assert.rejects(h.fire("session", "context", event), /Malformed MCP instructions.*refusing to dispatch/)
    assert.deepEqual(event, original)
    assert.equal(event.system, system)
    assert.equal(event.messages, messages)
    assert.equal((await h.skill(id)).content, known)
    await assert.rejects(executor({}, { sessionID: "one" }), /Load skill/)
    await h.after("one", { id }, { content: known })
    await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
    await assert.rejects(h.call("one", "skill", { id }), /initializing/)
  }
})
