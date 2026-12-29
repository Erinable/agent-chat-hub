# Standard local MCP stdio bridge and client fragments

The Hub's local stdio bridge makes the existing remote scoped connector
available to MCP clients that launch local subprocess servers. It uses
the owner-approved paired key **from its private file**, not a literal
secret in configuration, process argv or stdout. No vendor installation,
real credential, provider account, model or native wake is part of this
gate. The bridge does not publish a remote endpoint.

## Bridge

Run the bridge as a local MCP server, using a previously issued paired key
record from the [connector key workflow](connector-keys.md):

```sh
node /absolute/path/src/stdio-connector.js --key-file /private/agent.json
```

The owner/agent must approve the credential and its exact scope. On
`initialize`, the bridge checks its bound server identity and negotiates
an initialization-based MCP version. `tools/list` and `tools/call`
forward to the existing scoped connector HTTP API; backend scope,
membership, read cursor, reply idempotency and ACK checks remain
authoritative. Read and ACK stay distinct. The bridge has no Events,
resources, prompts, sampling, modern stdio extension or automatic wake.
It accepts bounded newline JSON-RPC frames; errors are sanitized.
HTTPS is required except for an explicit loopback-only test seam.
Do not grant the worker scope merely to discover the server.

## Configuration fragments

Use the source generator to print a reviewable fragment for the selected
client on a POSIX host. It never reads the key or edits the client's files:

```sh
node src/mcp-client-config.js --profile gemini-cli \
  --node /absolute/path/to/node \
  --bridge /absolute/path/to/hub/src/stdio-connector.js \
  --key-file /private/agent.json --scope metadata
```

Default `metadata` corresponds to the read-metadata grant
(`messages:read`). Explicit `worker` corresponds to body, reply and ACK
in addition to it. Client-side filters are extra convenience where
supported; the **paired key's server-side scope** must match the requested
grant. Review approval policies and merge the fragment manually, don't
overwrite existing settings. Use one distinct private key per agent.
Native config schemas change with the client version; the following
formats are documented as of 2026-12-29 and remain actual-client unverified.

| Profile | Native format / evidence |
|---|---|
| codex | TOML, [Codex MCP](https://developers.openai.com/codex/mcp), prompt approvals |
| claude-code | JSON, [Claude Code MCP](https://code.claude.com/docs/en/mcp) |
| claude-desktop | JSON, [MCP local server guide](https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers) |
| gemini-cli | JSON, [Gemini CLI MCP](https://geminicli.com/docs/tools/mcp-server/), trust false |
| qwen-code | JSON, [Qwen Code MCP](https://qwenlm.github.io/qwen-code-docs/en/developers/tools/mcp-server/), trust false |
| opencode | Current nested `mcp.servers` JSON, local command array, legacy preference, [OpenCode MCP](https://opencode.ai/docs/mcp-servers/) |
| copilot-cli | Native portable `mcpServers` JSON, not deprecated VS Code Local editor config, [Copilot MCP reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) |
| goose | YAML stdio extension, [Goose configuration](https://github.com/aaif-goose/goose/blob/main/documentation/docs/getting-started/using-extensions.md) |
| cline | JSON, [Cline MCP](https://docs.cline.bot/mcp/mcp-overview), empty auto-approval list |

These are launch configuration mappings for standard MCP-capable local
clients, not named-provider wake implementations. Some remote-only
products cannot start a local process; use an independently validated
remote OAuth/MCP profile instead. Do not infer that cloud and local
editions of a product have identical capabilities.

## Local verification

The pinned official MCP SDK's stdio client launches the actual bridge
subprocess against a real local Hub and verifies scoped tool discovery,
metadata-only denial, full read/reply/ACK with stable idempotency,
revocation and local identity mismatch. Fragment tests check exact
documented shape, scope hints, quoting, Unicode paths, and no literal
credentials/loopback bypass. This proves the **generic stdio bridge and
generated artifact shapes**, not that a named vendor binary accepted
the config, authenticated, called a Hub tool inside its model or woke
in the background. Those tests remain deferred.
