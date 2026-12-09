# Security

`termux-mcp` runs third-party MCP servers on your phone and can expose them to the internet. MCP servers can read files, call APIs, and run commands. Treat every server as code with access to whatever you give it.

## Threat model

**What it protects against**

- Anyone on your LAN or the internet calling your servers without the token.
- Token guessing (256-bit random token, constant-time comparison, 20 failed attempts per minute per client before 429).
- Servers reading your gateway token or unrelated environment variables (children get an allowlisted environment: `PATH`, `HOME`, `PREFIX`, `TMPDIR`, `LANG`, `TERM`, `SHELL`, `USER`, plus the `--env` values you set for that server).
- Credentials being forwarded upstream (the `Authorization` header is stripped by the gateway).

**What it does NOT protect against**

- **Malicious or compromised MCP servers or dependencies.** `add` runs `npm install`, `pip install`, build scripts, and `npx -y` for code you point it at. Only add sources you trust, and pin versions (`pkg@1.2.3`) where you can.
- **Prompt injection.** A connected agent can be tricked by content a server returns (web pages, files, emails) into calling other tools. Keep servers least-privilege, and prefer read-only access.
- **Token leakage through the URL.** The `/t/<token>/…` form exists because some clients accept only a URL. URLs can end up in clipboard history, screenshots, proxy logs, and the agent provider's connector settings. Rotate with `termux-mcp token --rotate` if it may have leaked. Use the `Authorization: Bearer` header where the client supports it.
- **A compromised phone or a malicious Android app with Termux access.** Files in `~/.termux-mcp` are mode 0600/0700, but that is the limit.
- **Tunnel provider visibility.** Traffic through a cloudflared quick tunnel is terminated at Cloudflare.

## Design choices

- The gateway binds to `127.0.0.1` only. Only the tunnel (or a local agent) reaches it.
- Internal bridge ports (18001+) are meant to be localhost-only. **This depends on the bridge (supergateway) binding to loopback, which this project does not control.** Run `termux-mcp doctor` while `up` is running: it tries to connect to every internal port via your LAN addresses and warns if any answers. If it warns, don't use the tool on untrusted networks (public Wi-Fi) until fixed; a firewall, a different bridge, or a VPN-only setup can mitigate it.
- No telemetry. The only network use is what you ask for: package installs, git clones, the bridge download via `npx`, and the optional tunnel.

## Hardening checklist

- [ ] Give filesystem servers a **narrow directory** (`~/storage/shared/Documents/agent`), never `/sdcard` or `$HOME`.
- [ ] Prefer read-only servers and tokens (e.g. read-only API keys).
- [ ] Pass secrets with `--env KEY=VALUE` to a single server, not globally.
- [ ] Stop the tunnel (`Ctrl-C`) when you aren't using it.
- [ ] Rotate the token after sharing a URL or screen.
- [ ] Review a server's source and `package.json` / `pyproject.toml` scripts before adding it.
- [ ] Pin versions; avoid `latest` for unattended or boot-started setups.
- [ ] Keep Termux and packages updated (`pkg upgrade`).
- [ ] Check `~/.termux-mcp/logs/` for unexpected activity.

## Known limitations

- Single shared secret, no per-client tokens, no scopes, no OAuth.
- Rate limiting is in-memory and keyed on the client address (`cf-connecting-ip` when behind the tunnel). It slows brute force but is not a full defense. The token's entropy is the main protection.
- No TLS on the local gateway (loopback only). TLS comes from the tunnel.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's **private vulnerability reporting** (Security tab → Report a vulnerability) on this repository, or contact the maintainer listed in the repository profile. Include steps to reproduce and the affected version. Expect an acknowledgement within a few days.

## Supported versions

Only the latest release receives security fixes while the project is pre-1.0.
