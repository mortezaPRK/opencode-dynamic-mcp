# OpenCode Dynamic MCP

Keep MCP out of the default context. Every connected MCP server is routed natively
and published as a per-session skill, so tool definitions and server instructions
enter a request only after that skill is loaded.

See the [OpenCode compatibility results](https://github.com/mortezaPRK/opencode-dynamic-mcp/actions/workflows/host-smoke.yml)
for the oldest passing stable version, any gaps, and dev-build results.

## Install

```sh
opencode plugin add @mortz.prk/opencode-dynamic-mcp@latest
```

## Enable from a local checkout

Run `npm ci` in the checkout to build the plugin. Add the checkout path to the
`plugins` array in your project's `opencode.json`:

```json
{
  "plugins": ["/path/to/opencode-dynamic-mcp"]
}
```

No options or MCP configuration changes are needed. Start a fresh session to
try it.

## Use

Nothing to configure. For every connected MCP server the plugin sets
`codemode = false` on the server and registers a `<server> MCP` skill.

- The server's Code Mode namespace row and its tool list never enter the catalog.
  Its tools are native and stay out of the request until the skill is loaded.
- A closed server refuses execution with
  `Load skill <id> successfully with current instructions before using <server>.`
- The skill's description is one bounded line summarising the server's tools. Its
  content holds the current server instructions plus the native tool IDs for
  models that prefer them.
- Loading the skill activates that server for the calling session only, bound to
  the exact instruction revision. If the server's guidance changes, execution is
  closed again until the skill is loaded with the new body. A server that is
  still initializing refuses the load instead of reporting an empty capability.
- Activation survives restarts: it is rebuilt from the session's own skill
  records and persisted per session, but a fresh authoritative context update is
  still required before execution.
- `opencode_list_mcp_resources` and `opencode_read_mcp_resource` are guarded the
  same way; an omitted `server` scope checks every configured server.
- When a request's Code Mode baseline still contains a managed namespace row, or
  its catalog evidence is unreadable, the plugin refuses to dispatch that request
  with a routing-conflict error instead of running with a contaminated baseline.
  A conflicting routing override cannot be repaired inside the same session;
  start a fresh one.

## Declare MCP servers in a skill

A skill can bring its own MCP servers. They stay offline, with no process, tools
or instructions, until a session loads that skill. Then they connect and open for
that session only.

Add an `mcp` block to the skill's frontmatter. Each entry uses the same fields as
`mcp.servers` in `opencode.json`:

```yaml
---
name: incident-triage
description: Triage production incidents using Honeycomb and Slack.
mcp:
  honeycomb:
    type: remote
    url: https://mcp.honeycomb.io/mcp
  slack:
    type: local
    command: [npx, -y, slack-mcp-server]
    environment:
      SLACK_TOKEN: "{env:SLACK_TOKEN}"
---
```

- Only global skills, in `~/.config/opencode/skills` (or `$XDG_CONFIG_HOME/opencode/skills`),
  can declare servers. A project skill's `mcp` block is ignored, and loading it says so.
- Keep secrets in environment variables. `{env:NAME}` is replaced when the skill is read,
  and a missing variable keeps that skill's servers offline.
- `disabled` and `codemode` are managed by the plugin. Don't set them.
- Two skills may declare the same server with the same config and share one connection.
  Different configs under one name, or a name that matches a server in `opencode.json`,
  block the skill's servers and the skill load explains why.
- The skill load reports which servers connected, failed or need authorization.
- A server disconnects after 15 idle minutes and reconnects on the session's next request.
  Change this with the `idleMinutes` plugin option. `0` keeps servers connected.

Servers in `opencode.json` keep working as described above: each gets a `<server> MCP` skill.

Requirements: stable OpenCode 2.x >= 2.3.0, or a `0.0.0-dev-*` build. Unknown,
prerelease and older versions are rejected at startup instead of being
half-applied.

## Development

```sh
npm ci
npm test
npm run typecheck
npm run test:host
```

[GitHub Actions](.github/workflows/host-smoke.yml) probes every published stable
V2 SDK in `>=2.0.0 <3.0.0`, the pinned Rune dev build `0.0.0-dev-1415`, and the
current npm `dev` release. It runs on pull requests, pushes to `main`, daily,
and on demand. The run's **Compatibility summary** reports the oldest passing
stable release and the lowest release with no gaps up through the newest tested
stable. **2.3.0 is the current verified floor**; older releases still run as
non-blocking compatibility probes and their real results appear in the same
summary. Supported stable and dev failures still fail CI. A failure can also be
an SDK or test-harness limitation; open the corresponding job for details.

Host smoke installs the packed plugin into an isolated OpenCode host. A scripted
provider checks that a closed MCP server is hidden, that loading its skill
activates it for that session, and that an unrelated server stays untouched. A
second turn checks that a server declared in a global skill stays offline until
the skill loads, then connects and answers one call. It
requires Node 24 and public npm access, but no provider credentials or managed
OpenCode config. Select a different host with, for example,
`OPENCODE_HOST_VERSION=2.4.6 npm run test:host`.

## npm release

The public package name is `@mortz.prk/opencode-dynamic-mcp`. After publication,
users can install it with `opencode plugin add @mortz.prk/opencode-dynamic-mcp`.

Run **Release npm package** on `main` and choose `patch`, `minor`, or `major`.
Like Auto Mode, it commits and tags the version bump, publishes to npm, and
creates a GitHub release. It also smoke-tests the packed plugin before pushing
anything.

Set the GitHub Actions `RELEASE_PAT` secret to a token that can push the release
commit and tag. Configure [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
for `mortezaPRK/opencode-dynamic-mcp`, workflow `publish.yml`, and allow `npm publish`.
No npm token is needed in CI once trust is set up. The repository may remain
private; npm provenance is unavailable for private source repositories.

## License

[MIT](LICENSE).
