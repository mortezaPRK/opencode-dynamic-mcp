import assert from "node:assert/strict"
import { test } from "node:test"
import { Activation, describe, revision, serverNamespace, skillId } from "../src/core.ts"

test("skill IDs preserve readable slugs and hash every original name", () => {
  for (const [name, slug] of [
    ["github", "github"], ["my-server-2", "my-server-2"],
    ["GitHub", "github"], ["my.server", "my-server"], ["my_server", "my-server"],
    [" café ", "cafe"], ["東京", "server"], ["!!!", "server"],
  ]) {
    assert.equal(skillId(name), `mcp-${slug}-${revision(name).slice(0, 8)}`)
    assert.match(skillId(name), /^mcp-[a-z0-9]+(?:-[a-z0-9]+)*$/)
  }
  const variants = ["cafe", "café", "cafe\u0301", "Cafe", " cafe "]
  assert.equal(new Set(variants.map(skillId)).size, variants.length)
})

test("safe names derived from hashed IDs do not structurally collide", () => {
  assert.equal(skillId("GitHub"), "mcp-github-f911e414")
  const derivedName = skillId("GitHub").slice("mcp-".length)
  assert.equal(derivedName, "github-f911e414")
  assert.equal(skillId(derivedName), `mcp-${derivedName}-${revision(derivedName).slice(0, 8)}`)
  assert.notEqual(skillId(derivedName), skillId("GitHub"))
})

test("server namespaces mirror character-by-character V2 normalization", () => {
  assert.equal(serverNamespace("my.server-v2_name"), "my_server-v2_name")
  assert.equal(serverNamespace("a /:@b"), "a____b")
  assert.equal(serverNamespace("café.東京"), "caf____")
  assert.equal(serverNamespace(" name "), "_name_")
  assert.equal(serverNamespace("__proto__"), "__proto__")
})

test("name helpers reject blank and non-string names", () => {
  for (const helper of [skillId, serverNamespace, (name) => describe(name, [])]) {
    for (const name of ["", " \n\t", null, undefined, 1, {}]) {
      assert.throws(() => helper(name))
    }
  }
})

test("revisions use SHA-256 over exact UTF-8 text", () => {
  assert.equal(revision(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  assert.equal(revision("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  const values = ["text", "text\n", " text", "Text", "café", "cafe\u0301"]
  assert.equal(new Set(values.map(revision)).size, values.length)
  for (const value of [null, undefined, 1, {}]) assert.throws(() => revision(value), TypeError)
})

test("descriptions summarize tools, normalize whitespace, and do not mutate inputs", () => {
  const tools = Object.freeze([
    Object.freeze({ name: "write", description: " Write\n files! " }),
    Object.freeze({ name: "read", description: "Read files." }),
  ])
  assert.equal(describe(" Files\n server ", tools),
    'MCP server "Files server" exposes 2 tools: read, write. Capabilities: Read files. Write files.')
  assert.equal(describe("files", []), 'MCP server "files" exposes no tools.')
  assert.equal(describe("files", [{ name: "read" }]),
    'MCP server "files" exposes 1 tool: read. Use this skill when a task needs these tools.')
})

test("description deduplication and ordering do not depend on catalog order", () => {
  const tools = [
    { name: " read ", description: "Zebra" }, { name: "read", description: "Alpha!" },
    { name: "read" }, { name: "Write", description: "Write files" },
    { name: "__proto__", description: "Prototype-safe" },
    { name: "", description: "Ignored" }, { name: "\n" }, null, { name: 7 },
  ]
  const output = describe("files", tools)
  assert.equal(output, describe("files", [...tools].reverse()))
  assert.match(output, /3 tools: Write, __proto__, read\./)
  assert.match(output, /Alpha\./)
  assert.doesNotMatch(output, /Zebra|Ignored/)
})

test("all descriptions stay single-line and at most 320 characters", () => {
  for (const name of ["files", "x".repeat(1000), '"\\'.repeat(1000), "😀".repeat(1000),
    ...[0, 1, 7, 8, 14, 31].map((code) => String.fromCharCode(code).repeat(64))]) {
    for (const tools of [[], [{ name: "x".repeat(1000) }],
      [{ name: "read", description: "😀".repeat(1000) }],
      Array.from({ length: 100 }, (_, i) => ({ name: `tool_${i}`, description: "long ".repeat(100) }))]) {
      const output = describe(name, tools)
      assert.ok(output.length <= 320, `${output.length} characters`)
      assert.doesNotMatch(output, /[\r\n]/)
      assert.ok(output.isWellFormed())
      assert.equal(output, describe(name, [...tools].reverse()))
    }
  }
})

test("empty-catalog descriptions are clipped after JSON escaping server names", () => {
  const output = describe("\u0000".repeat(64), [])
  assert.equal(output.length, 320)
  assert.ok(output.endsWith("..."))
  assert.ok(output.startsWith('MCP server "\\u0000'))
})

test("missing storage starts empty and versioned snapshots round-trip", () => {
  for (const activation of [new Activation(), new Activation(undefined), new Activation({ version: 1, active: {} })]) {
    assert.deepEqual(activation.serialize(), { version: 1, active: {} })
    assert.equal(activation.allows("files", "r1"), false)
  }
  const activation = new Activation({ version: 1, active: { files: "r1" } })
  assert.equal(activation.allows("files", "r1"), true)
  assert.equal(new Activation(JSON.parse(JSON.stringify(activation.serialize()))).allows("files", "r1"), true)
})

test("activation rejects malformed, unversioned, and unsupported persisted state", () => {
  for (const state of [
    null, false, 1, "state", [], new Date(), {}, { files: "r1" }, { active: {} }, { version: 1 },
    { version: 0, active: {} }, { version: 2, active: {} }, { version: "1", active: {} },
    { version: 1, active: {}, extra: true }, { version: 1, active: null },
    { version: 1, active: [] }, { version: 1, active: "r1" },
    { version: 1, active: { files: 1 } }, { version: 1, active: { files: null } },
    { version: 1, active: { files: "" } }, { version: 1, active: { files: " \n" } },
    { version: 1, active: { "": "r1" } }, { version: 1, active: { " ": "r1" } },
    Object.create({ version: 1, active: {} }),
    { version: 1, active: Object.create({ files: "r1" }) },
    { version: 1, active: { [Symbol("files")]: "r1" } },
  ]) assert.throws(() => new Activation(state))
})

test("activation grants exact pairs and opening a new revision replaces the old one", () => {
  const activation = new Activation()
  activation.open(" files ", " r1 ")
  assert.equal(activation.allows(" files ", " r1 "), true)
  for (const [name, rev] of [["files", " r1 "], [" files ", "r1"], [" Files ", " r1 "],
    ["unknown", " r1 "], [undefined, "r1"], [" files ", null], ["", ""], ["toString", undefined]]) {
    assert.equal(activation.allows(name, rev), false)
  }
  activation.open(" files ", "r2")
  assert.equal(activation.allows(" files ", " r1 "), false)
  assert.equal(activation.allows(" files ", "r2"), true)
  for (const [name, rev] of [["", "r"], [" ", "r"], [null, "r"], ["files", ""], ["files", 1]]) {
    assert.throws(() => activation.open(name, rev))
  }
  assert.equal(activation.allows(" files ", "r2"), true)
})

test("prototype-looking names are ordinary grants and safe serialized own properties", () => {
  const active = JSON.parse('{"__proto__":"r1","constructor":"r2","toString":"r3","hasOwnProperty":"r4"}')
  const activation = new Activation({ version: 1, active })
  for (const [name, rev] of Object.entries(active)) assert.equal(activation.allows(name, rev), true)
  const snapshot = activation.serialize()
  assert.equal(Object.getPrototypeOf(snapshot.active), Object.prototype)
  assert.equal(Object.hasOwn(snapshot.active, "__proto__"), true)
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot.active)), active)
  assert.equal(new Activation(JSON.parse(JSON.stringify(snapshot))).allows("__proto__", "r1"), true)
  assert.equal({}.polluted, undefined)
})

test("activation copies input and produces independent, deterministically ordered snapshots", () => {
  const state = { version: 1, active: { z: "r1", a: "r2" } }
  const activation = new Activation(state)
  assert.equal("active" in activation, false)
  state.active.z = "changed"
  assert.equal(activation.allows("z", "r1"), true)
  const first = activation.serialize()
  const second = activation.serialize()
  assert.notEqual(first, second)
  assert.notEqual(first.active, second.active)
  assert.deepEqual(Object.keys(first.active), ["a", "z"])
  first.active.z = "changed"
  first.active.extra = "r3"
  delete first.active.a
  assert.equal(activation.allows("z", "r1"), true)
  assert.equal(activation.allows("a", "r2"), true)
  assert.equal(activation.allows("extra", "r3"), false)
  assert.equal(second.active.z, "r1")
  activation.open("a", "r4")
  assert.equal(second.active.a, "r2")
  assert.deepEqual(new Activation({ version: 1, active: Object.create(null) }).serialize(), { version: 1, active: {} })
})
