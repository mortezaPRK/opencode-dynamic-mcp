// Deterministic OpenAI-compatible wire fixture, not an LLM or hook simulation.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

const secret = "DYNAMIC_MCP_SMOKE_PRIVATE_GUIDANCE"
export const guidance = `${secret}: use ping for fixture documentation.`
export const pong = "DYNAMIC_MCP_SMOKE_PONG"
export const fixtureKey = "opencode-dynamic-mcp-smoke-not-a-real-key"

export function scriptedProvider(root) {
  const stub = { origin: "https://dynamic-mcp-smoke.invalid", skillID: undefined, requests: 0, failure: undefined }
  stub.respond = async (input, init) => {
    try {
      const request = new Request(input, init)
      assert.equal(request.url, `${stub.origin}/v1/chat/completions`)
      assert.equal(request.method, "POST")
      assert.ok(request.headers.get("authorization") === `Bearer ${fixtureKey}`, "stub must receive only the fixed non-secret fixture key")
      const body = await request.json()
      assert.equal(body.model, "scripted")
      assert.equal(body.stream, true)
      const step = ++stub.requests
      assert.ok(step <= 3, "unexpected extra model request (including retries or auxiliary generation)")
      const tools = body.tools ?? []
      const native = tools.filter((tool) => tool.type === "function")
      // Only current system instructions and tool definitions are authoritative;
      // historical assistant/tool text may legitimately quote an older catalog.
      const system = strings(body.messages.filter((message) => message.role === "system").map((message) => message.content)).join("\n")
      const catalog = [system, ...strings(tools)].join("\n")
      assert.ok(!/\btools\s*(?:\.\s*docs\b|\[\s*["']docs["']\s*\])/.test(catalog)
        && !/\bnamespace\s*(?::\s*)?docs(?=\s|\{|$)/i.test(catalog)
        && !/^\s*[-*]\s+docs\s+\(\s*\d+\s+tools?\b[^)\r\n]*\)/m.test(catalog), "fixture must never leak through the Code Mode catalog")
      const calls = await readFile(join(root, "fixture.calls"), "utf8")
      let delta
      let finish
      if (step === 1) {
        assert.equal(typeof stub.skillID, "string")
        // This fresh request has a fixed prompt, so neither sentinel is legitimate
        // anywhere in the serialized body, including user/developer messages.
        const payload = JSON.stringify(body)
        assert.ok(!payload.includes(secret), "closed provider payload must not contain MCP instructions")
        assert.ok(!native.some((tool) => tool.function.name === "docs_ping"), "closed provider payload must not expose the fixture schema")
        assert.ok(!payload.includes("SMOKE_PING_SCHEMA"), "closed schema must be absent, not merely renamed")
        assert.ok(native.some((tool) => tool.function.name === "skill"), "native skill tool must be available")
        assert.equal(calls, "0", "fixture must not execute before skill loading")
        delta = toolCall("smoke-skill", "skill", { id: stub.skillID })
        finish = "tool_calls"
      } else {
        assert.ok(system.includes(guidance), "activated guidance must reach the actual provider system payload")
        assert.equal(native.filter((tool) => tool.function.name === "docs_ping").length, 1, "activated native schema must appear exactly once")
        assert.equal(native.find((tool) => tool.function.name === "docs_ping").function.parameters.properties.probe.description, "SMOKE_PING_SCHEMA")
        if (step === 2) {
          const loaded = body.messages.find((message) => message.role === "tool" && message.tool_call_id === "smoke-skill")
          const content = JSON.stringify(loaded?.content)
          assert.ok(content?.includes(`[opencode-dynamic-mcp-revision:${stub.skillID}:`) && content.includes(guidance), "native skill tool must complete successfully with current marker before ping")
          assert.equal(calls, "0", "successful skill loading must precede fixture execution")
          delta = toolCall("smoke-ping", "docs_ping", {})
          finish = "tool_calls"
        } else {
          const result = body.messages.find((message) => message.role === "tool" && message.tool_call_id === "smoke-ping")
          assert.ok(JSON.stringify(result?.content)?.includes(pong), "provider must receive the real fixture result, not a wrapper error")
          assert.equal(calls, "1", "exactly one real MCP tools/call must execute")
          delta = { content: "OK" }
          finish = "stop"
        }
      }
      const chunk = (value) => `data: ${JSON.stringify({ id: `smoke-${step}`, object: "chat.completion.chunk", model: "scripted", choices: [{ index: 0, ...value }] })}\n\n`
      return new Response(chunk({ delta, finish_reason: null }) + chunk({ delta: {}, finish_reason: finish }) + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    } catch (error) {
      stub.failure ??= error
      throw error
    }
  }
  return stub
}

function toolCall(id, name, input) {
  return { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } }] }
}

function strings(value) {
  if (typeof value === "string") return [value]
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : []
}
