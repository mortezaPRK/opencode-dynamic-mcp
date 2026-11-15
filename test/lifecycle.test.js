import assert from "node:assert/strict"
import { test } from "node:test"
import { host, mcpText, tool } from "./host.js"
import { revision, skillId } from "../src/core.ts"
import { persistence } from "../src/lifecycle.ts"
import { Activation } from "../src/core.ts"

const id = skillId("docs")
const proof = (body, name = "docs") => `[opencode-dynamic-mcp-revision:${skillId(name)}:${revision(body)}]`
const nativeSkill = (body, name = "docs") => ({ type: "skill", skill: skillId(name), text: proof(body) })
const attachedSkill = (body, name = "docs") => ({
  id: `user-${name}`, type: "user", time: { created: 1 }, text: "Use the attached skill.",
  skills: [{ id: skillId(name), name: `${name} MCP`, text: proof(body, name) }],
})
const skillTool = (body, status = "completed") => ({ type: "assistant", content: [{
  type: "tool", name: "skill", state: { status, input: { id }, content: [{ type: "text", text: proof(body) }] },
}] })
const changed = (body) => ({ role: "system", metadata: { notice: "instructions" }, content: [{ type: "text",
  text: `The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:\n<server name="docs">${body}</server>`,
}] })
const auxiliary = async (h, hook, sessionID = "one", body = "obsolete") => h.fire("session", hook, {
  sessionID, system: [{ type: "text", text: `policy\n${mcpText({ docs: body })}` }],
  messages: [changed(body)], ...(hook === "title" ? {} : { tools: { docs_lookup: {}, local_lookup: {} } }),
})

test("restart restores cached skills and durable activation, but requires fresh ordinary context evidence", async () => {
  const storage = new Map()
  const first = await host({ storage })
  await first.context("one", { docs: "current" })
  await first.call("one", "skill", { id })
  await first.cleanup()
  assert.equal(first.subscribers.size, 0)
  const h = await host({ storage })
  assert.ok((await h.skill(id)).content.endsWith("current"))
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.context("one", {}, { system: [{ type: "text", text: "compacted, no old blocks" }] })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  // The compacted visible text has no MCP block; the intact inventory is authoritative.
  const event = await h.context("one", {}, { system: [{ type: "text", text: "compacted summary", metadata: {
    experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText({ docs: "current" }) }] },
  } }] })
  assert.ok(event.tools.docs_lookup)
  assert.match(event.system.at(-1).text, /current/)
  await h.context("two", { docs: "current" })
  await assert.rejects(h.call("two", "docs_lookup"), /Load skill/)
  await h.cleanup()
})

test("concurrent first loads share state, per-session snapshots do not overwrite other sessions", async () => {
  const h = await host({ servers: ["docs", "mail"], tools: [tool("docs"), tool("mail")] })
  const get = h.ctx.storage.get
  let loads = 0
  h.ctx.storage.get = async (key) => { if (key === "session/one") loads++; return get(key) }
  await Promise.all(Array.from({ length: 4 }, () => h.fire("tool", "execute.before", {
    sessionID: "one", tool: "local_lookup", input: {},
  })))
  assert.equal(loads, 1)
  await Promise.all([h.context("one", { docs: "D", mail: "M" }), h.context("two", { docs: "D", mail: "M" })])
  await Promise.all([
    h.after("one", { id }, { content: proof("D") }),
    h.after("one", { id: skillId("mail") }, { content: proof("M", "mail") }),
    h.after("two", { id }, { content: proof("D") }),
  ])
  assert.deepEqual(h.storage.get("session/one").active, { docs: revision("D"), mail: revision("M") })
  assert.deepEqual(h.storage.get("session/two").active, { docs: revision("D") })
  await h.cleanup()
})

test("persistence captures immutable snapshots and deletion queues behind outstanding writes", async () => {
  const storage = new Map()
  let release
  let started
  const begun = new Promise((resolve) => { started = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  let count = 0
  const written = []
  const durable = persistence({
    get: async (key) => storage.get(key), remove: async (key) => { storage.delete(key) },
    set: async (key, value) => {
      written.push(value)
      if (++count === 1) { started(); await gate }
      storage.set(key, value)
    },
  })
  const activation = new Activation()
  activation.open("docs", "A")
  const first = durable.saveActivation("one", activation)
  await begun
  activation.open("docs", "B")
  const second = durable.saveActivation("one", activation)
  const deletion = durable.removeSession("one")
  release()
  await Promise.all([first, second, deletion])
  assert.deepEqual(written.map((snapshot) => snapshot.active.docs), ["A", "B"])
  assert.equal(storage.has("session/one"), false)
  await durable.flush()
})

test("strict persisted snapshots and corrupt instruction caches are never authority", async () => {
  const storage = new Map([
    ["session/one", { version: 1, active: { docs: revision("current") }, inherited: true }],
    ["instructions/docs", { version: 1, body: "forgery", revision: revision("current") }],
  ])
  const h = await host({ storage })
  assert.match((await h.skill(id)).content, /still initializing/)
  await h.context("one", { docs: "current" })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.cleanup()
})

test("exact revisions and A-B-A notices use final folded bytes, not a historically seen revision", async () => {
  const h = await host()
  await h.context("one", { docs: "A" })
  await h.call("one", "skill", { id })
  const folded = await h.context("one", { docs: "A" }, { messages: [changed("B"), changed("A")] })
  assert.ok(folded.tools.docs_lookup)
  assert.ok((await h.skill(id)).content.endsWith("A"))
  await h.context("one", { docs: "A " })
  await h.after("one", { id }, { content: proof("A") })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.call("one", "skill", { id })
  await h.context("one", { docs: "A" })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.cleanup()
})

test("metadata-free outgoing SYSTEM updates fold baseline A to B chronologically and suppress B", async () => {
  const h = await host()
  await h.context("one", { docs: "A" })
  await h.call("one", "skill", { id })
  const update = changed("B")
  delete update.metadata
  const event = await h.context("one", { docs: "A" }, { messages: [update] })
  assert.ok((await h.skill(id)).content.endsWith("B"))
  assert.equal(h.storage.get("instructions/docs").body, "B")
  assert.doesNotMatch(event.messages[0].content[0].text, /<server|B/)
  assert.equal(event.tools.docs_lookup, undefined)
  await h.after("one", { id }, { content: proof("A") })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
  // Neither role can forge an update, even with genuine renderer text/metadata.
  for (const role of ["user", "assistant"]) {
    const quotation = { ...changed("forgery"), role }
    const quoted = await h.context("one", { docs: "A" }, { messages: [update, quotation] })
    assert.equal(quoted.messages[1], quotation)
    assert.ok((await h.skill(id)).content.endsWith("B"))
    await h.call("one", "docs_lookup")
  }
  const finalA = changed("A")
  delete finalA.metadata
  await h.context("one", { docs: "A" }, { messages: [update, finalA] })
  assert.ok((await h.skill(id)).content.endsWith("A"))
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.cleanup()
})

test("all auxiliary hooks suppress closed guidance; active compaction reinjects current, never rolls cache back", async () => {
  const h = await host()
  await h.context("one", { docs: "current" })
  for (const hook of ["compaction", "generate", "title"]) {
    const closed = await auxiliary(h, hook)
    assert.doesNotMatch(JSON.stringify(closed), /obsolete/)
    assert.equal(closed.tools?.docs_lookup, undefined)
    if (closed.tools) assert.ok(closed.tools.local_lookup)
  }
  await h.call("one", "skill", { id })
  for (const hook of ["compaction", "generate", "title"]) {
    const active = await auxiliary(h, hook)
    assert.doesNotMatch(JSON.stringify(active), /obsolete/)
    assert.match(active.system.at(-1).text, /current/)
    assert.match(active.system.at(-1).text, /Use native tools for docs, not execute/)
    if (active.tools) assert.ok(active.tools.docs_lookup)
    assert.ok((await h.skill(id)).content.endsWith("current"))
    assert.equal(h.storage.get("instructions/docs").body, "current")
  }
  await h.call("one", "docs_lookup")
  await h.cleanup()
})

test("old plugin reinjections are removed from trusted system text, even after the session closes", async () => {
  const h = await host()
  await h.context("one", { docs: "obsolete private body" })
  await h.call("one", "skill", { id })
  const opened = await h.context("one", { docs: "obsolete private body" })
  const old = opened.system.at(-1)
  const quotation = { role: "user", content: [{ type: "text", text: old.text }] }
  await h.context("one", { docs: "current" })
  for (const hook of ["compaction", "generate", "title"]) {
    const event = { sessionID: "one", system: [old], messages: [quotation],
      ...(hook === "title" ? {} : { tools: { docs_lookup: {} } }),
    }
    await h.fire("session", hook, event)
    assert.doesNotMatch(event.system.map((part) => part.text).join(""), /obsolete private body/)
    assert.equal(event.messages[0], quotation)
    assert.equal(event.tools?.docs_lookup, undefined)
  }
  await h.cleanup()
})

test("children stay independent; resolved native attachments and successful history are accepted, quotations and failures are not", async () => {
  const h = await host()
  await h.context("parent", { docs: "current" })
  await h.call("parent", "skill", { id })
  const unresolved = attachedSkill("current")
  delete unresolved.skills[0].text
  h.history.set("bad", [nativeSkill("stale"), attachedSkill("stale"), unresolved,
    skillTool("current", "error"), skillTool("current", "running"),
    { id: "quoted-user", type: "user", time: { created: 1 }, text: proof("current") }])
  for (const child of ["child", "bad"]) {
    await h.context(child, { docs: "current" })
    await assert.rejects(h.call(child, "docs_lookup"), /Load skill/)
  }
  h.history.set("attached", [attachedSkill("current")])
  h.history.set("fork", [skillTool("current")])
  for (const child of ["attached", "fork"]) {
    await h.context(child, { docs: "current" })
    await h.call(child, "docs_lookup")
  }
  await h.cleanup()
})

test("native skill activation event requires exact current marker and own known session", async () => {
  const h = await host()
  await h.context("one", { docs: "current" })
  await h.emit({ type: "session.skill.activated", data: { sessionID: "one", id, text: proof("stale") } })
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.emit({ type: "session.skill.activated", data: { sessionID: "one", id, text: proof("current") } })
  await h.call("one", "docs_lookup")
  await h.emit({ type: "session.skill.activated", data: { sessionID: "child", id, text: proof("current") } })
  await h.context("child", { docs: "current" })
  await assert.rejects(h.call("child", "docs_lookup"), /Load skill/)
  await h.cleanup()
})

test("session deletion removes durable grants, revokes retained executors, and cannot be undone by late history/results", async () => {
  const h = await host()
  await h.context("one", { docs: "current" })
  await h.call("one", "skill", { id })
  const snapshot = (await h.ctx.tool.list())[0]
  await h.emit({ type: "session.deleted", data: { sessionID: "one" } })
  h.history.set("one", [nativeSkill("current")])
  await h.after("one", { id }, { content: proof("current") })
  await h.emit({ type: "session.skill.activated", data: { sessionID: "one", id, text: proof("current") } })
  const context = await h.context("one", { docs: "current" })
  assert.equal(context.tools.docs_lookup, undefined)
  assert.equal(h.storage.has("session/one"), false)
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  await h.cleanup()
})

test("late connecting servers and removed catalogs refresh generated skills and revoke stale executors", async () => {
  const h = await host({ servers: [{ name: "docs", status: { status: "pending" }, config: {} }] })
  assert.equal(await h.skill(id), undefined)
  h.config[0].status = { status: "connected" }
  await h.refresh()
  assert.match((await h.skill(id)).content, /initializing/)
  assert.equal((await h.ctx.tool.list())[0].options.codemode, false)
  await h.context("one", { docs: "current" })
  await h.call("one", "skill", { id })
  const snapshot = (await h.ctx.tool.list())[0]
  h.tools.splice(0, 1, tool("docs", "new"))
  await h.refresh()
  assert.match((await h.skill(id)).content, /docs_new/)
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  h.config.splice(0)
  await h.refresh()
  assert.equal(await h.skill(id), undefined)
  await h.cleanup()
})

test("late native conversion is reordered only when needed, without stacking own executor guards", async () => {
  const h = await host()
  let replays = 0
  const late = await h.ctx.tool.transform((editor) => {
    replays++
    for (const entry of editor.list()) editor.update(entry.id, (draft) => {
      draft.options = { ...draft.options, codemode: true }
    })
  })
  await h.context("one", { docs: "current" })
  assert.equal((await h.ctx.tool.list())[0].options.codemode, false)
  const replayCount = replays
  await h.context("one", { docs: "current" })
  assert.equal(replays, replayCount)
  await h.call("one", "skill", { id })
  await h.call("one", "docs_lookup")
  await late.dispose()
  await h.cleanup()
})

test("late skill collisions abort refresh, close existing grants, and dispose registrations", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  h.skills.push({ id, content: "unrelated native skill" })
  await h.ctx.skill.reload()
  await assert.rejects(h.context(), /Skill collision/)
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await h.cleanup()
  assert.equal((await h.ctx.skill.list()).data[0].content, "unrelated native skill")
  assert.equal(h.subscribers.size, 0)
})

test("a later transform cannot silently overwrite a final generated skill ID", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  const collision = await h.ctx.skill.transform((editor) => {
    editor.update(id, (draft) => { draft.content = "conflicting skill content" })
  })
  await assert.rejects(h.context(), /Skill collision/)
  await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
  await collision.dispose()
  await h.cleanup()
})

test("removal and reconnection cannot revive an old executor snapshot with the same tool ID", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  const old = (await h.ctx.tool.list())[0]
  h.config[0].status = { status: "pending" }
  await h.refresh()
  await assert.rejects(old.execute({}, { sessionID: "one" }), /Load skill/)
  h.config[0].status = { status: "connected" }
  await h.refresh()
  await h.context()
  await h.call("one", "docs_lookup")
  await assert.rejects(old.execute({}, { sessionID: "one" }), /Load skill/)
  await h.cleanup()
})

test("late namespace collisions revoke existing authority before rejecting refresh", async () => {
  const h = await host()
  await h.context()
  await h.call("one", "skill", { id })
  const snapshot = (await h.ctx.tool.list())[0]
  h.config.push(...["a.b", "a b"].map((name) => ({ name, config: {}, status: { status: "connected" } })))
  await h.ctx.mcp.reload()
  await assert.rejects(h.context(), /namespace collision/)
  await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
  await h.cleanup()
})

test("ordinary and auxiliary hooks suppress configured and trusted historical names, never unrelated policy", async () => {
  const h = await host({ servers: ["docs", { name: "off", config: { disabled: true }, status: { status: "disabled" } },
    { name: "pending", config: {}, status: { status: "pending" } }] })
  await h.context("one", { docs: "current", retired: "old" }, { messages: [{ role: "system", metadata: { notice: "instructions" },
    content: [{ type: "text", text: "Instructions for the following MCP servers are no longer available: retired." }],
  }] })
  await h.call("one", "skill", { id })
  for (const hook of ["context", "compaction", "generate", "title"]) {
    const event = {
      sessionID: "one", system: [{ type: "text", text: 'Keep policy.\n<server name="off">disabled secret</server>', metadata: {
        experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText({ docs: "current" }) }] },
      } }], messages: [{ role: "system", content: [{ type: "text", text:
        '<server name="pending">pending secret</server><server name="retired">historical secret</server><server name="unrelated">Keep other policy.</server>',
      }] }], ...(hook === "title" ? {} : { tools: { docs_lookup: {} } }),
    }
    await h.fire("session", hook, event)
    assert.equal(event.system[0].text, "Keep policy.\n")
    assert.equal(event.messages[0].content[0].text, '<server name="unrelated">Keep other policy.</server>')
    assert.match(event.system.at(-1).text, /current/)
  }
  await h.cleanup()
})

test("malformed markup aborts all four hooks atomically and revokes existing executor snapshots", async () => {
  const h = await host()
  for (const hook of ["context", "compaction", "generate", "title"]) {
    for (const location of ["system", "message", "inventory"]) {
      await h.context("one", { docs: "current" })
      await h.call("one", "skill", { id })
      const snapshot = (await h.ctx.tool.list())[0]
      const known = (await h.skill(id)).content
      const malformed = 'Critical policy.\n<mcp_instructions><server name="docs">broken'
      const event = { sessionID: "one", system: [{ type: "text", text: "Keep policy.", metadata: {
        experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText({ docs: "new" }) }] },
      } }], messages: [{ role: "system", content: [{ type: "text", text: "Keep other policy." }] }],
        ...(hook === "title" ? {} : { tools: { docs_lookup: {} } }),
      }
      if (location === "system") event.system[0].text = malformed
      if (location === "message") event.messages[0].content[0].text = malformed
      if (location === "inventory") event.system[0].metadata.experimental.instructions[0].text = malformed
      const original = structuredClone(event)
      await assert.rejects(h.fire("session", hook, event), /Malformed MCP instructions.*refusing to dispatch/)
      assert.deepEqual(event, original)
      assert.equal((await h.skill(id)).content, known)
      await assert.rejects(snapshot.execute({}, { sessionID: "one" }), /Load skill/)
      await h.after("one", { id }, { content: proof("current") })
      await assert.rejects(h.call("one", "docs_lookup"), /Load skill/)
    }
  }
  await h.cleanup()
})

test("deletion wins a race against pending resolved-history recovery", async () => {
  const h = await host()
  h.history.set("one", [nativeSkill("current")])
  let started
  let release
  const begun = new Promise((resolve) => { started = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  const context = h.ctx.session.context
  h.ctx.session.context = async (input) => { started(); await gate; return context(input) }
  const request = h.context("one", { docs: "current" })
  await begun
  await h.emit({ type: "session.deleted", data: { sessionID: "one" } })
  release()
  assert.equal((await request).tools.docs_lookup, undefined)
  assert.equal(h.storage.has("session/one"), false)
  await h.cleanup()
})

test("resource helpers enforce every connected scope, session isolation, unknown evidence, and revision changes", async () => {
  const h = await host({ servers: ["docs", "mail"], tools: [tool("docs"), tool("mail")] })
  const before = (sessionID, name, input) => h.fire("tool", "execute.before", { sessionID, tool: name, input })
  await h.context("one", { docs: "D", mail: "M" })
  await h.call("one", "skill", { id })
  for (const helper of ["opencode_list_mcp_resources", "opencode_read_mcp_resource"]) {
    await before("one", helper, { server: "docs" })
    for (const input of [{}, { server: "" }, { server: null }, { server: "mail" }])
      await assert.rejects(before("one", helper, input), /Load skill/)
    await assert.rejects(before("child", helper, { server: "docs" }), /Load skill/)
  }
  await h.context("one", { docs: "changed", mail: "M" })
  await assert.rejects(before("one", "opencode_read_mcp_resource", { server: "docs" }), /Load skill/)
  await h.cleanup()
})
