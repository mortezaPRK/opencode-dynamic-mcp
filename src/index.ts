import { Plugin } from "@opencode/plugin"
import { Tool } from "@opencode/schema/tool"
import { revision, serverNamespace, skillId } from "./core.ts"
import { marker, persistence, restoreHistory, type Guidance, type SessionState } from "./lifecycle.ts"
import type { SessionRequest, SessionContext } from "@opencode/plugin/promise/session"
import { field, prepareInstructions, text } from "./requests.ts"
import { generatedSkill, nativeRouting, type ManagedServer } from "./catalog.ts"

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
      throw new Error(`opencode-dynamic-mcp requires stable OpenCode 2.x >=2.3.0; cannot verify instruction safety for version ${JSON.stringify(version)}.`)
    }
    const registrations: { dispose(): Promise<void> }[] = []
    const durable = persistence(ctx.storage)
    let disposed = false
    let eventsHealthy = true
    const deleted = new Set<string>()
    try {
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
    const servers = new Map<string, ManagedServer>()
    const sessions = new Map<string, SessionState>()
    const loads = new Map<string, Promise<SessionState>>()
    const contexts = new Map<string, Promise<void>>()
    const skillNames = new Map<string, string>()
    const state = (id: string): Promise<SessionState> => {
      let load = loads.get(id)
      if (!load) {
        load = durable.activation(id).then((activation) => {
          const session = { activation, guidance: new Map<string, Guidance>(), eligible: new Set<string>(), known: false, recognized: new Set<string>() }
          if (!deleted.has(id) && !disposed) sessions.set(id, session)
          return session
        })
        loads.set(id, load)
      }
      return load
    }
    const allowed = (id: string, name: string) => {
      const session = sessions.get(id)
      if (!session || deleted.has(id) || disposed || !eventsHealthy) return false
      const guidance = session.guidance.get(name)
      return !!guidance && session.known && session.eligible.has(name)
        && !!servers.get(name)?.tools.length && session.activation.allows(name, guidance.revision)
    }
    // Serialize discovery as well: context hooks and MCP events can race each other.
    let refreshing = Promise.resolve()
    const renderedSkills = new Map<string, { path: string; content: string }>()
    const validateSkills = async () => {
      const skills = (await ctx.skill.list()).data
      for (const server of servers.values()) {
        const expected = renderedSkills.get(server.id)
        const matches = skills.filter((skill) => skill.id === server.id)
        if (!expected || matches.length !== 1 || matches[0]!.path !== expected.path || matches[0]!.content !== expected.content)
          throw new Error(`Skill collision: ${server.id}`)
      }
    }
    let skillsRegistered = false
    const refresh = () => {
      const next = refreshing.catch(() => {}).then(async () => {
        if (disposed) return
        const previousCatalog = JSON.stringify([...servers].map(([name, server]) => [name, server.tools]))
        const inventory = (await ctx.mcp.list()).data
        // Later config transforms may introduce names our earlier transform did
        // not see. Final status is the public authority for those names.
        for (const server of inventory) if (!configured.has(server.name)) {
          configured.add(server.name)
          if (server.status.status !== "disabled") enabled.add(server.name)
        }
        const namespaces = new Set<string>()
        for (const { name } of inventory) if (enabled.has(name)) {
          const namespace = serverNamespace(name)
          if (namespaces.has(namespace)) throw new Error(`MCP namespace collision: ${namespace}`)
          namespaces.add(namespace)
        }
        const connected = inventory.filter((server) =>
          enabled.has(server.name) && server.status.status === "connected")
        const current = new Set(connected.map((server) => server.name))
        const ids = new Set<string>()
        for (const name of current) {
          const id = skillId(name)
          if (ids.has(id)) throw new Error(`Skill collision: ${id}`)
          ids.add(id)
        }
        let changed = false
        for (const name of servers.keys()) if (!current.has(name)) { servers.delete(name); changed = true }
        for (const name of current) if (!servers.has(name)) {
          servers.set(name, { id: skillId(name), namespace: serverNamespace(name), tools: [], guidance: await durable.guidance(name) })
          changed = true
        }
        skillNames.clear()
        for (const [name, server] of servers) skillNames.set(server.id, name)
        if (changed) {
          await ctx.tool.reload()
          await ctx.skill.reload()
        }
        // A late MCP transform can overwrite native options after our transform.
        // Re-register at the end only when the final inventory actually needs it.
        const tools = await ctx.tool.list()
        const managedNamespaces = new Set([...servers.values()].map((server) => server.namespace))
        if (tools.some((tool) => managedNamespaces.has(tool.options?.namespace ?? "")
          && (tool.options?.codemode !== false || !guards.has(tool.execute)))) {
          await nativeRegistration.dispose()
          nativeRegistration = await ctx.tool.transform(nativeTransform)
          await ctx.tool.list()
        }
        if (previousCatalog !== JSON.stringify([...servers].map(([name, server]) => [name, server.tools]))) await ctx.skill.reload()
        if (skillsRegistered) await validateSkills()
      }).catch((error: unknown) => {
        for (const session of sessions.values()) session.known = false
        throw error
      })
      refreshing = next
      return next
    }
    const deny = (name: string): never => {
      throw new Tool.Error({ message: `Load skill ${skillId(name)} successfully with current instructions before using ${name}.` })
    }
    const ownership = new Map<string, string>()
    const executors = new Map<string, object>()
    const guards = new WeakMap<object, string>()
    const nativeTransform: Parameters<typeof ctx.tool.transform>[0] = (editor) => {
      ownership.clear()
      executors.clear()
      for (const server of servers.values()) server.tools = []
      const namespaces = new Map([...servers].map(([name, server]) => [server.namespace, name]))
      for (const tool of editor.list()) {
        const name = namespaces.get(tool.options?.namespace ?? "")
        if (!name) continue
        const server = servers.get(name)!
        ownership.set(tool.id, name)
        server.tools.push({ id: tool.id, name: tool.name, description: tool.description })
        editor.update(tool.id, (draft) => {
          // Keep unrelated and future host options, including pinned, verbatim.
          draft.options = { ...draft.options, codemode: false } as typeof draft.options
          if (guards.get(draft.execute) === name) {
            executors.set(tool.id, draft.execute)
            return
          }
          const execute = draft.execute
          const guarded: typeof draft.execute = async (input, context) => {
            if (executors.get(tool.id) !== guarded || ownership.get(tool.id) !== name || !allowed(context.sessionID, name)) deny(name)
            return execute(input, context)
          }
          draft.execute = guarded
          executors.set(tool.id, guarded)
          guards.set(draft.execute, name)
        })
      }
    }
    let nativeRegistration = await ctx.tool.transform(nativeTransform)
    registrations.push({ dispose: () => nativeRegistration.dispose() })
    await refresh()
    registrations.push(await ctx.skill.transform((editor) => {
      renderedSkills.clear()
      for (const [name, server] of servers) {
        if (editor.get(server.id)) throw new Error(`Skill collision: ${server.id}`)
        const skill = generatedSkill(name, server)
        renderedSkills.set(server.id, skill)
        editor.add(skill)
      }
    }))
    skillsRegistered = true
    await validateSkills()

    registrations.push(await ctx.tool.hook("execute.before", async (event) => {
      await state(event.sessionID)
      if (event.tool === "skill") {
        const id = field(event.input, "id")
        const name = typeof id === "string" ? skillNames.get(id) : undefined
        if (name) {
          const server = servers.get(name)!
          const session = await state(event.sessionID)
          if (disposed || !eventsHealthy || deleted.has(event.sessionID) || !server.tools.length || !session.known || !session.eligible.has(name)) {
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
    const accept = (session: SessionState, id: string, content: string) => {
      const name = skillNames.get(id)
      if (!name) return false
      const server = servers.get(name)!
      const guidance = session.guidance.get(name)
      if (!session.known || !session.eligible.has(name) || !server.tools.length || !guidance
        || !content.includes(marker(name, guidance.revision)) || session.activation.allows(name, guidance.revision)) return false
      session.activation.open(name, guidance.revision)
      return true
    }
    registrations.push(await ctx.tool.hook("execute.after", async (event) => {
      if (event.tool !== "skill" || event.status !== "completed") return
      const id = field(event.input, "id")
      const session = await state(event.sessionID)
      if (!deleted.has(event.sessionID) && typeof id === "string" && accept(session, id, text(event.result.content)))
        await durable.saveActivation(event.sessionID, session.activation)
    }))
    const context = async (event: SessionContext) => {
      if (disposed) throw new Error("opencode-dynamic-mcp has been disposed")
      const session = await state(event.sessionID)
      session.known = false
      session.eligible = new Set()
      await refresh()
      // Use the ORIGINAL request inventory before hiding closed tools. Missing
      // tools reflect this request's permissions, not global server removal.
      const eligible = new Set([...ownership].filter(([id]) => Object.hasOwn(event.tools, id)).map(([, name]) => name))
      const prepared = prepareInstructions(event, new Set([...configured, ...session.recognized]))
      const { snapshot } = prepared
      session.recognized = prepared.recognized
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
            await durable.saveGuidance(name, guidance)
            changed = true
          }
        }
      }
      if (changed) {
        await ctx.skill.reload()
        await validateSkills()
      }
      if (!deleted.has(event.sessionID) && session.known
        && await restoreHistory(ctx, event.sessionID, (id, content) => accept(session, id, content))
        && !deleted.has(event.sessionID))
        await durable.saveActivation(event.sessionID, session.activation)
      event.system = prepared.system
      event.messages = prepared.messages
      suppress(event, session)
    }
    registrations.push(await ctx.session.hook("context", (event) => {
      const pending = (contexts.get(event.sessionID) ?? Promise.resolve()).catch(() => {}).then(() => context(event))
        .catch((error: unknown) => {
          const session = sessions.get(event.sessionID)
          if (session) session.known = false
          throw error
        })
      contexts.set(event.sessionID, pending)
      void pending.finally(() => {
        if (contexts.get(event.sessionID) === pending) contexts.delete(event.sessionID)
      }).catch(() => {})
      return pending
    }))
    const suppress = (event: SessionRequest | SessionContext, session: SessionState) => {
      if ("tools" in event) for (const [id, name] of ownership) if (!allowed(event.sessionID, name)) delete event.tools[id]
      const active = [...session.eligible].filter((name) => allowed(event.sessionID, name)
        && (!("tools" in event) || servers.get(name)!.tools.some((tool) => Object.hasOwn(event.tools, tool.id))))
      if (active.length) event.system.push({ type: "text", text: active.map((name) =>
        `<loaded_mcp_skill name="${skillId(name)}">\n${nativeRouting(name, servers.get(name)!)}\n\n${session.guidance.get(name)!.body}\n</loaded_mcp_skill>`).join("\n") })
    }
    for (const hook of ["compaction", "generate", "title"] as const) {
      registrations.push(await ctx.session.hook(hook, async (event) => {
        if (disposed) throw new Error("opencode-dynamic-mcp has been disposed")
        const session = await state(event.sessionID)
        try {
          await refresh()
          const prepared = prepareInstructions(event, new Set([...configured, ...session.recognized]))
          event.system = prepared.system
          event.messages = prepared.messages
          suppress(event, session)
        } catch (error) {
          session.known = false
          throw error
        }
      }))
    }
    const controller = new AbortController()
    const events = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted", "session.skill.activated", "mcp.status.changed", "config.updated"], signal: controller.signal })) {
        if (disposed) break
        if (event.type === "session.deleted") {
          const id = event.data.sessionID
          deleted.add(id)
          sessions.delete(id)
          loads.delete(id)
          await durable.removeSession(id)
        } else if (event.type === "session.skill.activated") {
          const { sessionID, id, text } = event.data
          const session = await state(sessionID)
          if (!deleted.has(sessionID) && accept(session, id, text)) await durable.saveActivation(sessionID, session.activation)
        } else await refresh()
      }
    })()
    // Always observe stream failures; disposal also awaits the consumer.
    void events.catch(() => {
      eventsHealthy = false
      for (const session of sessions.values()) session.known = false
    })
    registrations.push({ dispose: async () => { controller.abort(); await events.catch(() => {}) } })
    return async () => {
      disposed = true
      controller.abort()
      await events.catch(() => {})
      await Promise.allSettled(contexts.values())
      await refreshing.catch(() => {})
      for (const registration of registrations.reverse()) await registration.dispose()
      await durable.flush()
      sessions.clear()
      loads.clear()
    }
    } catch (error) {
      disposed = true
      for (const registration of registrations.reverse()) await registration.dispose()
      throw error
    }
  },
})
