import { Plugin } from "@opencode/plugin"
import { setupHow } from "./how.ts"
import { field } from "./requests.ts"

export default Plugin.define({
  id: "opencode-dynamic-mcp",
  async setup(ctx) {
    const version = ctx.app?.version
    const release = typeof version === "string"
      && /^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
    const dev = typeof version === "string" && /^0\.0\.0-dev-[1-9]\d*$/.test(version)
    const required = [
      [ctx.mcp, "list"], [ctx.tool, "transform"], [ctx.session, "hook"],
      [ctx.permission, "assert"], [ctx.event, "subscribe"],
    ] as const
    if (!(dev || release)
      || required.some(([domain, method]) => typeof field(domain, method) !== "function")) {
      console.warn("[opencode-dynamic-mcp] Inactive: host lacks the OpenCode V2 guidance contract.")
      return () => {}
    }
    return setupHow(ctx)
  },
})
