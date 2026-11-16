// Dependency-free local stdio MCP server. Not under test/: no default discovery.
import { writeFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { dirname, join } from "node:path"
import { guidance, pong } from "./scripted-provider.mjs"

const [pidFile, stoppedFile] = process.argv.slice(2)
const callsFile = join(dirname(pidFile), "fixture.calls")
let calls = 0
writeFileSync(pidFile, String(process.pid))
writeFileSync(callsFile, "0")
process.on("exit", () => writeFileSync(stoppedFile, "stopped"))
process.on("SIGTERM", () => process.exit(0))
process.on("SIGINT", () => process.exit(0))
// Last-resort bound even if the host fails to close its transport.
setTimeout(() => process.exit(1), 90_000).unref()
const lines = createInterface({ input: process.stdin })
lines.on("close", () => process.exit(0))
lines.on("line", (line) => {
  const request = JSON.parse(line)
  if (request.id === undefined) return
  let result = {
    initialize: {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "dynamic-mcp-smoke", version: "1.0.0" },
      instructions: guidance,
    },
    "tools/list": { tools: [{
      name: "ping", description: "Ping fixture documentation",
      inputSchema: { type: "object", properties: { probe: { type: "string", description: "SMOKE_PING_SCHEMA" } } },
    }] },
    "resources/list": { resources: [] },
    "resources/templates/list": { resourceTemplates: [] },
    "prompts/list": { prompts: [] },
    ping: {},
  }[request.method]
  if (request.method === "tools/call" && request.params?.name === "ping") {
    writeFileSync(callsFile, String(++calls))
    result = { content: [{ type: "text", text: pong }] }
  }
  const response = result === undefined
    ? { error: { code: -32601, message: `Unexpected fixture method: ${request.method}` } }
    : { result }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response })}\n`)
})
