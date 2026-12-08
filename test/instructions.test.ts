import assert from "node:assert/strict"
import { test } from "node:test"
import { parseInstructions, reconstructInstructions } from "../src/instructions.ts"

const eligible = new Set(["docs", "other"])
const server = (body: string, name = "docs") => `<server name="${name}">${body}</server>`
const wrapper = (body: string) => `<mcp_instructions>${body}</mcp_instructions>`
const inventory = (body: string) => [{ key: "core/mcp-guidance", text: wrapper(server(body)) }]
const changed = "The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:"
const added = "New MCP server instructions are available in addition to those previously listed:"
const replaced = "The available MCP server instructions have changed. This list supersedes the previous one."
function known<T extends { status: string }>(result: T): Extract<T, { status: "known" }> {
  assert.equal(result.status, "known")
  return result as Extract<T, { status: "known" }>
}
const entries = (result: ReturnType<typeof parseInstructions>) => known(result).entries
const fold = (baseline: unknown, updates: readonly string[] = []) => reconstructInstructions(baseline, updates, eligible)

test("fold baseline A + update B, and A + B + A, without resurrecting historical revisions", () => {
  assert.deepEqual([...known(fold(inventory("A"), [`${changed}\n${server("B")}`])).servers], [["docs", "B"]])
  const updates = [`${changed}\n${server("B")}`, `${changed}\n${server("A")}`]
  assert.deepEqual([...known(fold(inventory("A"), updates)).servers], [["docs", "A"]])
  assert.deepEqual(fold(inventory("A"), updates), fold(inventory("A"), updates))
})

test("missing evidence is unknown, but an intact inventory with no MCP source is known empty", () => {
  for (const value of [undefined, null, {}, [{ key: "x" }]]) assert.equal(fold(value).status, "unknown")
  assert.deepEqual([...known(fold([])).servers], [])
  assert.deepEqual([...known(fold([{ key: "core/date", text: "today" }])).servers], [])
  assert.equal(fold([{ key: "core/mcp-guidance", text: "" }]).status, "unknown")
  assert.equal(fold([...inventory("A"), ...inventory("A")]).status, "unknown")
})

test("capture/strip share quote, spacing and additional-attribute grammar and preserve exact bodies", () => {
  const body = '\r\n    café &amp; <example>  \n  '
  const text = `before<mcp_instructions source = 'mcp'>\n<server other="a>b" name = 'docs' >${body}</server >\n</mcp_instructions >after`
  const parsed = parseInstructions(text, eligible)
  assert.equal(parsed.status, "known")
  assert.deepEqual(known(parsed).entries, [{ name: "docs", body }])
  assert.equal(parsed.stripped, "beforeafter")
  assert.equal(parseInstructions(parsed.stripped, eligible).stripped, parsed.stripped)
})

test("bare unrelated server blocks survive byte for byte", () => {
  const unrelated = "<server name='unrelated'>keep me</server>"
  const parsed = parseInstructions(`before${unrelated}${server("A")}after`, eligible)
  assert.equal(parsed.stripped, `before${unrelated}after`)
  assert.deepEqual(known(parsed).entries, [{ name: "docs", body: "A" }])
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
  assert.deepEqual([...known(fold(initial, [`${changed}\n${server("B")}`])).servers], [["docs", "B"], ["other", "X"]])
  assert.deepEqual([...known(fold(inventory("A"), [`${added}\n${server("X", "other")}`])).servers], [["docs", "A"], ["other", "X"]])
  assert.deepEqual([...known(fold(initial, [`${replaced}\n${wrapper(server("B"))}`])).servers], [["docs", "B"]])
  assert.deepEqual([...known(fold([], [wrapper(server("B"))])).servers], [["docs", "B"]])
})

test("individual and whole-source removals are chronological, including remove then re-add", () => {
  const remove = "Instructions for the following MCP servers are no longer available: docs."
  assert.deepEqual([...known(fold(inventory("A"), [remove])).servers], [])
  assert.deepEqual([...known(fold(inventory("A"), ["MCP server instructions are no longer available."])).servers], [])
  assert.deepEqual([...known(fold(inventory("A"), [remove, wrapper(server("B"))])).servers], [["docs", "B"]])
  assert.equal(fold(inventory("A"), [remove.replace("docs", "unknown")]).status, "unknown")
  assert.equal(fold(inventory("A"), [remove.slice(0, -1)]).status, "unknown")
})

test("instruction bodies cannot impersonate update headings or removal notices", () => {
  const body = "\nMCP server instructions are no longer available.\n"
  assert.deepEqual([...known(fold(inventory("A"), [`${changed}\n${server(body)}`])).servers], [["docs", body]])
  assert.deepEqual([...known(fold(inventory("A"), [server("unheaded")])).servers], [["docs", "A"]])
})

test("rendered Code Mode preamble and whitespace stay part of the body", () => {
  const body = '\n    Use tools from this server through `execute` under `tools["docs"]`.\n    hello\n  '
  assert.equal(known(fold(inventory(body))).servers.get("docs"), body)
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
  assert.deepEqual([...known(fold(baseline, [update])).servers], [["docs", "\n    B\n  "], ["other", "\n    X\n  "]])
  assert.equal(entries(parseInstructions(update, new Set([...eligible, "retired"]))).length, 2)
})

test("unrelated bare bodies are opaque to the fold, including removal-looking text", () => {
  const unrelated = server("\nMCP server instructions are no longer available.\n", "unrelated")
  assert.deepEqual([...known(fold(inventory("A"), [unrelated])).servers], [["docs", "A"]])
  assert.equal(parseInstructions(unrelated, eligible).stripped, unrelated)
})

test("multiple removals, empty snapshots and prototype-looking server names are safe", () => {
  const initial = [{ key: "core/mcp-guidance", text: wrapper(server("A") + server("B", "other")) }]
  const remove = "Instructions for the following MCP servers are no longer available: docs, other."
  assert.deepEqual([...known(fold(initial, [remove])).servers], [])
  assert.deepEqual([...known(fold([], ["MCP server instructions are no longer available."])).servers], [])
  const prototype = [{ key: "core/mcp-guidance", text: wrapper(server("P", "__proto__")) }]
  assert.equal(known(fold(prototype)).servers.get("__proto__"), "P")
  assert.equal(fold([{ key: "core/mcp-guidance", text: wrapper(server("A") + server("B")) }]).status, "unknown")
})

test("reconstruction does not mutate frozen baseline, updates or eligible names", () => {
  const baseline = Object.freeze(inventory("A").map((entry) => Object.freeze(entry)))
  const updates = Object.freeze([`${changed}\n${server("B")}`])
  const names = new Set(eligible)
  const first = reconstructInstructions(baseline, updates, names)
  assert.equal(first.status, "known")
  assert.ok(first.servers instanceof Map)
  first.servers.set("docs", "local output mutation")
  assert.equal(known(reconstructInstructions(baseline, updates, names)).servers.get("docs"), "B")
  assert.deepEqual(names, eligible)
  assert.equal(baseline[0].text, wrapper(server("A")))
})

test("recognized update headings require a supported payload in the same message", () => {
  for (const heading of [added, changed, replaced]) {
    for (const payload of ["", "\n\n", '\n<Server name="docs">B</Server>', "\nUnrelated source:"]) {
      assert.equal(fold(inventory("A"), [heading + payload]).status, "unknown", heading + payload)
    }
    assert.equal(fold(inventory("A"), [heading, wrapper(server("B"))]).status, "unknown")
  }
  assert.equal(fold(inventory("A"), [`${replaced}\n${server("B")}`]).status, "unknown")
  for (const heading of [added, changed]) {
    assert.equal(fold(inventory("A"), [`${heading}\n${wrapper(server("B"))}`]).status, "unknown")
    assert.equal(fold(inventory("A"), [`${heading}\n${server("B", "unrelated")}`]).status, "unknown")
    assert.equal(fold(inventory("A"), [`${heading}\n${changed}\n${server("B")}`]).status, "unknown")
  }
  assert.deepEqual([...known(fold(inventory("A"), [`${replaced}\n${wrapper("")}`])).servers], [])
})

test("unrelated top-level text ends an MCP group without consuming the next source's blocks", () => {
  const baseline = [{ key: "core/mcp-guidance", text: wrapper(server("A") + server("X", "other")) }]
  const update = `${changed}\n${server("B")}\n\nUnrelated source:\n${server("NOT_MCP", "other")}`
  assert.deepEqual([...known(fold(baseline, [update])).servers], [["docs", "B"], ["other", "X"]])
  const captured = parseInstructions(update, eligible)
  assert.equal(captured.status, "known")
  assert.deepEqual(captured.entries, [{ name: "docs", body: "B" }])
  assert.equal(captured.stripped, `${changed}\n\n\nUnrelated source:\n${server("NOT_MCP", "other")}`)
  // A later recognized heading starts a new group within the same combined system message.
  const resumed = `${update}\n\n${changed}\n${server("Y", "other")}`
  assert.deepEqual([...known(fold(baseline, [resumed])).servers], [["docs", "B"], ["other", "Y"]])
  const interrupted = `${changed}\nUnrelated source:\n${server("B")}`
  assert.equal(fold(baseline, [interrupted]).status, "unknown")
})

test("duplicate bare entries fail within an update, while chronological messages may repeat a name", () => {
  for (const heading of [added, changed]) {
    const duplicate = `${heading}\n${server("B")}\n\n${server("C")}`
    assert.equal(fold(inventory("A"), [duplicate]).status, "unknown")
  }
  const acrossGroups = `${added}\n${server("B")}\n${changed}\n${server("C")}`
  assert.equal(fold(inventory("A"), [acrossGroups]).status, "unknown")
  const chronological = [`${changed}\n${server("B")}`, `${changed}\n${server("A")}`]
  assert.deepEqual([...known(fold(inventory("A"), chronological)).servers], [["docs", "A"]])
})

test("body text remains opaque and blank lines do not end a supported MCP group", () => {
  const body = `\nUnrelated source:\n${changed}\nMCP server instructions are no longer available.\n`
  const update = `${changed}\n${server(body)}\n\n${server("X", "other")}`
  assert.deepEqual([...known(fold(inventory("A"), [update])).servers], [["docs", body], ["other", "X"]])
})

test("capture resumes only at recognized MCP headings and preserves unrelated eligible blocks exactly", () => {
  const unrelated = "<server extra='a>b' name = 'other'>\r\n  NOT_MCP  \r\n</server >"
  const update = `${changed}\n${server("B")}\n\nUnrelated source:\n${unrelated}\n\n${added}\n${server("Y", "other")}`
  const parsed = parseInstructions(update, eligible)
  assert.deepEqual(known(parsed).entries, [{ name: "docs", body: "B" }, { name: "other", body: "Y" }])
  assert.equal(parsed.stripped, `${changed}\n\n\nUnrelated source:\n${unrelated}\n\n${added}\n`)
  assert.equal(known(parsed).blocks[1].strip, false)
  assert.deepEqual(known(parsed).blocks[1].entries, [])
  assert.equal(parseInstructions(server("standalone"), eligible).stripped, "")
  const wrapped = `${wrapper(server("A"))}\n\nUnrelated source:\n${unrelated}`
  assert.equal(parseInstructions(wrapped, eligible).stripped, `\n\nUnrelated source:\n${unrelated}`)
})

test("multiple complete MCP snapshots in one update are unknown regardless of name overlap", () => {
  for (const second of [server("B", "other"), server("B"), ""]) {
    const update = `${wrapper(server("A"))}\n\n${wrapper(second)}`
    assert.equal(fold(inventory("initial"), [update]).status, "unknown")
    const parsed = parseInstructions(update, eligible)
    assert.equal(parsed.status, "known")
    assert.equal(parsed.stripped, "\n\n")
  }
  assert.deepEqual([...known(fold(inventory("initial"), [wrapper(server("A")), wrapper(server("B", "other"))])).servers], [["other", "B"]])
})

test("empty removal payloads are unknown even when the heading has no trailing space", () => {
  const heading = "Instructions for the following MCP servers are no longer available:"
  for (const suffix of ["", " ", "   \t", ".", " .", "   .", "\n"]) {
    assert.equal(fold(inventory("A"), [heading + suffix]).status, "unknown", JSON.stringify(suffix))
  }
  assert.deepEqual([...known(fold(inventory("A"), [`${heading} docs.`])).servers], [])
  assert.deepEqual([...known(fold([])).servers], [])
  assert.deepEqual([...known(fold(inventory("A"), ["MCP server instructions are no longer available."])).servers], [])
})

test("unrelated eligible blocks preceding the first MCP heading stay untouched", () => {
  const unrelated = '<server name="other">KEEP</server>'
  const update = `Unrelated source:\n${unrelated}\n${changed}\n${server("B")}`
  const parsed = parseInstructions(update, eligible)
  assert.equal(parsed.status, "known")
  assert.deepEqual(known(parsed).entries, [{ name: "docs", body: "B" }])
  assert.equal(known(parsed).blocks[0].strip, false)
  assert.equal(parsed.stripped, `Unrelated source:\n${unrelated}\n${changed}\n`)
  assert.deepEqual([...known(fold(inventory("A"), [update])).servers], [["docs", "B"]])
})

test("a heading quoted in an opaque body does not create a headed message", () => {
  const body = `\n${changed}\n`
  const text = `${server("standalone", "other")}\n${server(body)}`
  const parsed = parseInstructions(text, eligible)
  assert.equal(parsed.status, "known")
  assert.deepEqual(known(parsed).entries, [{ name: "other", body: "standalone" }, { name: "docs", body }])
  assert.equal(parsed.stripped, "\n")
  assert.deepEqual([...known(fold(inventory("A"), [text])).servers], [["docs", "A"]])
})

test("unsupported blocks invalidate active groups even after a valid payload", () => {
  const unsupported = server("KEEP", "ineligible")
  for (const heading of [added, changed]) {
    assert.equal(fold(inventory("A"), [`${heading}\n${unsupported}`]).status, "unknown")
    assert.equal(fold(inventory("A"), [`${heading}\n${server("B")}\n${unsupported}`]).status, "unknown")
    assert.equal(fold(inventory("A"), [`${heading}\n${server("B")}\n${wrapper(server("X", "other"))}`]).status, "unknown")
    const ended = `${heading}\n${server("B")}\nUnrelated source:\n${unsupported}`
    assert.deepEqual([...known(fold(inventory("A"), [ended])).servers], [["docs", "B"]])
    assert.equal(parseInstructions(ended, eligible).stripped, `${heading}\n\nUnrelated source:\n${unsupported}`)
  }
})

test("historical comma-containing names only make matching removal payloads ambiguous", () => {
  const names = ["docs", "other", "a, b", "a", "b", "bc", "xa", "by"]
  const baseline = [{ key: "core/mcp-guidance", text: wrapper(names.map((name) => server(name, name)).join("")) }]
  const remove = (list: string) => reconstructInstructions(baseline, [
    `Instructions for the following MCP servers are no longer available: ${list}.`,
  ], new Set(names))
  const unrelated = remove("docs")
  assert.equal(unrelated.status, "known")
  assert.equal(unrelated.servers.has("docs"), false)
  assert.equal(unrelated.servers.get("a, b"), "a, b")
  for (const list of ["a, b", "docs, a, b", "a, b, other", "docs, a, b, other"]) {
    assert.equal(remove(list).status, "unknown", list)
  }
  // A prefix or substring is not a whole-token match for the historical `a, b`.
  for (const list of ["a, bc", "xa, b", "a, by", "docs, xa, b, other"]) {
    const result = remove(list)
    assert.equal(result.status, "known", list)
    for (const name of list.split(", ")) assert.equal(result.servers.has(name), false, name)
    assert.equal(result.servers.get("a, b"), "a, b")
  }
})
