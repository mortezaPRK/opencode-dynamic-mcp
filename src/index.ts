import { Plugin } from "@opencode/plugin"
import { Tool } from "@opencode/schema/tool"
import { revision, serverNamespace, skillId } from "./core.ts"
import { persistence, restoreHistory, type Guidance, type SessionState } from "./lifecycle.ts"
import type { SessionRequest, SessionContext } from "@opencode/plugin/promise/session"
import { field, prepareInstructions, text } from "./requests.ts"
import { catalogSignature, generatedSkill, nativeRouting, type ManagedServer } from "./catalog.ts"
import { matchesSnapshot, readOwnedRevision } from "./skill-proof.ts"
import { skillServers } from "./skill-servers.ts"
import { homedir } from "node:os"

const resourceHelper = (id: string) => id === "opencode_list_mcp_resources" || id === "opencode_read_mcp_resource"

/** Initial adapter for the public OpenCode 2.3.0 contract. */
export default Plugin.define({
  id: "opencode-dynamic-mcp",
  async setup(ctx) {
    // Unknown and prerelease versions are deliberately not treated as proof of
    // the epoch-filtered instruction-notice contract introduced in 2.3.0.
    // Dev builds (0.0.0-dev-N) track main, which already carries that contract.
    const version = ctx.app?.version
    const stable = typeof version === "string"
      ? /^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
      : null
    const dev = typeof version === "string" && /^0\.0\.0-dev-[1-9]\d*$/.test(version)
    if (!dev && (!stable || Number(stable[1]) < 3)) {
      throw new Error(`opencode-dynamic-mcp requires stable OpenCode 2.x >=2.3.0 or a 0.0.0-dev build; received ${JSON.stringify(version)}.`)
    }
    const registrations: { dispose(): Promise<void> }[] = []
    const durable = persistence(ctx.storage)
    let disposed = false
    let eventsHealthy = true
    const deleted = new Set<string>()
    try {
    const configured = new Set<string>()
    // MCP servers declared in global skills' frontmatter: registered disabled, connected when a skill loads.
    const idleMinutes = Number(ctx.options?.idleMinutes ?? 15)
    const skillMcp = skillServers(ctx, {
      env: process.env, home: homedir(),
      idleMs: Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes * 60_000 : 0,
      grants: { load: (id) => durable.grants(id), save: (id, skills) => durable.saveGrants(id, skills) },
    })
    await skillMcp.scan()
    const skillConnected = new Set<string>()
    const skillOwnership = new Map<string, string>()
    const skillGuidance = new Map<string, Map<string, string>>()
    const prepare = async (sessionID: string) => { await state(sessionID); await skillMcp.load(sessionID) }
    const openSkill = (sessionID: string, name: string) =>
      !deleted.has(sessionID) && !disposed && eventsHealthy && skillMcp.allows(sessionID, name)
    const skillDenial = (name: string) =>
      `MCP server ${name} is available only after loading skill ${skillMcp.ownersOf(name).join(" or ")}.`
    const denySkill = (name: string): never => { throw new Tool.Error({ message: skillDenial(name) }) }
    // One check for both kinds of server: managed (per-server skill) and skill-declared.
    const open = (sessionID: string, name: string) => skillMcp.owned(name) ? openSkill(sessionID, name) : allowed(sessionID, name)
    const denial = (name: string) => skillMcp.owned(name) ? skillDenial(name)
      : `Load skill ${skillId(name)} successfully with current instructions before using ${name}.`
    registrations.push(await ctx.mcp.transform((editor) => {
      skillMcp.apply(editor)
      for (const [name] of editor.list()) {
        configured.add(name)
        // The MCP producer propagates this option BEFORE Tool.snapshot().
        // Include pending/disabled servers, so a later connection is native too.
        editor.update(name, (server) => { server.codemode = false })
      }
    }))
    const servers = new Map<string, ManagedServer>()
    const sessions = new Map<string, SessionState>()
    const loads = new Map<string, Promise<SessionState>>()
    const contexts = new Map<string, Promise<void>>()
    const skillNames = new Map<string, string>()
    const ownedSkillName = (id: string) => skillNames.get(id)
      ?? [...configured].find((name) => skillId(name) === id)
    const invalidate = (name: string) => {
      for (const session of sessions.values()) {
        session.eligible.delete(name)
        session.guidance.delete(name)
      }
    }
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
        && !!servers.get(name)?.tools.length
        && session.activation.allows(name, guidance.revision)
    }
    const loadRevision = (id: string, name: string) => {
      const session = sessions.get(id)
      if (!session || deleted.has(id) || disposed || !eventsHealthy || !session.known
        || !session.eligible.has(name) || !servers.get(name)?.tools.length) return
      return session.guidance.get(name)?.revision
    }
    const expectedContent = (session: SessionState, name: string) => {
      const server = servers.get(name)
      const guidance = session.guidance.get(name)
      return server && guidance && server.tools.length
        ? generatedSkill(name, { ...server, guidance }).content : undefined
    }
    const initializing = (name: string): never => {
      throw new Tool.Error({ message: `MCP ${name} is still initializing for this session. Retry after an authoritative context update; this is not an empty capability.` })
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
        // Runtime connect() can override persisted disabled:true. Configuration
        // is recognition evidence only; final connected status owns gating.
        for (const server of inventory) configured.add(server.name)
        const connected = inventory.filter((server) => server.status.status === "connected" && !skillMcp.owned(server.name))
        skillConnected.clear()
        for (const server of inventory) if (server.status.status === "connected" && skillMcp.owned(server.name)) skillConnected.add(server.name)
        const namespaces = new Set<string>()
        for (const { name } of connected) {
          const namespace = serverNamespace(name)
          if (namespaces.has(namespace)) throw new Error(`MCP namespace collision: ${namespace}`)
          namespaces.add(namespace)
        }
        const current = new Set(connected.map((server) => server.name))
        const ids = new Set<string>()
        for (const name of current) {
          const id = skillId(name)
          if (ids.has(id)) throw new Error(`Skill collision: ${id}`)
          ids.add(id)
        }
        let changed = false
        for (const name of servers.keys()) if (!current.has(name)) {
          invalidate(name)
          servers.delete(name)
          changed = true
        }
        for (const name of current) if (!servers.has(name)) {
          servers.set(name, { id: skillId(name), namespace: serverNamespace(name), tools: [], guidance: await durable.guidance(name), producerSignature: "", producerGeneration: 0 })
          changed = true
        }
        skillNames.clear()
        for (const [name, server] of servers) skillNames.set(server.id, name)
        if (changed) {
          await ctx.tool.reload()
          await ctx.skill.reload()
        }
        const tools = await ctx.tool.list()
        // Final metadata owns the displayed skill catalog, not execution guard
        // generations. A supported later overlay may change description/schema.
        for (const [name, server] of servers) {
          const catalog = tools.filter((tool) => tool.id !== "skill" && !resourceHelper(tool.id)
            && tool.options?.namespace === server.namespace)
          server.tools = catalog.map(({ id, name, description }) => ({ id, name, description }))
          for (const tool of catalog) ownership.set(tool.id, name)
        }
        skillOwnership.clear()
        for (const name of skillConnected) for (const tool of tools) {
          if (tool.id !== "skill" && !resourceHelper(tool.id) && tool.options?.namespace === serverNamespace(name)) skillOwnership.set(tool.id, name)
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
    const guardResources = async (sessionID: string, input: unknown) => {
      await prepare(sessionID)
      await refresh()
      const scope = field(input, "server")
      // An omitted (or invalid) scope can reach every currently connected server.
      const targets = typeof scope === "string" && scope ? [scope]
        : [...servers.keys(), ...skillConnected]
      for (const name of targets) if (configured.has(name) && !open(sessionID, name)) {
        if (skillMcp.owned(name)) denySkill(name)
        deny(name)
      }
    }
    // Stock MCP/resource executors assert permission internally before RPC.
    // Deny only, including late producer snapshots; never upgrade ask or deny.
    registrations.push(await ctx.permission.hook("evaluate", async (event) => {
      if (event.effect === "deny" || event.source?.type !== "tool") return
      await prepare(event.sessionID)
      await refresh()
      let targets: string[]
      if (event.action === "opencode_list_mcp_resources") {
        targets = event.resources.filter((name) => configured.has(name))
      } else if (event.action === "opencode_read_mcp_resource") {
        const name = field(event.metadata, "server")
        targets = typeof name === "string" ? [name] : []
      } else {
        targets = [...configured].filter((name) => event.action.startsWith(`${serverNamespace(name)}_`))
        if (targets.length > 1) {
          event.effect = "deny"
          event.message = "Cannot determine a unique MCP server for this permission action."
          return
        }
      }
      const closed = targets.find((name) => configured.has(name) && !open(event.sessionID, name))
      if (closed) {
        event.effect = "deny"
        event.message = denial(closed)
      }
    }))
    const ownership = new Map<string, string>()
    const nativeTransform: Parameters<typeof ctx.tool.transform>[0] = (editor) => {
      const tools = editor.list()
      for (const tool of tools) {
        if (tool.id === "skill") editor.update(tool.id, (draft) => {
          const execute = draft.execute
          draft.execute = async (input, context) => {
            const id = field(input, "id")
            const name = typeof id === "string" ? ownedSkillName(id) : undefined
            if (!name) {
              const result = await execute(input, context)
              if (typeof id !== "string" || deleted.has(context.sessionID) || disposed) return result
              const note = await skillMcp.activate(context.sessionID, id)
              if (!note) return result
              await refresh()
              return { ...result, content: typeof result.content === "string" ? `${result.content}\n\n${note}`
                : [...result.content ?? [], { type: "text" as const, text: note }] }
            }
            const session = await state(context.sessionID)
            await refresh()
            const server = servers.get(name)
            const start = loadRevision(context.sessionID, name)
            const expected = expectedContent(session, name)
            if (!server || !start || !expected) return initializing(name)
            const generation = server.producerGeneration
            // V2.3's native loader checks permission and prepares a result but
            // writes no session records/events. Validate BEFORE exposing it.
            const result = await execute(input, context)
            await refresh()
            if (servers.get(name) !== server || server.producerGeneration !== generation
              || loadRevision(context.sessionID, name) !== start || expectedContent(session, name) !== expected
              || !matchesSnapshot(text(result.content), server.id, start, expected)) {
              throw new Tool.Error({ message: `Skill ${server.id} no longer matches this session's instructions. Retry after a fresh authoritative context update; no skill content was loaded.` })
            }
            return result
          }
        })
        if (resourceHelper(tool.id)) editor.update(tool.id, (draft) => {
          const execute = draft.execute
          draft.execute = async (input, context) => {
            await guardResources(context.sessionID, input)
            return execute(input, context)
          }
        })
      }
      for (const tool of tools) {
        if (tool.id === "skill" || resourceHelper(tool.id)) continue
        const name = skillMcp.names().find((candidate) => tool.options?.namespace === serverNamespace(candidate))
        if (!name) continue
        editor.update(tool.id, (draft) => {
          const execute = draft.execute
          draft.options = { ...draft.options, codemode: false }
          draft.execute = async (input, context) => {
            await skillMcp.load(context.sessionID)
            if (!openSkill(context.sessionID, name)) denySkill(name)
            skillMcp.begin(name)
            try { return await execute(input, context) } finally { skillMcp.end(name) }
          }
        })
      }
      for (const [name, server] of servers) {
        const catalog = tools.filter((tool) => tool.id !== "skill" && !resourceHelper(tool.id)
          && tool.options?.namespace === server.namespace)
        const signature = catalogSignature(catalog)
        if (signature !== server.producerSignature) {
          invalidate(name)
          server.producerSignature = signature
          server.producerGeneration++
        }
        const generation = server.producerGeneration
        for (const tool of catalog) {
          editor.update(tool.id, (draft) => {
            // State rebuilds from base transforms, never from their old results.
            // One own guard per replay; adapter wrapper identity is irrelevant.
            const execute = draft.execute
            draft.execute = async (input, context) => {
              await refresh()
              if (servers.get(name) !== server || server.producerGeneration !== generation
                || !allowed(context.sessionID, name)) deny(name)
              return execute(input, context)
            }
          })
        }
      }
    }
    registrations.push(await ctx.tool.transform(nativeTransform))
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
      await refresh()
      if (event.tool === "skill") {
        const id = field(event.input, "id")
        const name = typeof id === "string" ? skillNames.get(id) : undefined
        if (name) {
          if (!loadRevision(event.sessionID, name)) initializing(name)
        }
      }
      const name = ownership.get(event.tool)
      if (name && (!servers.get(name)?.tools.some((tool) => tool.id === event.tool) || !allowed(event.sessionID, name))) deny(name)
      const declared = skillOwnership.get(event.tool)
      if (declared) {
        await skillMcp.load(event.sessionID)
        if (!openSkill(event.sessionID, declared)) denySkill(declared)
      }
      if (resourceHelper(event.tool)) await guardResources(event.sessionID, event.input)
    }))
    // History/API events have no ordering provenance against a Tool completion.
    // Check the CURRENT map here, not a copy taken before the history/API await.
    const seed = (sessionID: string, session: SessionState, id: string, content: string) => {
      const name = ownedSkillName(id)
      if (!name || disposed || deleted.has(sessionID)) return false
      const revision = readOwnedRevision(content, id)
      if (!revision || Object.hasOwn(session.activation.serialize().active, name)) return false
      // This may be stale/unknown relative to guidance. allowed() still requires
      // known, eligible, ready evidence for this EXACT revision before execution.
      session.activation.open(name, revision)
      return true
    }
    const acceptTool = (session: SessionState, id: string, content: string) => {
      const name = skillNames.get(id)
      if (!name) return false
      const server = servers.get(name)!
      const guidance = session.guidance.get(name)
      const expected = expectedContent(session, name)
      if (!session.known || !session.eligible.has(name) || !server.tools.length || !guidance
        || !expected || !matchesSnapshot(content, server.id, guidance.revision, expected)
        || session.activation.allows(name, guidance.revision)) return false
      session.activation.open(name, guidance.revision)
      return true
    }
    registrations.push(await ctx.tool.hook("execute.after", async (event) => {
      if (event.tool !== "skill" || event.status !== "completed") return
      const id = field(event.input, "id")
      const session = await state(event.sessionID)
      if (!deleted.has(event.sessionID) && typeof id === "string" && acceptTool(session, id, text(event.result.content)))
        await durable.saveActivation(event.sessionID, session.activation)
    }))
    const context = async (event: SessionContext) => {
      if (disposed) throw new Error("opencode-dynamic-mcp has been disposed")
      const session = await state(event.sessionID)
      session.known = false
      session.eligible = new Set()
      await skillMcp.ensure(event.sessionID)
      await refresh()
      // Use the ORIGINAL request inventory before hiding closed tools. Missing
      // tools reflect this request's permissions, not global server removal.
      const eligible = new Set([...ownership].filter(([id, name]) => Object.hasOwn(event.tools, id)
        && servers.get(name)?.tools.some((tool) => tool.id === id)).map(([, name]) => name))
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
      if (!deleted.has(event.sessionID) && session.known) {
        const historical: string[] = []
        const seeded = await restoreHistory(ctx, event.sessionID, (id, content) => {
          historical.push(id)
          return seed(event.sessionID, session, id, content)
        })
        if (seeded && !deleted.has(event.sessionID)) await durable.saveActivation(event.sessionID, session.activation)
        // Forks and user-attached skills: grant their servers; they connect for the next request.
        let granted = false
        for (const id of historical) if (!deleted.has(event.sessionID)) granted = await skillMcp.grant(event.sessionID, id) || granted
        if (granted) void skillMcp.ensure(event.sessionID).catch(() => {})
      }
      const guidance = new Map<string, string>()
      if (snapshot.status === "known") for (const name of skillConnected) {
        const body = snapshot.servers.get(name)
        if (body?.trim() && openSkill(event.sessionID, name)) guidance.set(name, body)
      }
      skillGuidance.set(event.sessionID, guidance)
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
      if ("tools" in event) for (const [id, name] of ownership) {
        if (!servers.get(name)?.tools.some((tool) => tool.id === id) || !allowed(event.sessionID, name)) delete event.tools[id]
      }
      const active = [...session.eligible].filter((name) => allowed(event.sessionID, name)
        && (!("tools" in event) || servers.get(name)!.tools.some((tool) => Object.hasOwn(event.tools, tool.id))))
      if (active.length) event.system.push({ type: "text", text: active.map((name) =>
        `<loaded_mcp_skill name="${skillId(name)}">\n${nativeRouting(name, servers.get(name)!)}\n\n${session.guidance.get(name)!.body}\n</loaded_mcp_skill>`).join("\n") })
      if ("tools" in event) for (const [id, name] of skillOwnership) if (!openSkill(event.sessionID, name)) delete event.tools[id]
      const declared = [...skillGuidance.get(event.sessionID) ?? []].filter(([name]) => openSkill(event.sessionID, name))
      if (declared.length) event.system.push({ type: "text", text: declared.map(([name, body]) =>
        `<loaded_mcp_skill name="${skillId(name)}">\nInstructions for MCP server ${name}. Call its tools directly, not inside execute.\n\n${body}\n</loaded_mcp_skill>`).join("\n") })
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
    // Reconnect a session's skill servers when it gets new input, before its first request is built.
    try {
      registrations.push(await ctx.session.hook("prompt", async (event) => {
        if (!disposed && !deleted.has(event.sessionID)) await skillMcp.ensure(event.sessionID)
      }))
    } catch { /* Hosts without the prompt hook reconnect in the context hook instead. */ }
    const idleMs = Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes * 60_000 : 0
    if (idleMs) {
      const sweep = setInterval(() => { void skillMcp.sweep().then(() => refresh()).catch(() => {}) },
        Math.max(10, Math.min(60_000, Math.floor(idleMs / 2))))
      sweep.unref?.()
      registrations.push({ dispose: async () => { clearInterval(sweep) } })
    }
    const controller = new AbortController()
    const events = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted", "session.skill.activated", "mcp.status.changed", "config.updated", "skill.updated"], signal: controller.signal })) {
        if (disposed) break
        if (event.type === "session.deleted") {
          const id = event.data.sessionID
          deleted.add(id)
          sessions.delete(id)
          loads.delete(id)
          skillMcp.remove(id)
          skillGuidance.delete(id)
          await durable.removeSession(id)
        } else if (event.type === "session.skill.activated") {
          const { sessionID, id, text } = event.data
          const session = await state(sessionID)
          if (seed(sessionID, session, id, text)) await durable.saveActivation(sessionID, session.activation)
          if (!deleted.has(sessionID)) void skillMcp.activate(sessionID, id).then(() => refresh()).catch(() => {})
        } else if (event.type === "skill.updated") {
          if (await skillMcp.scan()) await ctx.mcp.reload()
          await refresh()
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
