import { Plugin, Skill } from "@opencode/plugin"
import { Tool } from "@opencode/schema/tool"
import { Activation, describe, revision, serverNamespace, skillId } from "./core.ts"
import { parseInstructions, reconstructInstructions } from "./instructions.ts"
import { matchesSnapshot } from "./skill-proof.ts"
import { joinTextParts, stripTextParts } from "./request-text.ts"
import type { SessionContext, SessionRequest } from "@opencode/plugin/promise/session"

interface Guidance {
  body: string
  revision: string
}

interface Server {
  id: string
  namespace: string
  connected: boolean
  tools: { id: string; name: string; description: string }[]
  guidance?: Guidance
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
const resourceHelper = (id: string) => id === "opencode_list_mcp_resources" || id === "opencode_read_mcp_resource"
const getExpectedSkillContent = (name: string, guidance: Guidance, toolIDs: readonly string[]) =>
  `${marker(name, guidance.revision)}\nUse native tools for ${name}, not execute. Tool IDs: ${[...toolIDs].sort().join(", ")}.\nThe native routing above supersedes any injected Code Mode routing below.\n\n${guidance.body}`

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
    const configured = new Set<string>()
    const servers = new Map<string, Server>()
    registrations.push(await ctx.mcp.transform((editor) => {
      configured.clear()
      const namespaces = new Set<string>()
      const ids = new Set<string>()
      for (const [name, config] of editor.list()) {
        configured.add(name)
        const namespace = serverNamespace(name)
        if (namespaces.has(namespace)) throw new Error(`MCP namespace collision: ${namespace}`)
        namespaces.add(namespace)
        const id = skillId(name)
        if (ids.has(id)) throw new Error(`Skill collision: ${id}`)
        ids.add(id)
        if (!servers.has(name)) servers.set(name, { id, namespace, connected: false, tools: [] })
        // Late connections must produce native tools before Code Mode builds
        // its inventory, including servers that are currently disabled/pending.
        if (config.codemode !== false) editor.update(name, (draft) => { draft.codemode = false })
      }
    }))
    const sessions = new Map<string, {
      activation: Activation
      guidance: Map<string, Guidance>
      eligible: Set<string>
      known: boolean
      recognized: Set<string>
      expected: Map<string, string>
    }>()
    const state = (id: string) => {
      let session = sessions.get(id)
      if (!session) {
        session = { activation: new Activation(), guidance: new Map(), eligible: new Set(), known: false, recognized: new Set(), expected: new Map() }
        sessions.set(id, session)
      }
      return session
    }
    const allowed = (id: string, name: string) => {
      const session = state(id)
      const guidance = session.guidance.get(name)
      return !!guidance && session.known && session.eligible.has(name)
        && !!servers.get(name)?.connected && !!servers.get(name)?.tools.length
        && session.activation.allows(name, guidance.revision)
    }
    const deny = (name: string): never => {
      throw new Tool.Error({ message: `Load skill ${skillId(name)} successfully with current instructions before using ${name}.` })
    }
    const refreshConnections = async () => {
      const connected = new Set((await ctx.mcp.list()).data
        .filter((server) => server.status.status === "connected").map((server) => server.name))
      for (const [name, server] of servers) {
        // Runtime status is authoritative even when persisted config says disabled.
        server.connected = configured.has(name) && connected.has(name)
        if (!server.connected) for (const session of sessions.values()) session.eligible.delete(name)
      }
    }
    const guardResources = async (sessionID: string, input: unknown) => {
      await refreshConnections()
      const scope = field(input, "server")
      // An omitted (or invalid) scope can reach every currently connected server.
      const targets = typeof scope === "string" && scope ? [scope]
        : [...servers].filter(([, server]) => server.connected).map(([name]) => name)
      for (const name of targets) if (servers.has(name) && !allowed(sessionID, name)) deny(name)
    }
    await refreshConnections()
    // Native V2 MCP producers assert permission internally before any RPC.
    // This deny-only gate also protects executors captured from later producers,
    // independently of transform order. Configured host denies bypass hooks;
    // allowed/ask decisions are never upgraded here.
    registrations.push(await ctx.permission.hook("evaluate", async (event) => {
      if (event.effect === "deny" || event.source?.type !== "tool") return
      await refreshConnections()
      let targets: string[]
      if (event.action === "opencode_list_mcp_resources") {
        targets = event.resources.filter((name) => servers.has(name))
      } else if (event.action === "opencode_read_mcp_resource") {
        const name = field(event.metadata, "server")
        targets = typeof name === "string" ? [name] : []
      } else {
        // Ambiguous namespace prefixes are deliberately deny-only: permission
        // actions cannot disambiguate colliding effective names in old snapshots.
        targets = [...servers].filter(([, server]) => event.action.startsWith(`${server.namespace}_`)).map(([name]) => name)
        if (targets.length > 1) {
          event.effect = "deny"
          event.message = "Cannot determine a unique MCP server for this permission action."
          return
        }
      }
      const closed = targets.find((name) => servers.has(name) && !allowed(event.sessionID, name))
      if (closed) {
        event.effect = "deny"
        event.message = `Load skill ${skillId(closed)} successfully with current instructions before using ${closed}.`
      }
    }))
    const ownership = new Map<string, string>()
    const owner = (namespace: string | undefined) => [...servers].find(([name, server]) =>
      configured.has(name) && server.namespace === namespace)
      ?? [...servers].find(([, server]) => server.namespace === namespace)
    type Executor = Awaited<ReturnType<Plugin.Context["tool"]["list"]>>[number]["execute"]
    const originals = new WeakMap<Executor, Executor>()
    const nativeTransform: Parameters<Plugin.Context["tool"]["transform"]>[0] = (editor) => {
      for (const tool of editor.list()) {
        if (tool.id === "skill") {
          editor.update(tool.id, (draft) => {
            const execute = originals.get(draft.execute) ?? draft.execute
            draft.execute = async (input, context) => {
              const entry = [...servers].find(([, server]) => server.id === field(input, "id"))
              if (!entry) return execute(input, context)
              const [name, server] = entry
              await refreshConnections()
              const session = state(context.sessionID)
              const start = session.guidance.get(name)?.revision
              const expected = session.expected.get(name)
              if (!start || !expected || !session.known || !session.eligible.has(name) || !server.connected || !server.tools.length) {
                throw new Tool.Error({ message: `MCP ${name} is still initializing for this session. Retry after an authoritative context update; this is not an empty capability.` })
              }
              // V2.3.0's native skill executor only checks permission, prepares
              // files/content, and returns; it publishes no session messages.
              // Validate before returning its result, without rewriting proof
              // or bypassing the original loader and permission checks.
              const result = await execute(input, context)
              await refreshConnections()
              if (!session.known || !session.eligible.has(name) || session.guidance.get(name)?.revision !== start
                || session.expected.get(name) !== expected || !server.connected || !server.tools.length
                || !matchesSnapshot(text(result.content), server.id, start, expected)) {
                throw new Tool.Error({ message: `Skill ${server.id} no longer matches this session's instructions. Retry after a fresh authoritative context update; no skill content was loaded.` })
              }
              return result
            }
            originals.set(draft.execute, execute)
          })
          continue
        }
        if (resourceHelper(tool.id)) {
          editor.update(tool.id, (draft) => {
            const execute = originals.get(draft.execute) ?? draft.execute
            draft.execute = async (input, context) => {
              await guardResources(context.sessionID, input)
              return execute(input, context)
            }
            originals.set(draft.execute, execute)
          })
          continue
        }
        const entry = owner(tool.options?.namespace)
        if (!entry) continue
        const [name] = entry
        editor.update(tool.id, (draft) => {
          // Keep unrelated and future host options, including pinned, verbatim.
          draft.options = { ...draft.options, codemode: false } as typeof draft.options
          const execute = originals.get(draft.execute) ?? draft.execute
          draft.execute = async (input, context) => {
            await refreshConnections()
            if (!allowed(context.sessionID, name)) deny(name)
            return execute(input, context)
          }
          originals.set(draft.execute, execute)
        })
      }
    }
    let toolRegistration = await ctx.tool.transform(nativeTransform)
    const collectCatalog = (tools: Awaited<ReturnType<Plugin.Context["tool"]["list"]>>) => {
      ownership.clear()
      for (const server of servers.values()) server.tools = []
      for (const tool of tools) {
        if (resourceHelper(tool.id)) continue
        const entry = owner(tool.options?.namespace)
        if (!entry) continue
        const [name, server] = entry
        ownership.set(tool.id, name)
        server.tools.push({ id: tool.id, name: tool.name, description: tool.description })
      }
      return JSON.stringify([...servers].filter(([, server]) => server.connected)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([name, server]) => [name, [...server.tools].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)]))
    }
    let catalog = collectCatalog(await ctx.tool.list())
    registrations.push(await ctx.skill.transform((editor) => {
      for (const [name, server] of servers) {
        if (!server.connected) continue
        if (editor.get(server.id)) throw new Error(`Skill collision: ${server.id}`)
        const guidance = server.guidance
        const pending = !server.tools.length || !guidance
        editor.add({
          id: Skill.ID.make(server.id), name: Skill.Name.make(`${name} MCP`),
          description: describe(name, server.tools), autoinvoke: true,
          path: Skill.Info.fields.path.make(`skill://opencode-dynamic-mcp/${server.id}`),
          content: pending
            ? `MCP ${name} is still initializing. This is NOT an empty capability declaration and does NOT activate tools. Retry this skill after the next authoritative context update; do not guess tool names.`
            : getExpectedSkillContent(name, guidance, server.tools.map((tool) => tool.id)),
        })
      }
    }))
    await ctx.skill.list()

    let refreshing: Promise<void> | undefined
    const refreshCatalog = () => {
      if (!refreshing) refreshing = (async () => {
        await refreshConnections()
        // MCP catalog producers may append transforms after ours. Replay the
        // guards last, without comparing Promise API executor identities.
        const previous = toolRegistration
        toolRegistration = await ctx.tool.transform(nativeTransform)
        await previous.dispose()
        const next = collectCatalog(await ctx.tool.list())
        if (next !== catalog) {
          catalog = next
          await ctx.skill.reload()
        }
      })().finally(() => { refreshing = undefined })
      return refreshing
    }

    registrations.push(await ctx.tool.hook("execute.before", async (event) => {
      await refreshConnections()
      if (event.tool === "skill") {
        const entry = [...servers].find(([, server]) => server.id === field(event.input, "id"))
        if (entry) {
          const [name, server] = entry
          const session = state(event.sessionID)
          if (!server.connected || !server.tools.length || !session.known || !session.eligible.has(name)) {
            throw new Tool.Error({ message: `MCP ${name} is still initializing for this session. Retry after an authoritative context update; this is not an empty capability.` })
          }
        }
      }
      const name = ownership.get(event.tool)
      if (name && !allowed(event.sessionID, name)) deny(name)
      if (resourceHelper(event.tool)) await guardResources(event.sessionID, event.input)
    }))
    registrations.push(await ctx.tool.hook("execute.after", (event) => {
      if (event.tool !== "skill" || event.status !== "completed") return
      const entry = [...servers].find(([, server]) => server.id === field(event.input, "id"))
      if (!entry) return
      const [name, server] = entry
      const session = state(event.sessionID)
      const guidance = session.guidance.get(name)
      if (!session.known || !session.eligible.has(name) || !server.connected || !server.tools.length || !guidance) return
      const expected = session.expected.get(name)
      if (expected && matchesSnapshot(text(event.result.content), server.id, guidance.revision, expected)) {
        session.activation.open(name, guidance.revision)
      }
    }))
    const rewrite = async (event: SessionRequest & { tools?: SessionContext["tools"] }, primary: boolean) => {
      const session = state(event.sessionID)
      // Revoke request authority before validation: a rejected request must not
      // leave an older executable snapshot authorized by the previous request.
      if (primary) {
        session.known = false
        session.eligible = new Set()
        await refreshCatalog()
      }
      // Use the ORIGINAL request inventory before hiding closed tools. Missing
      // tools reflect this request's permissions, not global server removal.
      const eligible = event.tools ? new Set([...ownership].filter(([id, name]) =>
        Object.hasOwn(event.tools!, id) && servers.get(name)?.connected).map(([, name]) => name)) : new Set(session.eligible)
      const inventories = event.system.map((part) => field(field(part.metadata, "experimental"), "instructions"))
        .filter((inventory) => inventory !== undefined)
      const updates = event.messages.filter((message) => message.role === "system"
        && message.metadata?.notice === "instructions")
        .map((message) => joinTextParts(message.content))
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
      const system = stripTextParts(event.system, recognized)
      const messages = event.messages.map((message) => message.role !== "system" ? message : {
        ...message,
        content: stripTextParts(message.content, recognized),
      })
      if (primary) {
        session.recognized = recognized
        session.known = snapshot.status === "known"
      }
      let changed = false
      if (primary && snapshot.status === "known") {
        session.eligible = eligible
        for (const name of eligible) {
          const body = snapshot.servers.get(name) ?? ""
          const guidance = { body, revision: revision(body) }
          session.guidance.set(name, guidance)
          const server = servers.get(name)!
          session.expected.set(name, getExpectedSkillContent(name, guidance, server.tools.map((tool) => tool.id)))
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
      if (event.tools) for (const [id, name] of ownership) if (!eligible.has(name) || !allowed(event.sessionID, name)) delete event.tools[id]
      const active = [...eligible].filter((name) => allowed(event.sessionID, name))
      if (active.length) event.system.push({ type: "text", text: active.map((name) =>
        `<loaded_mcp_skill name="${skillId(name)}">\n${session.guidance.get(name)!.body}\n</loaded_mcp_skill>`).join("\n") })
    }
    registrations.push(await ctx.session.hook("context", (event) => rewrite(event, true)))
    registrations.push(await ctx.session.hook("generate", (event) => rewrite(event, false)))
    registrations.push(await ctx.session.hook("compaction", (event) => rewrite(event, false)))
    registrations.push(await ctx.session.hook("title", (event) => rewrite(event, false)))
    return async () => {
      await refreshing
      await toolRegistration.dispose()
      for (const registration of registrations.reverse()) await registration.dispose()
    }
  },
})
