import assert from "node:assert/strict"
import { test } from "node:test"
import { host, tool } from "./host.js"

const open = () => host({ servers: ["docs", "archive"], tools: [tool("docs"), tool("archive")] })

test("how reads only current guidance from the caller's request; execution remains normal", async () => {
  const h = await open()
  try {
    const snapshot = await h.snapshot()
    assert.ok(snapshot.codeMode.has("docs_lookup"))
    assert.ok(snapshot.codeMode.has("dynamic_mcp_how"))
    const lookup = snapshot.codeMode.get("dynamic_mcp_how").execute
    const read = (sessionID, server = "docs") => lookup({ server }, { sessionID })
    await assert.rejects(read("one"), /No instructions available/)
    const event = await h.context("one", { docs: "use Europe code", archive: "unrelated archive guidance" })
    assert.match(event.system.map((part) => part.text).join("\n"), /dynamic_mcp\.how/)
    assert.doesNotMatch(event.system.map((part) => part.text).join("\n"), /Europe code|archive guidance/)
    assert.ok(event.tools.execute)
    assert.deepEqual(await read("one"), { content: "use Europe code" })
    const unknown = await h.context("one", {}, { system: [{ type: "text", text: "Keep unrelated policy." }] })
    assert.deepEqual(unknown.system, [{ type: "text", text: "Keep unrelated policy." }])
    assert.ok(unknown.tools.execute)
    await assert.rejects(read("one"), /No instructions available/)
    await h.context("one", { docs: "use Europe code" })
    await assert.rejects(read("two"), /No instructions available/)
    await h.context("two", { docs: "different revision" })
    assert.deepEqual(await read("two"), { content: "different revision" })
    assert.deepEqual(await read("one"), { content: "use Europe code" })
    assert.equal((await snapshot.codeMode.get("docs_lookup").execute({}, { sessionID: "three" })).content, "docs executed")
    await h.context("one", { archive: "archive only" })
    await assert.rejects(read("one"), /No instructions available/)
    await h.emit({ type: "session.deleted", data: { sessionID: "two" } })
    await assert.rejects(read("two"), /No instructions available/)
  } finally { await h.cleanup() }
})

test("how checks permissions and does not return stale guidance after an in-flight update", async () => {
  const h = await open()
  try {
    await h.context("one", { docs: "old guidance" })
    const lookup = (await h.snapshot()).codeMode.get("dynamic_mcp_how").execute
    const read = () => lookup({ server: "docs" }, { sessionID: "one" })
    h.ctx.permission.assert = async ({ action, resources }) => {
      assert.equal(action, "dynamic_mcp_how")
      assert.deepEqual(resources, ["docs"])
      throw new Error("permission denied")
    }
    await assert.rejects(read(), /permission denied/)
    h.ctx.permission.assert = async () => { await h.context("one", { docs: "new guidance" }) }
    await assert.rejects(read(), /instructions changed/)
    h.ctx.permission.assert = async () => {}
    assert.deepEqual(await read(), { content: "new guidance" })
    h.config[0].status = { status: "disabled" }
    await h.refresh()
    await assert.rejects(read(), /No instructions available|disconnected/)
  } finally { await h.cleanup() }
})
