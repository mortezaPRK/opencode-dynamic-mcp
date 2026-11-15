import { Plugin, Skill } from "@opencode/plugin"
import { Tool } from "@opencode/schema/tool"
import { Activation, describe, revision, serverNamespace, skillId } from "./core.ts"
import { parseInstructions, reconstructInstructions } from "./instructions.ts"

interface Guidance {
  body: string
  revision: string
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function field(value: unknown, key: string): unknown {
  return record(value) ? value[key] : undefined
}

function text(value: unknown): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  return value.filter((part) => field(part, "type") === "text")
    .map((part) => field(part, "text")).filter((part) => typeof part === "string").join("\n")
}

const marker = (name: string, rev: string) => `[opencode-dynamic-mcp-revision:${skillId(name)}:${rev}]`

/** Initial adapter for the public OpenCode 2.3.0 contract. */
export default Plugin.define({
  id: "opencode-dynamic-mcp",
  async setup(ctx) {
    // Unknown/dev/prerelease versions are deliberately not treated as proof of
    // the epoch-filtered instruction-notice contract introduced in 2.3.0.
    const version = ctx.app?.version
    const stable = typeof version === "string"
      ? /^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
      : null
    if (!stable || Number(stable[1]) < 3) {
      throw new Error(`opencode-dynamic-mcp requires stable OpenCode 2.x >=2.3.0; received ${JSON.stringify(version)}.`)
    }
    const registrations: { dispose(): Promise<void> }[] = []
    const enabled = new Set<string>()
    const configured = new Set<string>()
    registrations.push(await ctx.mcp.transform((editor) => {
      enabled.clear()
      configured.clear()
      const namespaces = new Set<string>()
      for (const [name, config] of editor.list()) {
        configured.add(name)
        if (config.disabled) continue
        const namespace = serverNamespace(name)
        if (namespaces.has(namespace)) throw new Error(`MCP namespace collision: ${namespace}`)
        namespaces.add(namespace)
        enabled.add(name)
      }
    }))
    const connected = (await ctx.mcp.list()).data.filter((server) =>
      enabled.has(server.name) && server.status.status === "connected")
    const servers = new Map(connected.map(({ name }) => [name, {
      id: skillId(name), namespace: serverNamespace(name),
      tools: [] as { id: string; name: string; description: string }[],
      guidance: undefined as Guidance | undefined,
    }]))
    const ids = new Set<string>()
    for (const server of servers.values()) {
      if (ids.has(server.id)) throw new Error(`Skill collision: ${server.id}`)
      ids.add(server.id)
    }
    const sessions = new Map<string, {
      activation: Activation
      guidance: Map<string, Guidance>
      eligible: Set<string>
      known: boolean
      recognized: Set<string>
    }>()
    const state = (id: string) => {
      let session = sessions.get(id)
      if (!session) {
        session = { activation: new Activation(), guidance: new Map(), eligible: new Set(), known: false, recognized: new Set() }
        sessions.set(id, session)
      }
      return session
    }
    const allowed = (id: string, name: string) => {
      const session = state(id)
      const guidance = session.guidance.get(name)
      return !!guidance && session.known && session.eligible.has(name)
        && !!servers.get(name)?.tools.length && session.activation.allows(name, guidance.revision)
    }
    const deny = (name: string): never => {
      throw new Tool.Error({ message: `Load skill ${skillId(name)} successfully with current instructions before using ${name}.` })
    }
    const ownership = new Map<string, string>()
    registrations.push(await ctx.tool.transform((editor) => {
      ownership.clear()
      for (const server of servers.values()) server.tools = []
      for (const tool of editor.list()) {
        const entry = [...servers].find(([, server]) => server.namespace === tool.options?.namespace)
        if (!entry) continue
        const [name, server] = entry
        ownership.set(tool.id, name)
        server.tools.push({ id: tool.id, name: tool.name, description: tool.description })
        editor.update(tool.id, (draft) => {
          // Keep unrelated and future host options, including pinned, verbatim.
          draft.options = { ...draft.options, codemode: false } as typeof draft.options
          const execute = draft.execute
          draft.execute = async (input, context) => {
            if (!allowed(context.sessionID, name)) deny(name)
            return execute(input, context)
          }
        })
      }
    }))
    await ctx.tool.list()
    registrations.push(await ctx.skill.transform((editor) => {
      for (const [name, server] of servers) {
        if (editor.get(server.id)) throw new Error(`Skill collision: ${server.id}`)
        const guidance = server.guidance
        const pending = !server.tools.length || !guidance
        editor.add({
          id: Skill.ID.make(server.id), name: Skill.Name.make(`${name} MCP`),
          description: describe(name, server.tools), autoinvoke: true,
          path: Skill.Info.fields.path.make(`skill://opencode-dynamic-mcp/${server.id}`),
          content: pending
            ? `MCP ${name} is still initializing. This is NOT an empty capability declaration and does NOT activate tools. Retry this skill after the next authoritative context update; do not guess tool names.`
            : `${marker(name, guidance.revision)}\nUse native tools for ${name}, not execute. Tool IDs: ${server.tools.map((tool) => tool.id).join(", ")}.\nThe native routing above supersedes any injected Code Mode routing below.\n\n${guidance.body}`,
        })
      }
    }))
    await ctx.skill.list()

    registrations.push(await ctx.tool.hook("execute.before", (event) => {
      if (event.tool === "skill") {
        const entry = [...servers].find(([, server]) => server.id === field(event.input, "id"))
        if (entry) {
          const [name, server] = entry
          const session = state(event.sessionID)
          if (!server.tools.length || !session.known || !session.eligible.has(name)) {
            throw new Tool.Error({ message: `MCP ${name} is still initializing for this session. Retry after an authoritative context update; this is not an empty capability.` })
          }
        }
      }
      const name = ownership.get(event.tool)
      if (name && !allowed(event.sessionID, name)) deny(name)
      if (event.tool !== "opencode_list_mcp_resources" && event.tool !== "opencode_read_mcp_resource") return
      const scope = field(event.input, "server")
      // Omitted (or invalid) scope can reach every connected server, not just
      // the permission-filtered subset visible in the last model request.
      const targets = typeof scope === "string" && scope ? [scope] : [...servers.keys()]
      for (const target of targets) if (servers.has(target) && !allowed(event.sessionID, target)) deny(target)
    }))
    registrations.push(await ctx.tool.hook("execute.after", (event) => {
      if (event.tool !== "skill" || event.status !== "completed") return
      const entry = [...servers].find(([, server]) => server.id === field(event.input, "id"))
      if (!entry) return
      const [name, server] = entry
      const session = state(event.sessionID)
      const guidance = session.guidance.get(name)
      if (!session.known || !session.eligible.has(name) || !server.tools.length || !guidance) return
      if (text(event.result.content).includes(marker(name, guidance.revision))) {
        session.activation.open(name, guidance.revision)
      }
    }))
    registrations.push(await ctx.session.hook("context", async (event) => {
      const session = state(event.sessionID)
      // Revoke request authority before validation: a rejected request must not
      // leave an older executable snapshot authorized by the previous request.
      session.known = false
      session.eligible = new Set()
      // Use the ORIGINAL request inventory before hiding closed tools. Missing
      // tools reflect this request's permissions, not global server removal.
      const eligible = new Set([...ownership].filter(([id]) => Object.hasOwn(event.tools, id)).map(([, name]) => name))
      const inventories = event.system.map((part) => field(field(part.metadata, "experimental"), "instructions"))
        .filter((inventory) => inventory !== undefined)
      const updates = event.messages.filter((message) => message.role === "system"
        && message.metadata?.notice === "instructions")
        .map((message) => text(message.content))
      // Recognition is not authorization. Disabled, pending and historical
      // servers still need suppression, even when absent from request tools.
      const recognized = new Set([...configured, ...session.recognized])
      const parse = (value: string) => {
        const parsed = parseInstructions(value, recognized)
        if (parsed.status === "malformed") throw new Error("Malformed MCP instructions; refusing to dispatch this request.")
        return parsed
      }
      const discover = (source: string, notice: boolean) => {
        const parsed = parse(source)
        const candidates = new Set(recognized)
        for (const block of parsed.blocks) {
          // Reuse the parser's grammar to read otherwise-unrecognized bare
          // names. Only a native notice group below may establish them as MCP.
          const entries = block.kind === "wrapper" ? block.entries
            : parse(`<mcp_instructions>${source.slice(block.start, block.end)}</mcp_instructions>`).entries
          for (const entry of entries) {
            candidates.add(entry.name)
            if (block.kind === "wrapper") recognized.add(entry.name)
          }
        }
        if (!notice) return
        for (const block of parsed.blocks) {
          const evidence = reconstructInstructions([], [source.slice(0, block.end)], candidates)
          if (evidence.status === "known") for (const name of evidence.servers.keys()) recognized.add(name)
        }
      }
      for (const inventory of inventories) {
        if (!Array.isArray(inventory)) continue
        for (const entry of inventory) {
          if (field(entry, "key") !== "core/mcp-guidance") continue
          const source = field(entry, "text")
          if (typeof source === "string") discover(source, false)
        }
      }
      for (const update of updates) discover(update, true)
      const snapshot = reconstructInstructions(inventories.length === 1 ? inventories[0] : undefined, updates, recognized)
      // Prepare every policy edit before committing any edits or promoting
      // guidance. Never use the malformed parser sentinel as replacement text.
      const system = event.system.map((part) => ({ ...part, text: parse(part.text).stripped }))
      const messages = event.messages.map((message) => message.role !== "system" ? message : {
        ...message,
        content: message.content.map((part) => part.type !== "text" ? part : {
          ...part, text: parse(part.text).stripped,
        }),
      })
      session.recognized = recognized
      session.known = snapshot.status === "known"
      let changed = false
      if (snapshot.status === "known") {
        session.eligible = eligible
        for (const name of eligible) {
          const body = snapshot.servers.get(name) ?? ""
          const guidance = { body, revision: revision(body) }
          session.guidance.set(name, guidance)
          const server = servers.get(name)!
          if (server.guidance?.revision !== guidance.revision) {
            server.guidance = guidance
            changed = true
          }
        }
      }
      if (changed) await ctx.skill.reload()
      // Strip only trusted system text; user/assistant quotations are not evidence.
      event.system = system
      event.messages = messages
      for (const [id, name] of ownership) if (!allowed(event.sessionID, name)) delete event.tools[id]
      const active = [...eligible].filter((name) => allowed(event.sessionID, name))
      if (active.length) event.system.push({ type: "text", text: active.map((name) =>
        `<loaded_mcp_skill name="${skillId(name)}">\n${session.guidance.get(name)!.body}\n</loaded_mcp_skill>`).join("\n") })
    }))
    return async () => {
      for (const registration of registrations.reverse()) await registration.dispose()
    }
  },
})
