#!/usr/bin/env node
// gar-repin: point a lockfile at Echo's patched npm builds, for projects that
// install through a Google Artifact Registry (GAR) remote repository in front
// of Echo's registry.
//
// Through GAR, Echo's registry lists each patched build as its own version
// key, `<version>-echo.<N>` (Frontier: `<version>-echo.<N>.frntr.<M>`), next to
// the plain version, which stays upstream's file. A dist-tag
// `echo-<version>` names the build this tenant should use. A normal install
// resolves the plain version; this script re-points the lockfile at the build
// instead, the way a lockfile is generated: the URL and hash come from the
// registry's metadata as they are, nothing is downloaded. Only those two
// fields change: the version in the lockfile stays plain, so every dependency
// range still matches, and nothing else in the lockfile is touched.
//
// Supports package-lock.json / npm-shrinkwrap.json (v2, v3), pnpm-lock.yaml
// (v6+), yarn.lock (classic and berry) and bun.lock. Needs Node 16+ (or bun).
// Requests go through $HTTPS_PROXY when it is set; company certificates are
// added with $NODE_EXTRA_CA_CERTS. Dry run unless --apply.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const USAGE = `Usage: node gar-repin.mjs [options]

Run it in the project directory. Without --apply it only reports what it would change.

Options:
  --apply                   Rewrite the lockfile. The previous version is kept as
                            <lockfile>.repin-bak-<date>-<time>.
  --registry URL            The GAR npm repository, e.g.
                            https://us-east1-npm.pkg.dev/PROJECT/REPO. Default: from
                            $GAR_REGISTRY, then .yarnrc.yml / .yarnrc / .npmrc.
  --lockfile FILE           Which lockfile, if the directory has more than one.
  --no-yarn                 Yarn berry: don't run yarn to fill in the checksums
                            (run 'yarn install --mode=update-lockfile' yourself).
  -h, --help                Show this help.

Credentials: $GAR_TOKEN, else the registry's entry in .npmrc (_authToken, _auth,
username/_password) or .yarnrc.yml (npmAuthToken, npmAuthIdent), else
'gcloud auth print-access-token'.

Exit status: 0 the lockfile is up to date (or was updated); 1 something failed or
some packages could not be checked; 2 bad usage or configuration; 3 dry run that
found changes to make (so CI can check a lockfile with a dry run).`;

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
const PUBLIC_HOSTS = new Set(['registry.npmjs.org', 'registry.yarnpkg.com']);
const GAR_RE = /^https:\/\/[a-z0-9-]+-npm\.pkg\.dev\/[^/]+\/[^/]+$/;
const BUILD_RE = /^echo\.(\d+)(?:\.[0-9A-Za-z]+)*$/; // echo.N, echo.N.frntr.M

export class UsageError extends Error {}

// ---------- arguments ----------

export function parseArgs(argv) {
  const a = { apply: false, yarn: true };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const value = () => { if (i + 1 >= argv.length) throw new UsageError(`${k} needs a value`); return argv[++i]; };
    if (k === '--apply') a.apply = true;
    else if (k === '--dry-run') a.apply = false;
    else if (k === '--no-yarn') a.yarn = false;
    else if (k === '--registry') a.registry = value();
    else if (k === '--lockfile') a.lockfile = value();
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new UsageError(`unknown option: ${k}`);
  }
  return a;
}

// ---------- config files ----------

const readIf = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const expandEnv = (s) => s.replace(/\$\{([^}]+)\}/g, (_, v) => process.env[v] ?? '');
const unquote = (s) => s.trim().replace(/^["']|["']$/g, '');

// .npmrc / .yarnrc as key -> value (later files do not override earlier ones).
function iniValues(files) {
  const out = new Map();
  for (const f of files) {
    const text = readIf(f);
    if (text == null) continue;
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([^#;=\s][^=]*?)\s*[=\s]\s*(.+?)\s*$/);
      if (m && !out.has(unquote(m[1]))) out.set(unquote(m[1]), expandEnv(unquote(m[2])));
    }
  }
  return out;
}

// A minimal reader for the .yarnrc.yml settings used here: top-level scalars,
// npmScopes.<scope>.<key> and npmRegistries."<url>".<key>.
function yarnrcValues(files) {
  const out = { top: new Map(), scopes: new Map(), registries: new Map() };
  for (const f of files) {
    const text = readIf(f);
    if (text == null) continue;
    let section = null, entry = null;
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*(#|$)/.test(line)) continue;
      const indent = line.match(/^ */)[0].length;
      const m = line.trim().match(/^("[^"]+"|'[^']+'|[^:]+):\s*(.*)$/);
      if (!m) continue;
      const key = unquote(m[1]), val = m[2] ? expandEnv(unquote(m[2])) : '';
      if (indent === 0) {
        section = key === 'npmScopes' ? 'scopes' : key === 'npmRegistries' ? 'registries' : null;
        if (!section && val && !out.top.has(key)) out.top.set(key, val);
      } else if (section && indent === 2) {
        entry = key.replace(/^@/, '');
        if (!out[section].has(entry)) out[section].set(entry, new Map());
      } else if (section && entry && val && !out[section].get(entry).has(key)) {
        out[section].get(entry).set(key, val);
      }
    }
  }
  return out;
}

// bun's registry from bunfig.toml: `[install]` then `registry = "url"` or
// `registry = { url = "...", token = "..." }` (env references expanded).
function bunfigRegistry(files) {
  for (const f of files) {
    const text = readIf(f);
    if (text == null) continue;
    let inInstall = false;
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('[')) { inInstall = t === '[install]'; continue; }
      if (!inInstall) continue;
      const m = t.match(/^registry\s*=\s*(.+)$/);
      if (!m) continue;
      const v = m[1].trim();
      const field = (k) => { const x = v.match(new RegExp(`\\b${k}\\s*=\\s*"([^"]*)"`)); return x ? expandEnv(x[1].replace(/\$(\w+)/g, '${$1}')) : ''; };
      if (v.startsWith('{')) return { url: field('url'), token: field('token') };
      return { url: expandEnv(unquote(v)), token: '' };
    }
  }
  return null;
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
const normRegistry = (u) => u.replace(/\/+$/, '');

// Settings for the lockfile's project: registry, credentials, private scopes.
export function projectConfig(dir, format, args, env = process.env) {
  const home = os.homedir();
  const npmrc = iniValues([path.join(dir, '.npmrc'), path.join(home, '.npmrc')]);
  const yarnrc = iniValues([path.join(dir, '.yarnrc'), path.join(home, '.yarnrc')]);
  const yml = yarnrcValues([path.join(dir, '.yarnrc.yml'), path.join(home, '.yarnrc.yml')]);

  const bunfig = format === 'bun' ? bunfigRegistry([path.join(dir, 'bunfig.toml'), path.join(env.XDG_CONFIG_HOME || home, '.bunfig.toml')]) : null;

  // The registry the package manager itself uses, first match wins.
  const candidates = [
    [args.registry, '--registry'],
    [env.GAR_REGISTRY, '$GAR_REGISTRY'],
    ...(format === 'yarn-berry' ? [[env.YARN_NPM_REGISTRY_SERVER, '$YARN_NPM_REGISTRY_SERVER'], [yml.top.get('npmRegistryServer'), '.yarnrc.yml']] : []),
    ...(format === 'yarn-classic' ? [[env.YARN_REGISTRY, '$YARN_REGISTRY'], [yarnrc.get('registry'), '.yarnrc']] : []),
    ...(format === 'bun' ? [[env.BUN_CONFIG_REGISTRY, '$BUN_CONFIG_REGISTRY'], [bunfig?.url, 'bunfig.toml']] : []),
    ...(format !== 'yarn-berry' ? [[env.npm_config_registry || env.NPM_CONFIG_REGISTRY, '$npm_config_registry'], [npmrc.get('registry'), '.npmrc']] : []),
  ];
  let [registry, source] = candidates.find(([r]) => r) || [];
  if (!registry) throw new UsageError('No registry found. Pass --registry https://REGION-npm.pkg.dev/PROJECT/REPO');
  // Credentials written into the URL (https://user:pass@host/...), as bunfig.toml often has them.
  let urlAuth = null;
  { const r = new URL(registry); if (r.username) { urlAuth = `Basic ${Buffer.from(`${decodeURIComponent(r.username)}:${decodeURIComponent(r.password)}`).toString('base64')}`; r.username = ''; r.password = ''; registry = r.href; } }
  registry = normRegistry(registry);
  if (!GAR_RE.test(registry) && !env.GAR_REPIN_ANY_REGISTRY) {
    throw new UsageError(`${registry} (${source}) is not a Google Artifact Registry npm repository (https://REGION-npm.pkg.dev/PROJECT/REPO). This script only works through GAR.`);
  }

  // Credentials, most specific first.
  let auth = null, authSource = null;
  const u = new URL(registry + '/');
  const npmKeys = [`//${u.host}${u.pathname}`, `//${u.host}${u.pathname.replace(/\/$/, '')}`, `//${u.host}/`];
  const fromNpmrc = () => {
    for (const k of npmKeys) {
      if (npmrc.get(`${k}:_authToken`)) return [`Bearer ${npmrc.get(`${k}:_authToken`)}`, '.npmrc _authToken'];
      if (npmrc.get(`${k}:_auth`)) return [`Basic ${npmrc.get(`${k}:_auth`)}`, '.npmrc _auth'];
      if (npmrc.get(`${k}:username`) && npmrc.get(`${k}:_password`)) {
        const pass = Buffer.from(npmrc.get(`${k}:_password`), 'base64').toString();
        return [`Basic ${Buffer.from(`${npmrc.get(`${k}:username`)}:${pass}`).toString('base64')}`, '.npmrc username/_password'];
      }
    }
    return null;
  };
  const fromYml = () => {
    const reg = [...yml.registries].find(([k]) => normRegistry(k.replace(/^https?:/, '')) === normRegistry(`//${u.host}${u.pathname}`))?.[1];
    for (const m of [reg, yml.top].filter(Boolean)) {
      if (m.get('npmAuthToken')) return [`Bearer ${m.get('npmAuthToken')}`, '.yarnrc.yml npmAuthToken'];
      if (m.get('npmAuthIdent')) {
        const id = m.get('npmAuthIdent');
        return [`Basic ${id.includes(':') ? Buffer.from(id).toString('base64') : id}`, '.yarnrc.yml npmAuthIdent'];
      }
    }
    return null;
  };
  if (env.GAR_TOKEN) [auth, authSource] = [`Bearer ${env.GAR_TOKEN}`, '$GAR_TOKEN'];
  else if (urlAuth) [auth, authSource] = [urlAuth, `the registry URL (${source})`];
  else if (bunfig?.token && (!bunfig.url || normRegistry(bunfig.url.replace(/\/\/[^@/]*@/, '//')) === registry)) [auth, authSource] = [`Bearer ${bunfig.token}`, 'bunfig.toml token'];
  else [auth, authSource] = (format === 'yarn-berry' ? fromYml() || fromNpmrc() : fromNpmrc() || fromYml()) || [null, null];
  if (!auth && !env.GAR_REPIN_NO_GCLOUD) {
    try {
      const t = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (t) [auth, authSource] = [`Bearer ${t}`, 'gcloud'];
    } catch { /* no gcloud */ }
  }

  // Scopes that install from another registry are private: never looked up or changed. Compared by
  // URL, not host: every GAR repo in a region shares one host.
  const other = (r) => normRegistry(r.replace(/\/\/[^@/]*@/, '//')) !== registry;
  const privateScopes = new Map();
  for (const [k, v] of npmrc) {
    const m = k.match(/^@([^:]+):registry$/);
    if (m && other(v)) privateScopes.set(m[1], normRegistry(v));
  }
  for (const [scope, m] of yml.scopes) {
    const r = m.get('npmRegistryServer');
    if (r && other(r)) privateScopes.set(scope, normRegistry(r));
  }
  return { registry, source, auth, authSource, privateScopes, env };
}

// ---------- lockfile formats ----------
//
// Each format: list(text) -> [{ name, version, url, integrity }] for every
// registry entry (url is '' when the lockfile leaves it to the registry), and
// rewrite(text, changes) -> text, where changes maps "name@version" to
// { url, integrity, shasum }.

export function detectFormat(file, text) {
  const base = path.basename(file);
  if (base === 'package-lock.json' || base === 'npm-shrinkwrap.json') return 'npm';
  if (base === 'pnpm-lock.yaml') return 'pnpm';
  if (base === 'bun.lock' || base === 'bun.lockb') return 'bun';
  if (base === 'yarn.lock') return /^__metadata:/m.test(text) ? 'yarn-berry' : 'yarn-classic';
  throw new UsageError(`unsupported lockfile: ${base}`);
}

const isRegistryUrl = (u) => /^https?:\/\//.test(u || '');
// A registry package: a registry URL, or none at all with a hash (npm leaves
// the URL out with omit-lockfile-registry-resolved). Not links, bundled or
// git/file dependencies.
const npmRegistryEntry = (e) => e.version && !e.link && !e.inBundle && !e.bundled && (e.resolved ? isRegistryUrl(e.resolved) : Boolean(e.integrity));
const npmName = (key, e) => e.name || key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);

const npm = {
  list(text) {
    const lock = JSON.parse(text);
    if ((lock.lockfileVersion || 1) < 2) throw new UsageError('This lockfile is lockfileVersion 1. Upgrade it with npm 7+ (npm install --package-lock-only) first.');
    const out = [];
    for (const [key, e] of Object.entries(lock.packages || {})) {
      if (!key || !npmRegistryEntry(e)) continue;
      out.push({ name: npmName(key, e), version: e.version, url: e.resolved, integrity: e.integrity || '' });
    }
    return out;
  },
  rewrite(text, changes) {
    const lock = JSON.parse(text);
    const indent = text.match(/^\{\n([ \t]+)"/)?.[1] ?? '  ';
    const repin = (e, id) => {
      const c = changes.get(id);
      if (c && npmRegistryEntry(e)) { e.resolved = c.url; e.integrity = c.integrity; }
    };
    for (const [key, e] of Object.entries(lock.packages || {})) {
      if (key && !e.link && e.version) repin(e, `${npmName(key, e)}@${e.version}`);
    }
    // lockfileVersion 2 also keeps the npm 6 "dependencies" tree.
    const walk = (deps) => {
      for (const [name, e] of Object.entries(deps || {})) {
        if (e.version) repin(e, `${name}@${e.version}`);
        walk(e.dependencies);
      }
    };
    walk(lock.dependencies);
    return JSON.stringify(lock, null, indent) + (text.endsWith('\n') ? '\n' : '');
  },
};

// pnpm (v6+): "  name@version:" or "  /name@version(peer):" under packages:,
// with "    resolution: {integrity: ..., tarball: ...}" (or a multi-line form).
function pnpmIdentity(header) {
  let key = unquote(header.trim().replace(/:$/, ''));
  key = key.replace(/\(.*$/, '').replace(/^\//, '');
  if (/^(file|link|workspace|github|https?|git\+[a-z]+):/.test(key) || /@(file|link|workspace|github|https?|git\+[a-z]+):/.test(key)) return null;
  const at = key.lastIndexOf('@');
  if (at <= 0) return null;
  return { name: key.slice(0, at), version: key.slice(at + 1) };
}
function pnpmEntries(text) {
  const lines = text.split('\n');
  const major = parseFloat((text.match(/^lockfileVersion:\s*'?([\d.]+)/m) || [])[1] || '0');
  if (major && major < 6) throw new UsageError(`pnpm lockfileVersion ${major} is not supported; upgrade pnpm (v8+) first.`);
  const entries = [];
  let inPackages = false, cur = null;
  const finish = () => { if (cur) entries.push(cur); cur = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) { finish(); inPackages = /^packages:\s*$/.test(line); continue; }
    if (!inPackages) continue;
    if (/^  \S/.test(line)) { finish(); const id = pnpmIdentity(line); cur = id && { ...id, start: i, end: i, res: null, resEnd: null, url: '', integrity: '', skip: false }; continue; }
    if (!cur) continue;
    cur.end = i;
    if (/^    resolution:/.test(line)) {
      cur.res = i; cur.resEnd = i;
      const inline = line.slice(line.indexOf(':') + 1);
      const grab = (s) => {
        if (/directory:|repo:|type:\s*git/.test(s)) cur.skip = true;
        const t = s.match(/tarball:\s*([^,}\s]+)/); if (t) cur.url = unquote(t[1]);
        const g = s.match(/integrity:\s*([^,}\s]+)/); if (g) cur.integrity = unquote(g[1]);
      };
      grab(inline);
      if (!inline.trim()) while (i + 1 < lines.length && /^      \S/.test(lines[i + 1])) { grab(lines[++i]); cur.resEnd = i; cur.end = i; }
    }
  }
  finish();
  return entries.filter((e) => e.res != null && !e.skip && e.integrity && (!e.url || isRegistryUrl(e.url)));
}
const pnpm = {
  list: (text) => pnpmEntries(text).map(({ name, version, url, integrity }) => ({ name, version, url, integrity })),
  rewrite(text, changes) {
    const lines = text.split('\n');
    for (const e of pnpmEntries(text).reverse()) {
      const c = changes.get(`${e.name}@${e.version}`);
      if (!c) continue;
      lines.splice(e.res, e.resEnd - e.res + 1, `    resolution: {integrity: ${c.integrity}, tarball: ${c.url}}`);
    }
    return lines.join('\n');
  },
};

// yarn classic: 'name@range, name@range:' blocks with version/resolved/integrity.
const YARN1_BLOCK = /^(\S[^\n]*):\n((?:  [^\n]*\n?)+)/gm;
function yarn1Name(header) {
  let spec = header.split(', ')[0].replace(/^"|"$/g, '');
  const alias = spec.indexOf('@npm:');
  if (alias > 0) spec = spec.slice(alias + 5);
  return spec.slice(0, spec.lastIndexOf('@'));
}
const yarnClassic = {
  list(text) {
    const out = [];
    for (const m of text.matchAll(YARN1_BLOCK)) {
      const v = m[2].match(/^  version "([^"]+)"/m), r = m[2].match(/^  resolved "([^"#]+)(?:#[^"]*)?"/m);
      if (v && r && isRegistryUrl(r[1])) out.push({ name: yarn1Name(m[1]), version: v[1], url: r[1], integrity: (m[2].match(/^  integrity (\S+)/m) || [])[1] || '' });
    }
    return out;
  },
  rewrite(text, changes) {
    return text.replace(YARN1_BLOCK, (block, header, body) => {
      const v = body.match(/^  version "([^"]+)"/m);
      const c = v && changes.get(`${yarn1Name(header)}@${v[1]}`);
      if (!c || !/^  resolved "https?:/m.test(body)) return block;
      body = body.replace(/^  resolved "[^"]*"/m, `  resolved "${c.url}${c.shasum ? '#' + c.shasum : ''}"`);
      body = /^  integrity /m.test(body) ? body.replace(/^  integrity \S+/m, `  integrity ${c.integrity}`) : body;
      return `${header}:\n${body}`;
    });
  },
};

// yarn berry: '  resolution: "name@npm:1.2.3"', then "::__archiveUrl=<encoded url>" once pinned.
// Its checksum hashes yarn's own cache archive, so it is dropped and yarn fills it in.
const BERRY_RES = /^  resolution: "((?:@[^/@"]+\/)?[^@"]+)@npm:([^":]+)(?:::__archiveUrl=([^"&]*))?[^"]*"$/;
const yarnBerry = {
  list(text) {
    const out = [];
    for (const line of text.split('\n')) {
      const m = line.match(BERRY_RES);
      if (m) out.push({ name: m[1], version: m[2], url: m[3] ? decodeURIComponent(m[3]) : '', integrity: '' });
    }
    return out;
  },
  rewrite(text, changes) {
    const lines = text.split('\n');
    let dropChecksum = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^\S/.test(lines[i]) || lines[i] === '') dropChecksum = false;
      const m = lines[i].match(BERRY_RES);
      const c = m && changes.get(`${m[1]}@${m[2]}`);
      if (c) { lines[i] = `  resolution: "${m[1]}@npm:${m[2]}::__archiveUrl=${encodeURIComponent(c.url)}"`; dropChecksum = true; continue; }
      if (dropChecksum && /^  checksum: /.test(lines[i])) { lines.splice(i, 1); i--; }
    }
    return lines.join('\n');
  },
};

// bun: '"key": ["name@version", "url", { ... }, "sha512-..."],'
const BUN_LINE = /^(\s*"[^"]+": \[")((?:@[^/@"]+\/)?[^@"]+)@([^"]+)(", ")([^"]*)(", \{.*\}, ")(sha512-[^"]+)("\],?)$/;
const bun = {
  list(text) {
    const out = [];
    for (const line of text.split('\n')) {
      const m = line.match(BUN_LINE);
      if (m && !/^(file|link|workspace|github|git)/.test(m[3])) out.push({ name: m[2], version: m[3], url: m[5], integrity: m[7] });
    }
    return out;
  },
  rewrite(text, changes) {
    return text.split('\n').map((line) => {
      const m = line.match(BUN_LINE);
      const c = m && changes.get(`${m[2]}@${m[3]}`);
      return c ? `${m[1]}${m[2]}@${m[3]}${m[4]}${c.url}${m[6]}${c.integrity}${m[8]}` : line;
    }).join('\n');
  },
};

export const FORMATS = { npm, pnpm, 'yarn-classic': yarnClassic, 'yarn-berry': yarnBerry, bun };

// ---------- registry ----------

// The build part of a key or a tarball filename, e.g. "echo.2" or "echo.2.frntr.1", or null.
export function buildOf(version, keyOrFile) {
  const k = keyOrFile.replace(/\.tgz$/, '');
  const at = k.lastIndexOf(`${version}-`);
  if (at < 0) return null;
  const b = k.slice(at + version.length + 1);
  return BUILD_RE.test(b) ? b : null;
}

// Which key a lockfile entry downloads: the build, or null for anything else.
function currentBuild(entry) {
  if (!entry.url) return null;
  const file = decodeURIComponent(new URL(entry.url).pathname.split('/').pop());
  const base = entry.name.split('/').pop();
  return file.startsWith(`${base}-`) ? buildOf(entry.version, file) : null;
}

// The proxy to use for url, from $HTTPS_PROXY / $HTTP_PROXY / $ALL_PROXY
// (any case), unless $NO_PROXY covers its host; or null.
export function proxyFor(url, env) {
  const u = new URL(url);
  const pick = (...names) => names.map((n) => env[n] || env[n.toLowerCase()]).find(Boolean);
  const p = u.protocol === 'https:' ? pick('HTTPS_PROXY', 'ALL_PROXY') : pick('HTTP_PROXY', 'ALL_PROXY');
  if (!p) return null;
  const host = u.hostname.toLowerCase();
  const no = (pick('NO_PROXY') || '').split(',').map((n) => n.trim().toLowerCase().replace(/:\d+$/, '')).filter(Boolean);
  if (no.some((n) => n === '*' || host === n.replace(/^\./, '') || host.endsWith(n.startsWith('.') ? n : `.${n}`))) return null;
  return new URL(p.includes('://') ? p : `http://${p}`);
}

// A connection to url's host through the proxy's CONNECT tunnel.
function tunnel(proxy, u) {
  return new Promise((resolve, reject) => {
    const port = u.port || (u.protocol === 'https:' ? 443 : 80);
    const headers = { host: `${u.hostname}:${port}` };
    if (proxy.username) headers['proxy-authorization'] = 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
    const req = (proxy.protocol === 'https:' ? https : http).request({
      host: proxy.hostname, port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80), method: 'CONNECT', path: `${u.hostname}:${port}`, headers,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(new Error(`the proxy ${proxy.host} answered HTTP ${res.statusCode}`));
    });
    req.on('error', (err) => reject(new Error(`could not reach the proxy ${proxy.host}: ${err.message}`)));
    req.setTimeout(60000, () => req.destroy(new Error('the proxy did not answer')));
    req.end();
  });
}

// GETs url as JSON, following redirects (GAR answers with a 307 to its
// download URL); null on 404. Credentials go only to the original host.
export async function getJSON(url, auth, env = process.env, hops = 0) {
  const u = new URL(url);
  const proxy = proxyFor(url, env);
  const opts = { headers: { accept: 'application/json', ...(auth ? { authorization: auth } : {}) } };
  if (proxy) {
    const socket = await tunnel(proxy, u);
    opts.agent = false;
    opts.createConnection = () => (u.protocol === 'https:' ? tls.connect({ socket, servername: u.hostname }) : socket);
  }
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? https : http).get(u, opts, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (hops >= 5) return reject(new Error('too many redirects'));
        const next = new URL(res.headers.location, u);
        return resolve(getJSON(next.href, next.host === u.host ? auth : null, env, hops + 1));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 404) return resolve(null);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const retryAfter = Number(res.headers['retry-after']) * 1000 || undefined;
          return reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode, retryAfter }));
        }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('timed out')));
  });
}

// getJSON, retried with backoff when GAR is busy (429, 5xx) or the
// connection fails; other answers (401, 403, 404) are final.
export async function getJSONRetry(url, auth, env, { tries = 4, wait = 500 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await getJSON(url, auth, env); }
    catch (err) {
      const busy = !err.status || err.status === 429 || err.status >= 500;
      if (!busy || attempt >= tries) throw err;
      await new Promise((r) => setTimeout(r, Math.min(err.retryAfter ?? wait * 2 ** (attempt - 1), 10000)));
    }
  }
}

async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

// Whether two SRI strings agree on a hash algorithm they both carry; true
// when they share none (e.g. an old sha1-only entry), since that proves nothing.
function sameHash(a, b) {
  const parse = (s) => new Map(String(s).split(/\s+/).filter(Boolean).map((h) => [h.slice(0, h.indexOf('-')), h]));
  const x = parse(a), y = parse(b);
  const common = [...x.keys()].filter((k) => y.has(k));
  return common.length === 0 || common.every((k) => x.get(k) === y.get(k));
}

// Decides, for each locked name@version, what the lockfile should say, the
// way generating it against this registry would: the build the registry
// names for this tenant (dist-tag echo-<version>), else the plain version,
// with the URL and hash as listed. Entries are left alone when they already
// say that, or when they are a plain version from a public registry. Returns
// { changes: Map(id -> {url, integrity, shasum, from, to, kind}), current: [ids],
// problems: [[id or name, reason]], otherHosts: Map(host -> count),
// checked, anyBuilds }. kind: build (to an Echo build), plain (an Echo build no
// longer named, back to plain), upstream (the lockfile's hash is not this
// registry's for a plain version: now upstream's), move (same file, this repository's URL).
export async function plan(entries, cfg) {
  const host = new URL(cfg.registry).host;
  const base = cfg.registry.replace(/\/+$/, '') + '/';
  const byId = new Map(), otherHosts = new Map();
  for (const e of entries) {
    const h = e.url ? hostOf(e.url) : '';
    if (e.url && !PUBLIC_HOSTS.has(h) && h !== host) { otherHosts.set(h, (otherHosts.get(h) || 0) + 1); continue; } // another registry's package
    const scope = e.name.startsWith('@') ? e.name.slice(1, e.name.indexOf('/')) : null;
    if (scope && cfg.privateScopes.has(scope)) continue;
    const id = `${e.name}@${e.version}`;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(e);
  }
  const names = [...new Set([...byId.values()].map((es) => es[0].name))];
  const packuments = new Map(), problems = [];
  let denied = null;
  await pool(names, 8, async (name) => {
    try {
      const pk = await getJSONRetry(`${cfg.registry}/${name.replace('/', '%2F')}`, cfg.auth, cfg.env, cfg.retry);
      if (pk) packuments.set(name, pk); else problems.push([name, 'HTTP 404: this registry does not have it']);
    }
    catch (err) { problems.push([name, err.message]); if (err.status === 401 || err.status === 403) denied = err.status; }
  });
  if (denied) throw new UsageError(`The registry refused the request (HTTP ${denied}). Check the credentials (${cfg.authSource || 'none found'}).`);

  const changes = new Map(), current = [];
  const anyBuilds = [...packuments.values()].some((pk) => Object.keys(pk?.['dist-tags'] || {}).some((t) => t.startsWith('echo-')));
  for (const [id, es] of byId) {
    const { name, version } = es[0];
    const pk = packuments.get(name);
    if (!pk?.versions) continue;
    const nowBuild = es.map(currentBuild).find(Boolean) || null;
    const tagged = pk['dist-tags']?.[`echo-${version}`];
    const plain = pk.versions[version];
    if (!tagged && !plain) { problems.push([id, 'this registry does not list this version (it was only ever an Echo build); move the dependency to a version it lists']); continue; }
    // Another repository on this host, e.g. the GAR repo the project used before. Every GAR repo in a
    // region shares the host, so this may also be a private repo: move an entry only when this registry
    // has a file with its hash for this version (the same package), else report it and leave it.
    const away = es.filter((e) => e.url && hostOf(e.url) === host && !e.url.startsWith(base));
    if (away.length) {
      const files = Object.entries(pk.versions).filter(([k]) => k === version || k.startsWith(`${version}-echo.`)).map(([, x]) => x?.dist?.integrity).filter(Boolean);
      const unknown = away.find((e) => !e.integrity || !files.some((h) => sameHash(e.integrity, h)));
      if (unknown) { problems.push([id, `it comes from ${unknown.url.split('/').slice(0, 5).join('/')}, and this registry has no file with the same hash for it (a private package, or an Echo build it no longer lists); left as it is`]); continue; }
    }
    const elsewhere = away.length > 0;
    // A plain version whose hash is not this registry's: typically Echo's bytes from the old GAR view.
    const stale = !tagged && !nowBuild && plain?.dist?.integrity && es.some((e) => e.integrity && !sameHash(e.integrity, plain.dist.integrity));
    const target = tagged || (nowBuild || elsewhere || stale ? version : null);
    if (!target) continue;
    const v = pk.versions[target];
    if (!v?.dist?.tarball || !v.dist.integrity) continue;
    if (es.every((e) => e.url === v.dist.tarball && (!e.integrity || sameHash(e.integrity, v.dist.integrity)))) {
      if (tagged) current.push(id);
      continue;
    }
    const kind = tagged ? 'build' : nowBuild ? 'plain' : stale ? 'upstream' : 'move';
    changes.set(id, { url: v.dist.tarball, integrity: v.dist.integrity, shasum: v.dist.shasum || '', from: nowBuild ? `${version}-${nowBuild}` : version, to: target, kind });
  }
  return { changes, current, problems, otherHosts, checked: byId.size, anyBuilds };
}

// Whether a yarn project commits its packages (zero-installs): .yarn/cache or .pnp.cjs in git.
function commitsYarnInstall(dir) {
  return ['.yarn/cache', '.pnp.cjs'].some((p) => spawnSync('git', ['-C', dir, 'ls-files', '--error-unmatch', p], { stdio: 'ignore', shell: process.platform === 'win32' }).status === 0);
}

// ---------- bun.lockb ----------

// bun.lockb as bun.lock text, converted by bun itself (`--save-text-lockfile
// --frozen-lockfile --lockfile-only`: no versions change, nothing installed)
// in a scratch copy of the project's package.json files and config, so the
// project itself is not touched.
export function textFromBunLockb(lockfile, env = process.env) {
  const dir = path.dirname(lockfile);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gar-repin-lockb-'));
  try {
    const copy = (rel) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.copyFileSync(path.join(dir, rel), path.join(tmp, rel)); };
    const walk = (rel, depth) => {
      for (const it of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const r = path.join(rel, it.name);
        if (it.isDirectory() && depth < 8 && !['node_modules', '.git'].includes(it.name)) walk(r, depth + 1);
        else if (it.isFile() && it.name === 'package.json') copy(r);
      }
    };
    walk('', 0);
    for (const f of ['bun.lockb', 'bunfig.toml', '.npmrc']) if (fs.existsSync(path.join(dir, f))) copy(f);
    const r = spawnSync('bun', ['install', '--save-text-lockfile', '--frozen-lockfile', '--lockfile-only'], { cwd: tmp, encoding: 'utf8', env, shell: process.platform === 'win32' });
    if (r.error) throw new UsageError('bun.lockb is bun\'s binary lockfile; reading it needs bun (1.2 or newer) on the PATH.');
    if (r.status !== 0 || !fs.existsSync(path.join(tmp, 'bun.lock'))) {
      throw new UsageError(`bun could not convert bun.lockb to text (needs bun 1.2+, and bun.lockb must match package.json; run 'bun install' first):\n${(r.stderr || r.stdout || '').trim()}`);
    }
    return fs.readFileSync(path.join(tmp, 'bun.lock'), 'utf8');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- main ----------

const idsOf = (entries) => [...new Set(entries.map((e) => `${e.name}@${e.version}`))].sort().join('\n');
const FROZEN = { npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', 'yarn-classic': 'yarn install --frozen-lockfile', 'yarn-berry': 'yarn install --immutable', bun: 'bun install --frozen-lockfile' };

export async function run(argv, { cwd = process.cwd(), log = console.log, env = process.env } = {}) {
  const args = parseArgs(argv);
  if (args.help) { log(USAGE); return 0; }
  let lockfile = args.lockfile && path.resolve(cwd, args.lockfile);
  if (!lockfile) {
    let found = LOCKFILES.filter((f) => fs.existsSync(path.join(cwd, f)));
    if (found.includes('bun.lock')) found = found.filter((f) => f !== 'bun.lockb'); // bun uses bun.lock when both exist
    if (!found.length) throw new UsageError(`No lockfile in ${cwd} (looked for ${LOCKFILES.join(', ')}).`);
    if (found.length > 1) throw new UsageError(`Found more than one lockfile (${found.join(', ')}). Pick one with --lockfile.`);
    lockfile = path.join(cwd, found[0]);
  }
  // bun's old binary lockfile is read through bun's own text conversion, made in a scratch copy.
  const binary = path.basename(lockfile) === 'bun.lockb';
  let text = binary ? textFromBunLockb(lockfile, env) : fs.readFileSync(lockfile, 'utf8');
  // Windows line endings (core.autocrlf): parse with \n, write back as found.
  const crlf = text.includes('\r\n');
  if (crlf) text = text.replace(/\r\n/g, '\n');
  const eol = (s) => (crlf ? s.replace(/\n/g, '\r\n') : s);
  const format = detectFormat(lockfile, text);
  const fmt = FORMATS[format];
  const cfg = projectConfig(path.dirname(lockfile), format, args, env);
  const entries = fmt.list(text);

  log(`Lockfile  ${path.relative(cwd, lockfile) || lockfile} (${format}${binary ? ', binary: read as bun.lock' : ''})`);
  log(`Registry  ${cfg.registry} (${cfg.source}; credentials: ${cfg.authSource || 'none'})`);
  if (cfg.privateScopes.size) log(`Not checking scopes with their own registry: ${[...cfg.privateScopes.keys()].map((s) => '@' + s).join(' ')}`);
  const p = await plan(entries, cfg);
  log(`Checked ${p.checked} package versions.`);
  log('');
  for (const [h, n] of p.otherHosts) log(`Not checked: ${n} entr${n === 1 ? 'y' : 'ies'} from another registry (${h}).`);
  if (p.checked && !p.anyBuilds) {
    log('None of these packages has an Echo build listed. If you expected some, check that this GAR');
    log("repository's upstream is https://npm-gar.echohq.com/artifactory/api/npm/npm (npm.echohq.com does not list them).");
  }
  for (const [what, reason] of p.problems) log(`Could not check ${what} (${reason}); left as it is.`);
  const rows = [...p.changes].filter(([, c]) => c.kind !== 'move').sort(([a], [b]) => a.localeCompare(b));
  if (rows.length) {
    log(`${rows.length} to update (the version in the lockfile stays the same):`);
    const w = Math.max(...rows.map(([id]) => id.length));
    for (const [id, c] of rows) log(`  ${id.padEnd(w)}  ${c.kind === 'upstream' ? `${c.from} -> ${c.to} upstream's file (no Echo build of it here; the lockfile had another hash)` : `${c.from} -> ${c.to}`}`);
  }
  const moved = p.changes.size - rows.length;
  if (moved) log(`${moved} more point at another repository on ${new URL(cfg.registry).host}; they move to ${cfg.registry} (same files).`);
  if (p.current.length) log(`${p.current.length} already on the right Echo build.`);
  const failed = p.problems.length ? 1 : 0;
  if (!p.changes.size) { log('Nothing to change.'); return failed; }
  if (!args.apply) { log('\nDry run, nothing was changed. Run again with --apply to update the lockfile.'); return failed || 3; }

  const updated = fmt.rewrite(text, p.changes);
  // Safety nets: no version may change, and every change must have landed.
  if (idsOf(fmt.list(updated)) !== idsOf(entries)) throw new Error('The rewrite would change which package versions the lockfile uses, so nothing was saved. Please report this.');
  const missing = [...p.changes].filter(([, c]) => !updated.includes(c.url) && !updated.includes(encodeURIComponent(c.url)));
  if (missing.length) throw new Error(`Could not rewrite ${missing.map(([id]) => id).join(', ')}, so nothing was saved. Please report this.`);

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  let backup = `${lockfile}.repin-bak-${stamp}`;
  for (let n = 2; fs.existsSync(backup); n++) backup = `${lockfile}.repin-bak-${stamp}-${n}`;
  if (binary) {
    // bun.lock takes the binary lockfile's place, the way `bun install --save-text-lockfile` does it.
    fs.renameSync(lockfile, backup);
    lockfile = path.join(path.dirname(lockfile), 'bun.lock');
    fs.writeFileSync(lockfile, updated);
    log(`\nbun.lockb became bun.lock (bun's text format, which bun uses from now on).`);
  } else {
    fs.copyFileSync(lockfile, backup);
    fs.writeFileSync(lockfile, eol(updated));
  }

  if (format === 'yarn-berry' && args.yarn) {
    log('\nAsking yarn to fill in the checksums (this does not change any version)...');
    const corepack = spawnSync('corepack', ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' }).status === 0;
    const [cmd, cmdArgs] = corepack ? ['corepack', ['yarn', 'install', '--mode=update-lockfile']] : ['yarn', ['install', '--mode=update-lockfile']];
    const r = spawnSync(cmd, cmdArgs, { cwd: path.dirname(lockfile), encoding: 'utf8', env: { ...env, YARN_ENABLE_IMMUTABLE_INSTALLS: '0' }, shell: process.platform === 'win32' });
    const after = fs.readFileSync(lockfile, 'utf8').replace(/\r\n/g, '\n');
    if (r.status !== 0 || idsOf(fmt.list(after)) !== idsOf(entries)) {
      fs.copyFileSync(backup, lockfile);
      throw new Error(`yarn could not fill in the checksums${r.status === 0 ? ' without changing versions (are package.json and yarn.lock in sync?)' : ''}; the lockfile was put back.\n${(r.stdout || '') + (r.stderr || '')}`);
    }
  } else if (format === 'yarn-berry') {
    log("\nNow run 'yarn install --mode=update-lockfile' so yarn fills in the checksums.");
  }
  log(`\nUpdated ${path.basename(lockfile)}. The previous version is saved as ${path.basename(backup)}.`);
  if (format === 'yarn-berry' && commitsYarnInstall(path.dirname(lockfile))) {
    // Zero-installs: the packages themselves are committed, and --mode=update-lockfile does not refresh them.
    log('This project commits .yarn/cache (or .pnp.cjs): run a full `yarn install` and commit those changes too,');
    log('or `yarn install --immutable --immutable-cache` fails in CI.');
  }
  // The version did not change, only the file: pnpm and bun keep what they already installed or cached for it.
  if (format === 'pnpm') {
    log('Before installing here, delete node_modules: pnpm keeps an installed package of the same version.');
  } else if (format === 'bun') {
    log('Before installing, run `bun pm cache rm` and delete node_modules: bun keeps an installed or cached');
    log('package of the same version. In CI, do not restore a bun cache saved before this change.');
  }
  log(`Check it with: ${FROZEN[format]}`);
  if (p.problems.length) log('\nSome packages could not be checked (see above); fix that and run it again.');
  return p.problems.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  run(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(err instanceof UsageError ? err.message : `Error: ${err.message}`);
    process.exit(err instanceof UsageError ? 2 : 1);
  });
}
