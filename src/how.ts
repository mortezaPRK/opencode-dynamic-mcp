import type { Plugin } from "@opencode/plugin"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import { Tool } from "@opencode/schema/tool"
import { serverNamespace } from "./core.ts"
import { field, prepareInstructions } from "./requests.ts"

const namespace = "dynamic_mcp"
const action = `${namespace}_how`
const hint = "For MCP server instructions, use `tools.dynamic_mcp.how({ server: \"<server>\" })` inside Code Mode (or `dynamic_mcp_how` if offered directly). Look up guidance when the server's conventions matter. This does not enable tools or change permissions."

/** Guidance-only mode. Never mutate MCP configuration or tool executors. */
export async function setupHow(ctx: Plugin.Context) {
  type Snapshot = { servers: ReadonlyMap<string, string>; names: ReadonlySet<string> }
  const snapshots = new Map<string, Snapshot>()
  const registrations: { dispose(): Promise<void> }[] = []
  let disposed = false
  const cleanup = async () => {
    disposed = true
    snapshots.clear()
    for (const registration of registrations.reverse()) await registration.dispose()
  }
  try {
    registrations.push(await ctx.tool.transform((editor) => {
      if (editor.get(action)) throw new Error(`Tool ID already registered: ${action}`)
      editor.add({
        name: "how",
        description: "Read the current usage instructions for one MCP server. Does not enable or call its tools.",
        options: { namespace, codemode: true },
        input: {
          type: "object", additionalProperties: false,
          properties: { server: { type: "string", minLength: 1 } }, required: ["server"],
        },
        execute: async (input, context) => {
          const snapshot = snapshots.get(context.sessionID)
          const requested = field(input, "server")
          const matches = [...(snapshot?.names ?? [])].filter((name) => name === requested || serverNamespace(name) === requested)
          const server = matches.length === 1 ? matches[0]! : undefined
          const body = server && snapshot?.servers.get(server)
          if (!server || !body) throw new Tool.Error({ message: "No instructions available for that MCP server in this session. Use the exact server name from Code Mode discovery." })
          // Core only publishes MCP guidance when the session can reach a tool
          // from that server. The lookup itself also has a server-scoped policy.
          await ctx.permission.assert({
            sessionID: context.sessionID, agent: context.agent, action, resources: [server], save: [server],
            source: { type: "tool", messageID: context.messageID, id: context.id },
          })
          const inventory = (await ctx.mcp.list()).data
          if (disposed || snapshots.get(context.sessionID) !== snapshot
            || !inventory.some((entry) => entry.name === server && entry.status.status === "connected")) {
            throw new Tool.Error({ message: "MCP instructions changed or the server disconnected. Look up guidance again if needed." })
          }
          return { content: body }
        },
      })
    }))
    const project = (event: SessionRequest, primary: boolean) => {
      if (disposed) return
      if (primary) snapshots.delete(event.sessionID)
      try {
        const prepared = prepareInstructions(event)
        if (prepared.snapshot.status !== "known") return
        event.system = prepared.system
        event.messages = prepared.messages
        if (primary && prepared.snapshot.servers.size) {
          snapshots.set(event.sessionID, { servers: prepared.snapshot.servers, names: prepared.recognized })
          event.system.push({ type: "text", text: hint })
        }
      } catch {
        // Do not block the model or rewrite unrecognized instruction formats.
      }
    }
    registrations.push(await ctx.session.hook("context", (event) => project(event, true)))
    for (const hook of ["compaction", "generate", "title"] as const) {
      registrations.push(await ctx.session.hook(hook, (event) => project(event, false)))
    }
    const controller = new AbortController()
    const events = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted", "mcp.status.changed"], signal: controller.signal })) {
        if (event.type === "session.deleted") snapshots.delete(event.data.sessionID)
        else snapshots.clear()
      }
    })().catch(() => snapshots.clear())
    registrations.push({ dispose: async () => { controller.abort(); await events } })
    return cleanup
  } catch (error) {
    await cleanup()
    throw error
  }
}
