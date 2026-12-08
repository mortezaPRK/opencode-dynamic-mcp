import { Skill } from "@opencode/plugin"
import { describe, revision } from "./core.ts"
import { marker, type Guidance } from "./lifecycle.ts"

export interface ManagedServer {
  id: string
  namespace: string
  tools: { id: string; name: string; description: string }[]
  guidance?: Guidance
  /** Producer definition at our transform boundary, not final display metadata
   * or a purported MCP connection epoch. Later overlays cannot rebind guards.
   */
  producerSignature: string
  producerGeneration: number
}

interface CatalogTool {
  id: string
  name: string
  description: string
  input: unknown
  output?: unknown
  freeform?: unknown
  /** 2.4 replaced the boolean with a descriptor object; both only signal native routing here. */
  options?: {
    namespace?: string
    codemode?: boolean | {
      readonly pinned?: boolean
      readonly description?: string
      readonly input?: unknown
      readonly output?: unknown
      readonly idempotent?: boolean
    }
  }
}

/** MCP metadata is JSON. Ignore executors: the Promise adapter rewraps every read. */
export function toolSignature(tool: CatalogTool): string {
  return revision(JSON.stringify({
    id: tool.id, name: tool.name, description: tool.description,
    input: tool.input, output: tool.output, freeform: tool.freeform,
    options: { ...tool.options, codemode: false },
  }, (_key, value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : value))
}

export const catalogSignature = (tools: readonly CatalogTool[]) =>
  revision(JSON.stringify(tools.map((tool) => [tool.id, toolSignature(tool)] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)))

export const nativeRouting = (name: string, server: ManagedServer) =>
  `Use native tools for ${name}, not execute. Tool IDs: ${server.tools.map((tool) => tool.id).sort().join(", ")}.\nThe native routing above supersedes any injected Code Mode routing below.`

export function generatedSkill(name: string, server: ManagedServer) {
  const guidance = server.guidance
  return {
    id: Skill.ID.make(server.id), name: Skill.Name.make(`${name} MCP`),
    description: describe(name, server.tools), autoinvoke: true,
    path: Skill.Info.fields.path.make(`skill://opencode-dynamic-mcp/${server.id}`),
    content: !server.tools.length || !guidance
      ? `MCP ${name} is still initializing. This is NOT an empty capability declaration and does NOT activate tools. Retry this skill after the next authoritative context update; do not guess tool names.`
      : `${marker(name, guidance.revision)}\n${nativeRouting(name, server)}\n\n${guidance.body}`,
  }
}
