# termux-mcp

Run local [MCP](https://modelcontextprotocol.io) servers on your phone (Termux) and connect them to AI agents like Claude over authenticated HTTP.

Install any MCP server from npm, PyPI, or a git repo with one command. `termux-mcp` runs it, bridges stdio to HTTP, puts a token-protected gateway in front, and can open a public HTTPS tunnel so cloud agents can reach it.

> **Status: early / experimental.** Read [SECURITY.md](SECURITY.md) before exposing anything through a tunnel.

## How it works

```
MCP server (stdio)
   │  supergateway (stdio → Streamable HTTP, internal port, localhost)
   ▼
termux-mcp gateway   127.0.0.1:8808/<name>/mcp   (token auth, rate limit)
   │  optional: cloudflared quick tunnel
   ▼
https://<random>.trycloudflare.com/t/<token>/<name>/mcp   → your agent
```

- Config lives in Termux: `~/.termux-mcp/` (`servers.json`, `token`, `servers/`, `logs/`).
- Zero npm dependencies. Node >= 18.3.
- Servers are started with a minimal environment; they never see your gateway token.

## Install

```sh
pkg update
pkg install nodejs git python cloudflared
git clone https://github.com/<you>/termux-mcp
cd termux-mcp
npm link            # puts `termux-mcp` on your PATH
termux-mcp doctor
```

## Quick start

```sh
# 1. add servers
termux-mcp add @modelcontextprotocol/server-filesystem ~/storage/shared/Documents --name files
termux-mcp add py:mcp-server-fetch --name fetch --bin mcp-server-fetch
termux-mcp add https://github.com/user/some-mcp-server

# 2. run them (+ public tunnel)
termux-mcp up --tunnel
```

It prints one URL per server:

```
files   https://xxxx.trycloudflare.com/t/<token>/files/mcp
```

In Claude, add that URL as a custom connector (Settings → Connectors → Add custom connector; availability depends on your plan). For agents running on the phone itself, use `http://127.0.0.1:8808/t/<token>/<name>/mcp` or send `Authorization: Bearer <token>` to `http://127.0.0.1:8808/<name>/mcp`, without the tunnel.

## Commands

| Command | What it does |
| --- | --- |
| `add <source> [args…]` | Install a server. Source is an npm package, `py:<package>`, or a git URL. Extra args go to the server. |
| `add … --cmd "…"` | Override the start command (runs inside the repo for git sources). |
| `add … --env KEY=VALUE` | Pass an env var to that server only (repeatable). |
| `list` / `remove <name>` | Show or delete servers (remove also deletes its files). |
| `up [--tunnel]` | Start servers and gateway, optionally a cloudflared tunnel. |
| `tunnel` | Start only the tunnel. |
| `token [--rotate]` | Show or regenerate the access token. Rotate if a URL leaks. |
| `doctor` | Check tools; verify internal ports are not reachable from your network. |

### Source detection

- **npm package** → `npx -y <package>` (no install step).
- **`py:<package>`** → venv + `pip install`, runs `.venv/bin/<package>` (override with `--bin`).
- **git repo** → clone, then `npm install` (+ `npm run build`) or venv + pip. If auto-detection fails, re-run with `--cmd "node dist/index.js"`.

## Keeping it alive on Android

```sh
pkg install termux-services termux-api   # termux-wake-lock comes from termux-api
```

`termux-mcp up` calls `termux-wake-lock` automatically. Also disable battery optimization for Termux in Android settings. To start on boot, install the **Termux:Boot** app and create `~/.termux/boot/mcp.sh`:

```sh
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
termux-mcp up --tunnel
```

Quick tunnels get a **new random URL every run**, so a restart means updating the connector. For a stable URL, use a named Cloudflare tunnel (requires a domain) and point it at `http://127.0.0.1:8808`.

## Troubleshooting

- **Logs:** `~/.termux-mcp/logs/<name>.log`
- **502 unknown/unavailable:** the server crashed or is still starting; check its log. It auto-restarts with backoff.
- **Native npm modules fail to build:** Termux uses Android's bionic libc. Install build tools (`pkg install build-essential`) or pick a pure-JS server.
- **Bridge:** servers are bridged with [supergateway](https://github.com/supercorp-ai/supergateway) via `npx -y supergateway`. Override with `TERMUX_MCP_BRIDGE`.
- **Gateway port:** `TERMUX_MCP_PORT` (default 8808). Config dir: `TERMUX_MCP_HOME`.

## Limitations

- The agent must support remote MCP over HTTP. Stdio-only clients won't work.
- Auth is a single shared secret, not OAuth. See SECURITY.md.
- Quick tunnels are for personal use, with no uptime guarantee.

## License

MIT
