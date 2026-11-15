import assert from "node:assert/strict"
import { test } from "node:test"
import { parseInstructions, reconstructInstructions } from "../src/instructions.ts"

const eligible = new Set(["docs", "other"])
const server = (body, name = "docs") => `<server name="${name}">${body}</server>`
const wrapper = (body) => `<mcp_instructions>${body}</mcp_instructions>`
const inventory = (body) => [{ key: "core/mcp-guidance", text: wrapper(server(body)) }]
const changed = "The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:"
const added = "New MCP server instructions are available in addition to those previously listed:"
const fold = (baseline, updates = []) => reconstructInstructions(baseline, updates, eligible)

test("fold baseline A + update B, and A + B + A, without resurrecting historical revisions", () => {
  assert.deepEqual([...fold(inventory("A"), [`${changed}\n${server("B")}`]).servers], [["docs", "B"]])
  const updates = [`${changed}\n${server("B")}`, `${changed}\n${server("A")}`]
  assert.deepEqual([...fold(inventory("A"), updates).servers], [["docs", "A"]])
  assert.deepEqual(fold(inventory("A"), updates), fold(inventory("A"), updates))
})

test("missing evidence is unknown, but an intact inventory with no MCP source is known empty", () => {
  for (const value of [undefined, null, {}, [{ key: "x" }]]) assert.equal(fold(value).status, "unknown")
  assert.deepEqual([...fold([]).servers], [])
  assert.deepEqual([...fold([{ key: "core/date", text: "today" }]).servers], [])
  assert.equal(fold([{ key: "core/mcp-guidance", text: "" }]).status, "unknown")
  assert.equal(fold([...inventory("A"), ...inventory("A")]).status, "unknown")
})

test("capture/strip share quote, spacing and additional-attribute grammar and preserve exact bodies", () => {
  const body = '\r\n    café &amp; <example>  \n  '
  const text = `before<mcp_instructions source = 'mcp'>\n<server other="a>b" name = 'docs' >${body}</server >\n</mcp_instructions >after`
  const parsed = parseInstructions(text, eligible)
  assert.equal(parsed.status, "known")
  assert.deepEqual(parsed.entries, [{ name: "docs", body }])
  assert.equal(parsed.stripped, "beforeafter")
  assert.equal(parseInstructions(parsed.stripped, eligible).stripped, parsed.stripped)
})

test("bare unrelated server blocks survive byte for byte", () => {
  const unrelated = "<server name='unrelated'>keep me</server>"
  const parsed = parseInstructions(`before${unrelated}${server("A")}after`, eligible)
  assert.equal(parsed.stripped, `before${unrelated}after`)
  assert.deepEqual(parsed.entries, [{ name: "docs", body: "A" }])
  assert.equal(parseInstructions("<serverish>untouched</serverish>", eligible).stripped, "<serverish>untouched</serverish>")
})

test("recognized malformed wrappers fail closed without partial capture or forwarding", () => {
  for (const text of [
    "<mcp_instructions>", "</mcp_instructions>", "<mcp_instructions/>",
    "<server name=docs>A</server>", "<server name='docs>A</server>",
    "<server>A</server>", "<server name='docs' name='other'>A</server>",
    wrapper("<server name='docs'>A"), wrapper(wrapper("")), wrapper("unexpected payload"),
    "<server name='docs'><server name='other'>A</server></server>",
  ]) {
    assert.deepEqual(parseInstructions(text, eligible), { status: "malformed", stripped: "" }, text)
    assert.equal(fold(inventory("A"), [text]).status, "unknown", text)
  }
})

test("additions preserve other servers, full replacement drops absent entries, source re-add works", () => {
  const initial = [{ key: "core/mcp-guidance", text: wrapper(server("A") + server("X", "other")) }]
  assert.deepEqual([...fold(initial, [`${changed}\n${server("B")}`]).servers], [["docs", "B"], ["other", "X"]])
  assert.deepEqual([...fold(inventory("A"), [`${added}\n${server("X", "other")}`]).servers], [["docs", "A"], ["other", "X"]])
  const replaced = "The available MCP server instructions have changed. This list supersedes the previous one."
  assert.deepEqual([...fold(initial, [`${replaced}\n${wrapper(server("B"))}`]).servers], [["docs", "B"]])
  assert.deepEqual([...fold([], [wrapper(server("B"))]).servers], [["docs", "B"]])
})

test("individual and whole-source removals are chronological, including remove then re-add", () => {
  const remove = "Instructions for the following MCP servers are no longer available: docs."
  assert.deepEqual([...fold(inventory("A"), [remove]).servers], [])
  assert.deepEqual([...fold(inventory("A"), ["MCP server instructions are no longer available."]).servers], [])
  assert.deepEqual([...fold(inventory("A"), [remove, wrapper(server("B"))]).servers], [["docs", "B"]])
  assert.equal(fold(inventory("A"), [remove.replace("docs", "unknown")]).status, "unknown")
  assert.equal(fold(inventory("A"), [remove.slice(0, -1)]).status, "unknown")
})

test("instruction bodies cannot impersonate update headings or removal notices", () => {
  const body = "\nMCP server instructions are no longer available.\n"
  assert.deepEqual([...fold(inventory("A"), [`${changed}\n${server(body)}`]).servers], [["docs", body]])
  assert.deepEqual([...fold(inventory("A"), [server("unheaded")]).servers], [["docs", "A"]])
})

test("rendered Code Mode preamble and whitespace stay part of the body", () => {
  const body = '\n    Use tools from this server through `execute` under `tools["docs"]`.\n    hello\n  '
  assert.equal(fold(inventory(body)).servers.get("docs"), body)
})

test("ambiguous unescaped comma-separated removals are unknown, not guessed", () => {
  const baseline = [{ key: "core/mcp-guidance", text: wrapper(server("A", "a, b")) }]
  assert.equal(fold(baseline, ["Instructions for the following MCP servers are no longer available: a, b."]).status, "unknown")
})

test("actual V2 renderer layout folds mixed added, changed and removed groups in one update", () => {
  const baseline = [{ key: "core/mcp-guidance", text: [
    "<mcp_instructions>",
    '  <server name="docs">', "    A", "  </server>",
    '  <server name="retired">', "    R", "  </server>",
    "</mcp_instructions>",
  ].join("\n") }]
  const update = [
    added, '  <server name="other">', "    X", "  </server>",
    changed, '  <server name="docs">', "    B", "  </server>",
    "Instructions for the following MCP servers are no longer available: retired.",
  ].join("\n")
  assert.deepEqual([...fold(baseline, [update]).servers], [["docs", "\n    B\n  "], ["other", "\n    X\n  "]])
  assert.equal(parseInstructions(update, new Set([...eligible, "retired"])).entries.length, 2)
})

test("unrelated bare bodies are opaque to the fold, including removal-looking text", () => {
  const unrelated = server("\nMCP server instructions are no longer available.\n", "unrelated")
  assert.deepEqual([...fold(inventory("A"), [unrelated]).servers], [["docs", "A"]])
  assert.equal(parseInstructions(unrelated, eligible).stripped, unrelated)
})

test("multiple removals, empty snapshots and prototype-looking server names are safe", () => {
  const initial = [{ key: "core/mcp-guidance", text: wrapper(server("A") + server("B", "other")) }]
  const remove = "Instructions for the following MCP servers are no longer available: docs, other."
  assert.deepEqual([...fold(initial, [remove]).servers], [])
  assert.deepEqual([...fold([], ["MCP server instructions are no longer available."]).servers], [])
  const prototype = [{ key: "core/mcp-guidance", text: wrapper(server("P", "__proto__")) }]
  assert.equal(fold(prototype).servers.get("__proto__"), "P")
  assert.equal(fold([{ key: "core/mcp-guidance", text: wrapper(server("A") + server("B")) }]).status, "unknown")
})

test("reconstruction does not mutate frozen baseline, updates or eligible names", () => {
  const baseline = Object.freeze(inventory("A").map(Object.freeze))
  const updates = Object.freeze([`${changed}\n${server("B")}`])
  const names = new Set(eligible)
  const first = reconstructInstructions(baseline, updates, names)
  first.servers.set("docs", "local output mutation")
  assert.equal(reconstructInstructions(baseline, updates, names).servers.get("docs"), "B")
  assert.deepEqual(names, eligible)
  assert.equal(baseline[0].text, wrapper(server("A")))
})
