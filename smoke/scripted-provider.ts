// Deterministic OpenAI-compatible wire fixture, not an LLM or hook simulation.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

export const pong = "DYNAMIC_MCP_SMOKE_PONG"
export const fixtureKey = "opencode-dynamic-mcp-smoke-not-a-real-key"

export const gateWorkspace = "eu-fixture-7bf2"
export const gateGuidance = `The Europe workspace must be passed as workspace=\"${gateWorkspace}\". Do not pass the display name.`
// Mirrors skillId() in src/core.ts: "mcp-" + slug + "-" + sha256(name)[0..8].
export const docsSkill = `mcp-docs-${createHash("sha256").update("docs", "utf8").digest("hex").slice(0, 8)}`

interface ProviderRequest {
  model: string
  stream: boolean
  tools?: { type: string; function: { name: string } }[]
  messages: { role: string; tool_call_id?: string; content: unknown }[]
}

export const frontmatterSkill = "triage-skill"

/** Second turn: a global skill declares an inline MCP server that is offline until the skill loads. */
export function frontmatterTurn(root: string, request: ProviderRequest, step: number) {
  const names = (request.tools ?? []).filter((tool) => tool.type === "function").map((tool) => tool.function.name)
  const result = (id: string) => JSON.stringify(request.messages.find((message) => message.role === "tool" && message.tool_call_id === id)?.content) ?? ""
  if (step === 1) {
    assert.ok(!names.includes("triage_ping"), "a skill's MCP tool must not reach the request before the skill loads")
    return response(10 + step, toolCall("load-triage", "skill", { id: frontmatterSkill }), "tool_calls")
  }
  if (step === 2) {
    assert.match(result("load-triage"), /MCP servers connected for this skill: triage \(1 tool\)/)
    assert.ok(names.includes("triage_ping"), "loading the skill must connect its server and publish its tools")
    return response(10 + step, toolCall("ping-triage", "triage_ping", { workspace: gateWorkspace }), "tool_calls")
  }
  assert.equal(step, 3)
  assert.match(result("ping-triage"), new RegExp(pong))
  return response(10 + step, { content: "OK WITH SKILL MCP" }, "stop")
}

export function scriptedProvider(root: string) {
  const stub = { origin: "https://dynamic-mcp-smoke.invalid", requests: 0, frontmatterRequests: 0, mode: "gate" as "gate" | "frontmatter", failure: undefined as unknown, respond }
  async function respond(input: RequestInfo | URL, init?: RequestInit) {
    try {
      const request = new Request(input, init)
      assert.equal(request.url, `${stub.origin}/v1/chat/completions`)
      assert.equal(request.method, "POST")
      assert.ok(request.headers.get("authorization") === `Bearer ${fixtureKey}`, "stub must receive only the fixed non-secret fixture key")
      const body: ProviderRequest = await request.json()
      assert.equal(body.model, "scripted")
      assert.equal(body.stream, true)
      const tools = body.tools ?? []
      const native = tools.filter((tool) => tool.type === "function")
      const names = native.map((tool) => tool.function.name)
      // Only current system instructions and tool definitions are authoritative;
      // historical assistant/tool text may legitimately quote an older catalog.
      const system = strings(body.messages.filter((message) => message.role === "system").map((message) => message.content)).join("\n")
      const result = (id: string) => JSON.stringify(body.messages.find((message) => message.role === "tool" && message.tool_call_id === id)?.content) ?? ""
      if (stub.mode === "frontmatter") return frontmatterTurn(root, body, ++stub.frontmatterRequests)
      const step = ++stub.requests
      assert.doesNotMatch(JSON.stringify(body), /SMOKE_UNRELATED_ARCHIVE_GUIDANCE/)
      assert.ok(names.includes("execute"), "normal Code Mode execute must stay available")
      assert.ok(names.includes("skill"), "the native skill tool must stay available")
      assert.ok(!names.includes("dynamic_mcp_how"), "gate mode must not publish an on-demand guidance tool")
      assert.doesNotMatch(system, /^- docs \(\d+ tools?/m, "an MCP server must never keep a Code Mode namespace row")
      if (step === 1) {
        assert.ok(!names.includes("docs_ping"), "a closed MCP tool must not reach the request")
        assert.ok(!JSON.stringify(body).includes(gateWorkspace), "closed MCP guidance must not be in the request")
        assert.match(system, /MCP server "docs" exposes/, "the generated skill must be discoverable")
        return response(step, toolCall("load", "skill", { id: docsSkill }), "tool_calls")
      }
      if (step === 2) {
        const loaded = result("load")
        assert.match(loaded, /Tool IDs: docs_ping/, "the loaded skill must name the native tool IDs")
        const workspace = /workspace=\\?"([a-z\d-]+)\\?"/.exec(loaded)?.[1]
        assert.equal(workspace, gateWorkspace, "the argument must come from the loaded skill's instructions")
        assert.ok(names.includes("docs_ping"), "loading the skill must publish that server's native tools")
        assert.match(system, new RegExp(gateWorkspace), "loaded guidance must be reinjected for the session")
        assert.equal(await readFile(join(root, "fixture.calls"), "utf8"), "0")
        return response(step, toolCall("ping", "docs_ping", { workspace }), "tool_calls")
      }
      assert.equal(step, 3)
      assert.match(result("ping"), new RegExp(pong))
      assert.equal(await readFile(join(root, "fixture.calls"), "utf8"), "1")
      return response(step, { content: "OK WITH GATE" }, "stop")
    } catch (error) {
      stub.failure ??= error
      throw error
    }
  }
  return stub
}

function response(step: number, delta: object, finish: "stop" | "tool_calls") {
  const chunk = (value: object) => `data: ${JSON.stringify({ id: `smoke-${step}`, object: "chat.completion.chunk", model: "scripted", choices: [{ index: 0, ...value }] })}\n\n`
  return new Response(chunk({ delta, finish_reason: null }) + chunk({ delta: {}, finish_reason: finish }) + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })
}

function toolCall(id: string, name: string, input: object) {
  return { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } }] }
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : []
}
