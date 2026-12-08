# OpenCode Dynamic MCP

Read MCP server instructions on demand without changing Code Mode routing.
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

Use normal Code Mode `search(...)` to discover tools. If you need a server's
usage instructions, look them up before building the tool call:

```js
return await tools.dynamic_mcp.how({ server: "github" })
```

Then call `tools.github.*` normally. `how` doesn't connect or unlock servers.
It returns only the requested server's guidance from the calling session,
subject to the `dynamic_mcp_how` permission for that server. Long MCP guidance
is kept out of the initial prompt when its format is recognized. Code Mode's
namespace rows and search results are unchanged, and `how` results stay in
conversation history like any tool result. Unknown formats are left intact.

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
stable. **2.2.6 is the current verified floor.** Older releases still run as
non-blocking compatibility probes, and their real results appear in the same
summary. Supported stable and dev failures still fail CI. A failure can also be
an SDK or test-harness limitation; open the corresponding job for details.

Host smoke installs the packed plugin into an isolated OpenCode host. A scripted
provider checks normal `search` → `how` → MCP execution alongside an unrelated
server. It requires Node 24 and public npm access, but no provider credentials
or managed OpenCode config. Select a different host with, for example,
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
