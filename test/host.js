/** Small model-free host: lazy registry replay, disposal, and stable tool snapshots. */
import plugin from "../src/index.ts"

function registry(source, key = "id") {
  const transforms = []
  let cached
  const invalidate = async () => { cached = undefined }
  const list = async () => {
    if (cached) return cached
    const entries = new Map(source.map((entry) => [entry[key], { ...entry }]))
    const editor = {
      list: () => [...entries.values()],
      get: (id) => entries.get(id),
      add: (entry) => entries.set(entry[key], { ...entry }),
      update: (id, update) => {
        if (!entries.has(id)) return
        const draft = { ...entries.get(id) }
        update(draft)
        entries.set(id, draft)
      },
      remove: (id) => entries.delete(id),
    }
    for (const transform of transforms) transform(editor)
    cached = [...entries.values()]
    return cached
  }
  return {
    list, reload: invalidate,
    transform: async (callback) => {
      transforms.push(callback)
      await invalidate()
      return { dispose: async () => {
        const index = transforms.indexOf(callback)
        if (index !== -1) transforms.splice(index, 1)
        await invalidate()
      } }
    },
  }
}

export const mcpText = (entries) => `<mcp_instructions>${Object.entries(entries).map(([name, body]) =>
  `<server name="${name}">${body}</server>`).join("")}</mcp_instructions>`

export const tool = (namespace, name = "lookup", options = {}) => ({
  id: `${namespace}_${name}`, name, description: `Find ${namespace} records`,
  input: { type: "object", properties: {} },
  options: { namespace, codemode: true, ...options },
  execute: async () => ({ content: `${namespace} executed` }),
})

export async function host({ servers = ["docs"], tools = [tool("docs")], skills = [], version = "2.3.0", skillExecute } = {}) {
  const serverRecord = (server) => typeof server === "string"
    ? { name: server, status: { status: "connected" }, config: { type: "remote", url: "https://example.test" } }
    : server
  const config = servers.map(serverRecord)
  const hooks = { tool: new Map(), session: new Map(), permission: new Map() }
  const hook = (domain) => async (name, callback) => {
    const callbacks = hooks[domain].get(name) ?? []
    callbacks.push(callback)
    hooks[domain].set(name, callbacks)
    return { dispose: async () => {
      const index = callbacks.indexOf(callback)
      if (index !== -1) callbacks.splice(index, 1)
    } }
  }
  const fire = async (domain, name, event) => {
    for (const callback of [...(hooks[domain].get(name) ?? [])]) await callback(event)
    return event
  }
  const skillRegistry = registry(skills)
  const prepareSkill = async (input) => {
    const skill = (await skillRegistry.list()).find((skill) => skill.id === input.id)
    if (!skill) throw new Error(`Unable to load skill ${input.id}`)
    const directory = `skill://${skill.id}`
    const content = [
      `<skill_content name="${skill.name}">`, `# Skill: ${skill.name}`, "", skill.content.trim(), "",
      `Base directory for this skill: ${directory}`,
      "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
      "Note: file list is sampled.", "", "<skill_files>", "</skill_files>", "</skill_content>",
    ].join("\n")
    return { output: { directory, content }, content, metadata: { name: skill.name, directory } }
  }
  const nativeSkill = {
    id: "skill", name: "skill", description: "Load a skill", input: { type: "object", properties: {} },
    options: { codemode: false },
    execute: (input, context) => skillExecute ? skillExecute(input, context, prepareSkill) : prepareSkill(input),
  }
  if (!tools.some((tool) => tool.id === "skill")) tools.push(nativeSkill)
  const toolRegistry = registry(tools)
  const mcpRegistry = registry(config, "name")
  const ctx = {
    app: { name: "opencode", version, channel: "stable" },
    location: { directory: "/workspace" },
    mcp: {
      list: async () => {
        return { data: await mcpRegistry.list() }
      },
      transform: (callback) => mcpRegistry.transform((editor) => callback({
        list: () => editor.list().map((entry) => [entry.name, entry.config]),
        update: (name, update) => editor.update(name, (entry) => {
          entry.config = { ...entry.config }
          update(entry.config)
        }),
      })),
    },
    tool: { ...toolRegistry, hook: hook("tool") },
    skill: { ...skillRegistry, list: async () => ({ data: await skillRegistry.list() }) },
    session: { hook: hook("session") },
    permission: { hook: hook("permission") },
  }
  const cleanup = await plugin.setup(ctx)
  const after = (sessionID, input, result, status = "completed") => fire("tool", "execute.after", {
    sessionID, tool: "skill", input, status, result,
  })
  return {
    ctx, cleanup, fire, after,
    assertNativePermission: async (action, sessionID, { resources = ["*"], metadata = {}, effect = "allow" } = {}) => {
      // Faithful ordering: configured deny bypasses evaluation hooks; allow/ask
      // still run them. This mock approves ask only after the hooks finish.
      if (effect === "deny") throw new Error("host permission denied")
      const event = await fire("permission", "evaluate", {
        sessionID, action, resources, metadata, effect,
        source: { type: "tool", messageID: "message", id: "call" },
      })
      if (event.effect === "deny") throw new Error(event.message ?? "host permission denied")
      return event
    },
    setServers: async (servers) => { config.splice(0, config.length, ...servers.map(serverRecord)); await mcpRegistry.reload() },
    setTools: async (entries) => {
      tools.splice(0, tools.length, ...entries)
      if (!tools.some((tool) => tool.id === "skill")) tools.push(nativeSkill)
      await toolRegistry.reload()
    },
    skill: async (id) => (await ctx.skill.list()).data.find((skill) => skill.id === id),
    context: async (sessionID = "one", entries = { docs: "private guidance" }, extra = {}) => {
      const event = {
        sessionID,
        system: [{ type: "text", text: `ordinary system\n${mcpText(entries)}`, metadata: {
          experimental: { instructions: [{ key: "core/mcp-guidance", text: mcpText(entries) }] },
        } }],
        messages: [], tools: Object.fromEntries((await ctx.tool.list()).map((tool) => [tool.id, tool])),
        ...extra,
      }
      return fire("session", "context", event)
    },
    call: async (sessionID, name, input = {}) => {
      await fire("tool", "execute.before", { sessionID, tool: name, input })
      const result = await (await ctx.tool.list()).find((tool) => tool.id === name)?.execute(input, { sessionID })
      await fire("tool", "execute.after", { sessionID, tool: name, input, result, status: "completed" })
      return result
    },
  }
}
