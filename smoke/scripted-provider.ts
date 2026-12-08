// Deterministic OpenAI-compatible wire fixture, not an LLM or hook simulation.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

export const pong = "DYNAMIC_MCP_SMOKE_PONG"
export const fixtureKey = "opencode-dynamic-mcp-smoke-not-a-real-key"

export const howWorkspace = "eu-fixture-7bf2"
export const howGuidance = `The Europe workspace must be passed as workspace=\"${howWorkspace}\". Do not pass the display name.`

interface ProviderRequest {
  model: string
  stream: boolean
  tools?: { type: string; function: { name: string } }[]
  messages: { role: string; tool_call_id?: string; content: unknown }[]
}

export function scriptedProvider(root: string) {
  const stub = { origin: "https://dynamic-mcp-smoke.invalid", requests: 0, failure: undefined as unknown, respond }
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
      // Only current system instructions and tool definitions are authoritative;
      // historical assistant/tool text may legitimately quote an older catalog.
      const system = strings(body.messages.filter((message) => message.role === "system").map((message) => message.content)).join("\n")
      const step = ++stub.requests
      assert.doesNotMatch(JSON.stringify(body), /SMOKE_UNRELATED_ARCHIVE_GUIDANCE/)
      assert.ok(native.some((tool) => tool.function.name === "execute"), "normal Code Mode execute must stay available")
      assert.ok(!native.some((tool) => ["docs_ping", "dynamic_mcp_how"].includes(tool.function.name)))
      assert.doesNotMatch(system, new RegExp(howWorkspace), "guidance must not be injected into system context")
      if (step === 1) {
        assert.ok(!JSON.stringify(body).includes(howWorkspace))
        assert.match(system, /tools\.dynamic_mcp\.how/)
        return response(step, toolCall("discover", "execute", { code: 'return search({ query: "ping", namespace: "docs" })' }), "tool_calls")
      }
      const result = (id: string) => JSON.stringify(body.messages.find((message) => message.role === "tool" && message.tool_call_id === id)?.content) ?? ""
      if (step === 2) {
        assert.match(result("discover"), /tools(?:\.docs|\[.docs.\])\.ping/)
        assert.ok(!JSON.stringify(body).includes(howWorkspace), "normal search need not expose server instructions")
        return response(step, toolCall("guidance", "execute", { code: 'return await tools.dynamic_mcp.how({ server: "docs" })' }), "tool_calls")
      }
      if (step === 3) {
        const workspace = /workspace=\\?"([a-z\d-]+)\\?"/.exec(result("guidance"))?.[1]
        assert.equal(workspace, howWorkspace, "the next call's argument must come from the how result")
        assert.equal(await readFile(join(root, "fixture.calls"), "utf8"), "0")
        return response(step, toolCall("ping", "execute", { code: `return await tools.docs.ping({ workspace: ${JSON.stringify(workspace)} })` }), "tool_calls")
      }
      assert.equal(step, 4)
      assert.match(result("ping"), new RegExp(pong))
      return response(step, { content: "OK WITH HOW" }, "stop")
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

function toolCall(id: string, name: string, input: { code: string }) {
  return { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } }] }
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : []
}
