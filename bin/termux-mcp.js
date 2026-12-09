#!/usr/bin/env node
// termux-mcp: run local MCP servers (npm / Python / git repos) on Termux and
// expose them to agents over authenticated HTTP (Streamable HTTP).
//
// stdio MCP server --(supergateway)--> 127.0.0.1:<internal port>
//                  --(this gateway: token auth)--> 127.0.0.1:8808/<name>/mcp
//                  --(optional cloudflared tunnel)--> https://...trycloudflare.com
//
// Zero npm dependencies. Node >= 18.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const HOME = process.env.TERMUX_MCP_HOME || path.join(os.homedir(), '.termux-mcp');
const CONFIG = path.join(HOME, 'servers.json');
const TOKEN_FILE = path.join(HOME, 'token');
const SERVERS_DIR = path.join(HOME, 'servers');
const LOGS_DIR = path.join(HOME, 'logs');
const GATEWAY_PORT = Number(process.env.TERMUX_MCP_PORT || 8808);
const BRIDGE_CMD = process.env.TERMUX_MCP_BRIDGE || 'npx -y supergateway';
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const log = (...a) => console.log(...a);
const die = (m) => { console.error(`error: ${m}`); process.exit(1); };

// ---------- small helpers ----------

function splitCmd(str) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function ensureDirs() {
  for (const d of [HOME, SERVERS_DIR, LOGS_DIR]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

function loadConfig() {
  if (!fs.existsSync(CONFIG)) return { servers: {} };
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    c.servers ||= {};
    return c;
  } catch (e) {
    die(`cannot parse ${CONFIG}: ${e.message}`);
  }
}

function saveConfig(c) {
  const tmp = CONFIG + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG);
}

function getToken(rotate = false) {
  ensureDirs();
  if (!rotate && fs.existsSync(TOKEN_FILE)) return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const t = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
  fs.chmodSync(TOKEN_FILE, 0o600);
  return t;
}

function run(cmd, args, opts = {}) {
  log(`$ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) die(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) die(`${cmd} exited with ${r.status}`);
}

function deriveName(src) {
  let n = src.replace(/\.git$/, '').replace(/\/+$/, '');
  n = n.replace(/^(.+)@[^@/]+$/, '$1'); // strip @version
  n = n.split('/').pop();
  return n.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
}

const isGit = (s) => /^(https?:\/\/|git@|ssh:\/\/)/.test(s) || s.endsWith('.git');

function nextPort(cfg) {
  const used = new Set(Object.values(cfg.servers).map((s) => s.port));
  let p = 18001;
  while (used.has(p)) p++;
  return p;
}

function childEnv(extra = {}) {
  // Allowlist: servers never see the gateway token or the rest of your environment.
  const keep = ['PATH', 'HOME', 'PREFIX', 'TMPDIR', 'LANG', 'TERM', 'SHELL', 'USER'];
  const e = {};
  for (const k of keep) if (process.env[k]) e[k] = process.env[k];
  return { ...e, ...extra };
}

// ---------- add / install ----------

function pyVenv(dir) {
  const venv = path.join(dir, '.venv');
  if (!fs.existsSync(venv)) run('python3', ['-m', 'venv', venv]);
  return { venv, pip: path.join(venv, 'bin', 'pip') };
}

function installNpmRepo(dir) {
  run('npm', ['install'], { cwd: dir });
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (pj.scripts?.build) run('npm', ['run', 'build'], { cwd: dir });
  let entry;
  if (typeof pj.bin === 'string') entry = pj.bin;
  else if (pj.bin && typeof pj.bin === 'object') entry = Object.values(pj.bin)[0];
  else entry = pj.main;
  if (!entry || !fs.existsSync(path.join(dir, entry))) {
    entry = ['dist/index.js', 'build/index.js', 'index.js'].find((c) => fs.existsSync(path.join(dir, c)));
  }
  return entry ? { command: 'node', args: [entry] } : null;
}

function installPyRepo(dir) {
  const { venv, pip } = pyVenv(dir);
  if (fs.existsSync(path.join(dir, 'pyproject.toml')) || fs.existsSync(path.join(dir, 'setup.py'))) {
    run(pip, ['install', '.'], { cwd: dir });
  } else if (fs.existsSync(path.join(dir, 'requirements.txt'))) {
    run(pip, ['install', '-r', 'requirements.txt'], { cwd: dir });
  } else {
    return null;
  }
  try {
    const t = fs.readFileSync(path.join(dir, 'pyproject.toml'), 'utf8');
    const m = t.match(/\[project\.scripts\]\s*\n\s*([A-Za-z0-9_.-]+)\s*=/);
    if (m) return { command: path.join(venv, 'bin', m[1]), args: [] };
  } catch { /* no pyproject */ }
  return null;
}

function add(source, o, extra) {
  ensureDirs();
  const cfg = loadConfig();

  const kind = !source ? 'custom' : source.startsWith('py:') ? 'py' : isGit(source) ? 'git' : 'npm';
  const raw = kind === 'py' ? source.slice(3) : source;
  const name = (o.name || (raw ? deriveName(raw) : '')).toLowerCase();
  if (!NAME_RE.test(name)) die('need a valid --name (a-z, 0-9, _ or -, max 32 chars)');
  if (cfg.servers[name]) die(`"${name}" already exists. Run: termux-mcp remove ${name}`);
  if (kind === 'custom' && !o.cmd) die('give a source (npm package, py:package, git URL) or --cmd "..."');

  const env = {};
  for (const kv of o.env || []) {
    const i = kv.indexOf('=');
    const k = kv.slice(0, i);
    if (i < 1 || !ENV_KEY_RE.test(k)) die(`bad --env "${kv}" (use KEY=VALUE)`);
    env[k] = kv.slice(i + 1);
  }

  const dir = path.join(SERVERS_DIR, name);
  let command, args = [], cwd;

  if (kind === 'npm') {
    command = 'npx';
    args = ['-y', raw, ...extra];
  } else if (kind === 'py') {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { venv, pip } = pyVenv(dir);
    run(pip, ['install', raw]);
    const bin = path.join(venv, 'bin', o.bin || raw.replace(/\[.*\]|[=<>~!].*$/, ''));
    if (!fs.existsSync(bin) && !o.cmd) die(`no executable at ${bin}. Re-run with --bin <name> or --cmd "..."`);
    command = bin;
    args = extra;
  } else if (kind === 'git') {
    if (fs.existsSync(dir)) die(`${dir} already exists`);
    run('git', ['clone', '--depth', '1', raw, dir]);
    cwd = dir;
    let found = null;
    if (fs.existsSync(path.join(dir, 'package.json'))) found = installNpmRepo(dir);
    else found = installPyRepo(dir);
    if (found) ({ command, args } = { command: found.command, args: [...found.args, ...extra] });
    else if (!o.cmd) die('could not detect how to start this repo. Re-run with --cmd "node dist/index.js" (runs inside the repo)');
  }

  if (o.cmd) {
    [command, ...args] = splitCmd(o.cmd);
    if (kind === 'git') cwd = dir;
  }

  cfg.servers[name] = {
    source: source || '(custom)',
    command,
    args,
    ...(cwd ? { cwd } : {}),
    env,
    port: o.port ? Number(o.port) : nextPort(cfg),
  };
  saveConfig(cfg);
  log(`\nAdded "${name}" (internal port ${cfg.servers[name].port}).`);
  log('Next: termux-mcp up');
}

function remove(name) {
  if (!NAME_RE.test(name || '')) die('usage: termux-mcp remove <name>');
  const cfg = loadConfig();
  if (!cfg.servers[name]) die(`no server named "${name}"`);
  delete cfg.servers[name];
  saveConfig(cfg);
  fs.rmSync(path.join(SERVERS_DIR, name), { recursive: true, force: true });
  log(`Removed "${name}".`);
}

function list() {
  const cfg = loadConfig();
  const names = Object.keys(cfg.servers);
  if (!names.length) return log('No servers yet. Try: termux-mcp add <npm-package | py:package | git-url>');
  for (const n of names) {
    const s = cfg.servers[n];
    log(`${n.padEnd(20)} :${s.port}  ${s.source}`);
  }
}

// ---------- supervisor ----------

function supervise(name, s) {
  let stopped = false;
  let child = null;
  let delay = 1000;
  const out = fs.createWriteStream(path.join(LOGS_DIR, `${name}.log`), { flags: 'a', mode: 0o600 });

  const launch = () => {
    const started = Date.now();
    const stdioCmd = [s.command, ...s.args].map(shq).join(' ');
    const [bin, ...bargs] = splitCmd(BRIDGE_CMD);
    child = spawn(
      bin,
      [...bargs, '--stdio', stdioCmd, '--outputTransport', 'streamableHttp', '--port', String(s.port)],
      { cwd: s.cwd || HOME, env: childEnv(s.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true },
    );
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on('error', (e) => log(`[${name}] spawn error: ${e.message}`));
    child.on('exit', (code) => {
      out.write(`[exit ${code}]\n`);
      if (stopped) return;
      if (Date.now() - started > 60000) delay = 1000;
      log(`[${name}] exited (${code}); restarting in ${delay / 1000}s (see logs/${name}.log)`);
      setTimeout(launch, delay);
      delay = Math.min(delay * 2, 30000);
    });
  };
  launch();

  return {
    stop() {
      stopped = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
    },
  };
}

// ---------- gateway (auth + routing) ----------

function startGateway(cfg, token) {
  const tokenBuf = Buffer.from(token);
  const fails = new Map(); // ip -> {n, reset}

  const tokenOk = (given) => {
    const g = Buffer.from(given || '');
    return g.length === tokenBuf.length && crypto.timingSafeEqual(g, tokenBuf);
  };
  const send = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of fails) if (v.reset < now) fails.delete(k);
  }, 60000).unref();

  const server = http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, { error: 'bad request' }); }
    let p = u.pathname;
    if (p === '/health') return send(res, 200, { ok: true });

    // Token: Authorization: Bearer <t>  OR  /t/<t>/... (for clients that only accept a URL)
    let presented = null;
    const m = p.match(/^\/t\/([A-Za-z0-9_-]+)(\/.*)$/);
    if (m) { presented = m[1]; p = m[2]; }
    const auth = req.headers.authorization;
    if (!presented && auth && auth.startsWith('Bearer ')) presented = auth.slice(7).trim();

    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown';
    const f = fails.get(ip);
    if (f && f.n >= 20 && f.reset > Date.now()) return send(res, 429, { error: 'too many attempts' });
    if (!tokenOk(presented)) {
      const cur = f && f.reset > Date.now() ? f : { n: 0, reset: Date.now() + 60000 };
      cur.n++;
      fails.set(ip, cur);
      return send(res, 401, { error: 'unauthorized' });
    }

    const r = p.match(/^\/([a-z0-9_-]+)\/mcp\/?$/);
    const s = r && cfg.servers[r[1]];
    if (!s) return send(res, 404, { error: 'unknown server' });

    const headers = { ...req.headers, host: `127.0.0.1:${s.port}` };
    delete headers.authorization; // never forward credentials upstream
    const up = http.request(
      { host: '127.0.0.1', port: s.port, path: '/mcp' + u.search, method: req.method, headers },
      (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); },
    );
    up.on('error', () => {
      if (!res.headersSent) send(res, 502, { error: 'server unavailable (see logs)' });
      else res.end();
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });

  server.listen(GATEWAY_PORT, '127.0.0.1');
  return server;
}

// ---------- tunnel ----------

function printUrls(base, token, cfg) {
  log('\nConnector URLs (the token is part of the URL: treat it like a password):');
  for (const n of Object.keys(cfg.servers)) log(`  ${n.padEnd(16)} ${base}/t/${token}/${n}/mcp`);
  log('');
}

function startTunnel(token, cfg) {
  const t = spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${GATEWAY_PORT}`, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(),
  });
  let shown = false;
  const onData = (d) => {
    const m = d.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !shown) { shown = true; printUrls(m[0], token, cfg); }
  };
  t.stdout.on('data', onData);
  t.stderr.on('data', onData);
  t.on('error', () => log('cloudflared not found. Install: pkg install cloudflared'));
  t.on('exit', (c) => log(`[tunnel] exited (${c})`));
  return t;
}

// ---------- up ----------

function up(o) {
  ensureDirs();
  const cfg = loadConfig();
  const names = Object.keys(cfg.servers);
  if (!names.length) die('no servers configured. Try: termux-mcp add @modelcontextprotocol/server-filesystem ~/storage/shared/Documents');
  const token = getToken();

  spawnSync('termux-wake-lock', [], { stdio: 'ignore' }); // keep Android from killing us (ignored if absent)

  const running = names.map((n) => supervise(n, cfg.servers[n]));
  const gw = startGateway(cfg, token);
  const tunnel = o.tunnel ? startTunnel(token, cfg) : null;

  log(`Gateway on http://127.0.0.1:${GATEWAY_PORT}  (${names.length} server${names.length > 1 ? 's' : ''})`);
  if (!o.tunnel) printUrls(`http://127.0.0.1:${GATEWAY_PORT}`, token, cfg);

  const shutdown = () => {
    running.forEach((r) => r.stop());
    tunnel?.kill('SIGTERM');
    gw.close();
    setTimeout(() => process.exit(0), 300);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function tunnelOnly() {
  const cfg = loadConfig();
  if (!Object.keys(cfg.servers).length) die('no servers configured');
  const t = startTunnel(getToken(), cfg);
  process.on('SIGINT', () => { t.kill('SIGTERM'); process.exit(0); });
}

// ---------- doctor ----------

const canConnect = (host, port) => new Promise((res) => {
  const s = net.connect({ host, port, timeout: 600 });
  s.on('connect', () => { s.destroy(); res(true); });
  s.on('timeout', () => { s.destroy(); res(false); });
  s.on('error', () => res(false));
});

async function doctor() {
  const tools = [
    ['node', true], ['npm', true], ['npx', true], ['git', true],
    ['python3', false], ['cloudflared', false], ['termux-wake-lock', false],
  ];
  for (const [t, required] of tools) {
    const r = spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' });
    const ok = r.status === 0;
    log(`${ok ? 'ok     ' : required ? 'MISSING' : 'missing'}  ${t}${ok || required ? '' : ' (optional)'}`);
  }

  let addrs = [];
  try {
    addrs = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  } catch { /* restricted on some Android versions */ }

  if (!addrs.length) return log('\nExposure check skipped (no network interface info).');
  log('\nExposure check (run while `termux-mcp up` is running):');
  const cfg = loadConfig();
  const ports = [GATEWAY_PORT, ...Object.values(cfg.servers).map((s) => s.port)];
  let bad = 0;
  for (const port of ports) {
    for (const a of addrs) {
      if (await canConnect(a, port)) {
        bad++;
        log(`WARNING  port ${port} is reachable on ${a} (should be 127.0.0.1 only). See SECURITY.md.`);
      }
    }
  }
  if (!bad) log('ok       nothing reachable on LAN addresses');
}

// ---------- main ----------

const USAGE = `termux-mcp - run local MCP servers on Termux and expose them over authenticated HTTP

Usage:
  termux-mcp add <source> [args...] [--name n] [--env K=V] [--cmd "..."] [--port N]
        <source>: npm package   @modelcontextprotocol/server-filesystem
                  python        py:mcp-server-fetch   (use --bin if the executable differs)
                  git repo      https://github.com/user/repo
        extra args are passed to the server, e.g. a directory for the filesystem server
  termux-mcp list
  termux-mcp remove <name>
  termux-mcp up [--tunnel]      start servers + gateway (+ cloudflared quick tunnel)
  termux-mcp tunnel             start only the tunnel
  termux-mcp token [--rotate]   show / rotate the access token
  termux-mcp doctor             check tools and that internal ports are not exposed

Files: ${HOME}`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' }, cmd: { type: 'string' }, bin: { type: 'string' },
      env: { type: 'string', multiple: true }, port: { type: 'string' },
      tunnel: { type: 'boolean' }, rotate: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
} catch (e) { die(e.message); }

const { values: o, positionals: pos } = parsed;
const cmd = pos[0];

switch (cmd) {
  case 'add': add(pos[1], o, pos.slice(2)); break;
  case 'list': list(); break;
  case 'remove': remove(pos[1]); break;
  case 'up': up(o); break;
  case 'tunnel': tunnelOnly(); break;
  case 'token': log(getToken(o.rotate)); break;
  case 'doctor': await doctor(); break;
  default: log(USAGE);
}
