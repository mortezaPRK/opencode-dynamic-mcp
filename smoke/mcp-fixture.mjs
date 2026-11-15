// Dependency-free local stdio MCP server. Not under test/: no default discovery.
import { writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [pidFile, stoppedFile] = process.argv.slice(2)
writeFileSync(pidFile, String(process.pid))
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
  const result = {
    initialize: {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "dynamic-mcp-smoke", version: "1.0.0" },
      instructions: "Fixture guidance: use lookup for local documentation.",
    },
    "tools/list": { tools: [{
      name: "lookup", description: "Look up fixture documentation",
      inputSchema: { type: "object", properties: {} },
    }] },
    "resources/list": { resources: [] },
    "resources/templates/list": { resourceTemplates: [] },
    "prompts/list": { prompts: [] },
    ping: {},
  }[request.method]
  // No tool execution or model generation is needed by this smoke test.
  const response = result === undefined
    ? { error: { code: -32601, message: `Unexpected fixture method: ${request.method}` } }
    : { result }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response })}\n`)
})
