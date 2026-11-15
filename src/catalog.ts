import { Skill } from "@opencode/plugin"
import { describe } from "./core.ts"
import { marker, type Guidance } from "./lifecycle.ts"

export interface ManagedServer {
  id: string
  namespace: string
  tools: { id: string; name: string; description: string }[]
  guidance?: Guidance
}

export const nativeRouting = (name: string, server: ManagedServer) =>
  `Use native tools for ${name}, not execute. Tool IDs: ${server.tools.map((tool) => tool.id).join(", ")}.\nThe native routing above supersedes any injected Code Mode routing below.`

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
