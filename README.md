# OpenCode Dynamic MCP

Turn connected MCP servers into on-demand native skills, keeping unopened server
instructions and tool schemas out of model context. Requires stable OpenCode V2
2.3.0 or later, below 3.0.0; V1 and prereleases are unsupported.

## Install

Install the review build from GitHub using [OpenCode's plugin CLI](https://opencode.ai/docs/plugins):

```sh
opencode plugin add 'github:mortezaPRK/opencode-dynamic-mcp#pr/07-release-docs'
```

The repository is currently private; installation requires existing Git access.
The package is not published to npm. Keep your existing MCP configuration unchanged.

## Use

Ask the agent to use a connected MCP server. It must successfully load that
server's generated skill before calling its tools or accessing its resources.
Activation is per session and instruction revision: after instructions change,
reload using the `skill` tool; attachments and API loads do not replace an existing
activation. Other sessions are not activated.

OpenCode's existing permissions remain in force. Once activated, tool schemas
consume context; this reduces unopened context, not all MCP context.
This is not a security sandbox and provides no credential isolation.
Plugins that override MCP tool routing are unsupported; after resolving a routing conflict, start a fresh session.

## Development

```sh
npm ci
npm test
npm run typecheck
npm run test:host
```

Host smoke requires a clean Node 24 environment (no managed OpenCode config) and public npm access; it uses no provider credentials.

## License

[MIT](LICENSE).
