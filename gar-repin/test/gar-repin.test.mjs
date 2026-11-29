// Tests for gar-repin against a fake GAR repository. Run: node --test gar-repin/test/gar-repin.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { FORMATS, run } from '../gar-repin.mjs';

const sri = (s) => 'sha512-' + crypto.createHash('sha512').update(s).digest('base64');
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const TOKEN = 'test-token';

// The fake GAR repo serves packuments shaped like the GAR mount's view: the
// plain version is upstream's, each Echo build its own `-echo.N` key, and the
// dist-tag echo-<version> names the build for this tenant.
let server, REG, requests = [], busyLeft = 0;
const packuments = {};
function pkg(name, versions, tags = {}) {
  const base = name.split('/').pop();
  const vs = {};
  for (const v of versions) vs[v] = { name, version: v, dist: { tarball: `${REG}/${name}/-/${base}-${v}.tgz`, integrity: sri(`${name}@${v}`), shasum: sha1(`${name}@${v}`) } };
  packuments[name] = { name, 'dist-tags': { latest: versions[0], ...tags }, versions: vs };
}

before(async () => {
  server = http.createServer((req, res) => {
    requests.push(req.url);
    // Like GAR: metadata requests are redirected (307, relative Location) to a download URL.
    if (!req.url.startsWith('/dl/')) { res.writeHead(307, { location: `/dl${req.url}` }); return res.end(); }
    req.url = req.url.slice('/dl'.length);
    if (req.headers.authorization !== `Bearer ${TOKEN}` && !req.url.includes('/basic/')) { res.writeHead(401); return res.end(); }
    if (req.url.includes('/basic/') && req.headers.authorization !== 'Basic ' + Buffer.from('oauth2accesstoken:secret').toString('base64')) { res.writeHead(401); return res.end(); }
    const name = decodeURIComponent(req.url.replace(/^\/(proj\/repo|basic\/repo)\//, ''));
    if (name === 'busy' && busyLeft-- > 0) { res.writeHead(busyLeft % 2 ? 429 : 503, { 'retry-after': '0' }); return res.end(); }
    const p = packuments[name];
    if (!p) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(p));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  REG = `http://127.0.0.1:${server.address().port}/proj/repo`;
  pkg('tar', ['7.5.22', '7.5.22-echo.1', '7.5.22-echo.2'], { 'echo-7.5.22': '7.5.22-echo.2' });
  pkg('minimatch', ['9.0.9', '9.0.9-echo.1'], { 'echo-9.0.9': '9.0.9-echo.1' });
  pkg('@scope/fr', ['1.0.0', '1.0.0-echo.2', '1.0.0-echo.2.frntr.1'], { 'echo-1.0.0': '1.0.0-echo.2.frntr.1' });
  pkg('lodash', ['4.17.21']);
  pkg('gone', ['2.0.0', '2.0.0-echo.1']); // its Echo build is no longer the named one (no echo- tag)
  pkg('busy', ['1.0.0', '1.0.0-echo.1'], { 'echo-1.0.0': '1.0.0-echo.1' }); // answers 429/503 a few times first
  pkg('file-type', ['16.5.4', '16.5.4-echo.1'], { 'echo-16.5.4': '16.5.4-echo.1' }); // names that start like a pnpm protocol
  pkg('https-proxy-agent', ['7.0.2', '7.0.2-echo.1'], { 'echo-7.0.2': '7.0.2-echo.1' });
  pkg('echoonly', ['2.0.0']); // 1.0.0 existed only as an Echo build, so this view does not list it
});
after(() => { server.closeAllConnections(); server.close(); });

const ENV = () => ({ GAR_TOKEN: TOKEN, GAR_REPIN_ANY_REGISTRY: '1', GAR_REPIN_NO_GCLOUD: '1', PATH: process.env.PATH, HOME: os.tmpdir() });
const up = (name, v) => ({ url: `${REG}/${name}/-/${name.split('/').pop()}-${v}.tgz`, integrity: sri(`${name}@${v}`) });

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gar-repin-'));
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}
async function repin(dir, argv = [], env = ENV()) {
  const out = [];
  const code = await run(['--registry', REG, ...argv], { cwd: dir, log: (s) => out.push(s), env });
  return { code, out: out.join('\n') };
}

// ---------- npm ----------

function npmLock(entries) {
  const packages = { '': { name: 't', version: '1.0.0' } };
  const dependencies = {};
  for (const [name, v, u = up(name, v)] of entries) {
    packages[`node_modules/${name}`] = { version: v, resolved: u.url, integrity: u.integrity };
    dependencies[name] = { version: v, resolved: u.url, integrity: u.integrity };
  }
  return JSON.stringify({ name: 't', lockfileVersion: 2, requires: true, packages, dependencies }, null, 2) + '\n';
}

test('npm: plain versions move to the build the registry names; the version stays plain', async () => {
  const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22'], ['minimatch', '9.0.9'], ['lodash', '4.17.21']]) });
  const dry = await repin(dir);
  assert.match(dry.out, /tar@7\.5\.22 +7\.5\.22 -> 7\.5\.22-echo\.2/);
  assert.match(dry.out, /Dry run/);
  assert.equal(fs.readdirSync(dir).length, 1, 'a dry run writes nothing');

  await repin(dir, ['--apply']);
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  for (const e of [lock.packages['node_modules/tar'], lock.dependencies.tar]) {
    assert.equal(e.version, '7.5.22');
    assert.equal(e.resolved, up('tar', '7.5.22-echo.2').url);
    assert.equal(e.integrity, sri('tar@7.5.22-echo.2'));
  }
  assert.equal(lock.packages['node_modules/minimatch'].resolved, up('minimatch', '9.0.9-echo.1').url);
  assert.deepEqual(lock.packages['node_modules/lodash'], { version: '4.17.21', ...{ resolved: up('lodash', '4.17.21').url, integrity: up('lodash', '4.17.21').integrity } });
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('package-lock.json.repin-bak-')), 'backup kept');

  const again = await repin(dir, ['--apply']);
  assert.match(again.out, /2 already on the right Echo build/);
  assert.match(again.out, /Nothing to change/);
});

test('npm: a Frontier tenant gets the Frontier build the registry names', async () => {
  const dir = project({ 'package-lock.json': npmLock([['@scope/fr', '1.0.0']]) });
  await repin(dir, ['--apply']);
  const e = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages['node_modules/@scope/fr'];
  assert.equal(e.resolved, up('@scope/fr', '1.0.0-echo.2.frntr.1').url);
  assert.equal(e.version, '1.0.0');
});

test('npm: a lockfile written under the old mount (Echo hash under the plain URL) is fixed', async () => {
  const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22', { url: up('tar', '7.5.22').url, integrity: sri('tar@7.5.22-echo.1') }]]) });
  await repin(dir, ['--apply']);
  const e = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages['node_modules/tar'];
  assert.equal(e.resolved, up('tar', '7.5.22-echo.2').url);
  assert.equal(e.integrity, sri('tar@7.5.22-echo.2'));
});

test('npm: an older build moves to the named one; a build no longer named goes back to the plain version', async () => {
  const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22', up('tar', '7.5.22-echo.1')], ['gone', '2.0.0', up('gone', '2.0.0-echo.1')]]) });
  const r = await repin(dir, ['--apply']);
  assert.match(r.out, /tar@7\.5\.22 +7\.5\.22-echo\.1 -> 7\.5\.22-echo\.2/);
  assert.match(r.out, /gone@2\.0\.0 +2\.0\.0-echo\.1 -> 2\.0\.0/);
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['node_modules/gone'].resolved, up('gone', '2.0.0').url);
});

test('private scopes and other registries are never looked up or changed', async () => {
  const other = { url: 'https://npm.corp.example/@corp/x/-/x-1.0.0.tgz', integrity: sri('corp') };
  const dir = project({
    'package-lock.json': npmLock([['@corp/secret', '1.0.0', { url: `${REG}/@corp/secret/-/secret-1.0.0.tgz`, integrity: sri('s') }], ['@other/x', '1.0.0', other]]),
    '.npmrc': '@corp:registry=https://npm.corp.example/\n',
  });
  requests = [];
  await repin(dir);
  assert.ok(!requests.some((u) => u.includes('corp') || u.includes('other')), requests.join(' '));
});

test('credentials come from .npmrc; a refusal is reported, not ignored', async () => {
  const basic = REG.replace('/proj/repo', '/basic/repo');
  const auth = Buffer.from('oauth2accesstoken:secret').toString('base64');
  const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22']]), '.npmrc': `registry=${basic}/\n//${new URL(basic).host}/basic/repo/:_auth=${auth}\n` });
  const env = { ...ENV() }; delete env.GAR_TOKEN;
  const out = [];
  await run([], { cwd: dir, log: (s) => out.push(s), env });
  assert.match(out.join('\n'), /credentials: \.npmrc _auth/);
  assert.match(out.join('\n'), /tar@7\.5\.22/);

  const bad = project({ 'package-lock.json': npmLock([['tar', '7.5.22']]) });
  await assert.rejects(repin(bad, [], { ...ENV(), GAR_TOKEN: 'wrong' }), /refused the request \(HTTP 401\)/);
});

test('a registry that is not GAR is refused', async () => {
  const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22']]) });
  const env = { ...ENV() }; delete env.GAR_REPIN_ANY_REGISTRY;
  await assert.rejects(run(['--registry', 'https://npm.echohq.com'], { cwd: dir, log: () => {}, env }), /not a Google Artifact Registry/);
});

// ---------- other formats ----------

test('pnpm: resolution gets the build tarball and integrity', async () => {
  const lock = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      tar:\n        specifier: 7.5.22\n        version: 7.5.22\n\npackages:\n\n  tar@7.5.22:\n    resolution: {integrity: ${sri('tar@7.5.22')}}\n    engines: {node: '>=18'}\n\n  lodash@4.17.21:\n    resolution: {integrity: ${sri('lodash@4.17.21')}}\n\n  '@scope/fr@1.0.0':\n    resolution:\n      integrity: ${sri('@scope/fr@1.0.0')}\n\nsnapshots:\n\n  tar@7.5.22: {}\n`;
  const dir = project({ 'pnpm-lock.yaml': lock });
  assert.match((await repin(dir, ['--apply'])).out, /delete node_modules/, 'tells pnpm users to start clean');
  const out = fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8');
  assert.match(out, new RegExp(`  tar@7\\.5\\.22:\\n    resolution: \\{integrity: ${sri('tar@7.5.22-echo.2').replace(/[+/]/g, '\\$&')}, tarball: ${up('tar', '7.5.22-echo.2').url}\\}\\n    engines`));
  assert.match(out, /'@scope\/fr@1\.0\.0':\n    resolution: \{integrity: sha512-[^,]+, tarball: [^}]+fr-1\.0\.0-echo\.2\.frntr\.1\.tgz\}\n\n/);
  assert.match(out, /lodash@4\.17\.21:\n    resolution: \{integrity: [^,}]+\}\n/);
  assert.equal(FORMATS.pnpm.list(out).length, 3);
});

test('yarn classic: resolved and integrity, with the sha1 fragment', async () => {
  const u = up('tar', '7.5.22');
  const lock = `# yarn lockfile v1\n\n\ntar@7.5.22:\n  version "7.5.22"\n  resolved "${u.url}#${sha1('tar@7.5.22')}"\n  integrity ${u.integrity}\n  dependencies:\n    chownr "^3.0.0"\n\nlodash@^4.17.0:\n  version "4.17.21"\n  resolved "${up('lodash', '4.17.21').url}#abc"\n  integrity ${up('lodash', '4.17.21').integrity}\n`;
  const dir = project({ 'yarn.lock': lock });
  await repin(dir, ['--apply']);
  const out = fs.readFileSync(path.join(dir, 'yarn.lock'), 'utf8');
  assert.ok(out.includes(`  resolved "${up('tar', '7.5.22-echo.2').url}#${sha1('tar@7.5.22-echo.2')}"\n  integrity ${sri('tar@7.5.22-echo.2')}\n  dependencies:`));
  assert.ok(out.includes(`resolved "${up('lodash', '4.17.21').url}#abc"`));
});

test('yarn berry: resolution gets __archiveUrl and the old checksum is dropped', async () => {
  const lock = `__metadata:\n  version: 8\n  cacheKey: 10c0\n\n"tar@npm:7.5.22":\n  version: 7.5.22\n  resolution: "tar@npm:7.5.22"\n  checksum: 10c0/abc\n  languageName: node\n  linkType: hard\n\n"lodash@npm:^4.17.0":\n  version: 4.17.21\n  resolution: "lodash@npm:4.17.21"\n  checksum: 10c0/def\n  languageName: node\n  linkType: hard\n`;
  const dir = project({ 'yarn.lock': lock });
  const r = await repin(dir, ['--apply', '--no-yarn']);
  assert.match(r.out, /yarn install --mode=update-lockfile/);
  const out = fs.readFileSync(path.join(dir, 'yarn.lock'), 'utf8');
  assert.ok(out.includes(`  resolution: "tar@npm:7.5.22::__archiveUrl=${encodeURIComponent(up('tar', '7.5.22-echo.2').url)}"\n  languageName: node`));
  assert.ok(out.includes('resolution: "lodash@npm:4.17.21"\n  checksum: 10c0/def'));
});

test('bun: the tarball URL and integrity of the entry', async () => {
  const lock = `{\n  "lockfileVersion": 1,\n  "packages": {\n    "tar": ["tar@7.5.22", "", { "dependencies": { "chownr": "^3.0.0" } }, "${sri('tar@7.5.22')}"],\n\n    "lodash": ["lodash@4.17.21", "", {}, "${sri('lodash@4.17.21')}"],\n  }\n}\n`;
  const dir = project({ 'bun.lock': lock });
  const r = await repin(dir, ['--apply']);
  assert.match(r.out, /bun pm cache rm/, 'tells bun users to drop the cached old file');
  const out = fs.readFileSync(path.join(dir, 'bun.lock'), 'utf8');
  assert.ok(out.includes(`"tar": ["tar@7.5.22", "${up('tar', '7.5.22-echo.2').url}", { "dependencies": { "chownr": "^3.0.0" } }, "${sri('tar@7.5.22-echo.2')}"],`));
  assert.ok(out.includes(`"lodash": ["lodash@4.17.21", "", {}, "${sri('lodash@4.17.21')}"],`));
});

// ---------- proxy, npm entries without a URL ----------

test('requests go through $HTTPS_PROXY / $HTTP_PROXY with CONNECT, unless $NO_PROXY covers the host', async () => {
  const connects = [], sockets = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, client, head) => {
    connects.push(req.url);
    sockets.push(client);
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.write(head); upstream.pipe(client); client.pipe(upstream); });
    upstream.on('error', () => client.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22']]) });
    const via = `http://127.0.0.1:${proxy.address().port}`;
    const r = await repin(dir, [], { ...ENV(), HTTP_PROXY: via, HTTPS_PROXY: via });
    assert.match(r.out, /tar@7\.5\.22 +7\.5\.22 -> 7\.5\.22-echo\.2/);
    assert.equal(connects.length, 2, `the request and its redirect went through the proxy: ${connects}`);
    await repin(dir, [], { ...ENV(), http_proxy: via, NO_PROXY: '127.0.0.1' });
    assert.equal(connects.length, 2, 'NO_PROXY host bypasses the proxy');
  } finally { sockets.forEach((s) => s.destroy()); proxy.close(); }
});

test('npm: entries without a resolved URL get one; bundled dependencies are left alone', async () => {
  const lock = JSON.parse(npmLock([['tar', '7.5.22'], ['minimatch', '9.0.9']]));
  delete lock.packages['node_modules/tar'].resolved;
  delete lock.dependencies.tar.resolved;
  lock.packages['node_modules/minimatch'] = { version: '9.0.9', inBundle: true, integrity: sri('minimatch@9.0.9') };
  delete lock.dependencies.minimatch;
  const dir = project({ 'package-lock.json': JSON.stringify(lock, null, 2) + '\n' });
  await repin(dir, ['--apply']);
  const out = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  assert.equal(out.packages['node_modules/tar'].resolved, up('tar', '7.5.22-echo.2').url);
  assert.equal(out.packages['node_modules/tar'].integrity, sri('tar@7.5.22-echo.2'));
  assert.deepEqual(out.packages['node_modules/minimatch'], { version: '9.0.9', inBundle: true, integrity: sri('minimatch@9.0.9') });
});

test('yarn berry zero-installs (committed .yarn/cache) are told to refresh the cache too', async () => {
  const lock = `__metadata:\n  version: 8\n\n"tar@npm:7.5.22":\n  version: 7.5.22\n  resolution: "tar@npm:7.5.22"\n  checksum: 10c0/abc\n`;
  const git = (dir, ...a) => spawnSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'ignore' });
  const zero = project({ 'yarn.lock': lock });
  fs.mkdirSync(path.join(zero, '.yarn', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(zero, '.yarn', 'cache', 'tar-npm-7.5.22-abc.zip'), 'zip');
  git(zero, 'init', '-q'); git(zero, 'add', '-A'); git(zero, 'commit', '-qm', 'zero-installs');
  assert.match((await repin(zero, ['--apply', '--no-yarn'])).out, /commits \.yarn\/cache/);
  const plain = project({ 'yarn.lock': lock });
  git(plain, 'init', '-q'); git(plain, 'add', '-A'); git(plain, 'commit', '-qm', 'no cache');
  assert.doesNotMatch((await repin(plain, ['--apply', '--no-yarn'])).out, /commits \.yarn\/cache/);
});

// ---------- bun.lockb (needs bun) ----------

const hasBun = spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
const FIXTURE = new URL('./fixtures/lockb/', import.meta.url).pathname; // bun.lockb made by real bun against public npm

test('bun.lockb: read through bun\'s text conversion; a dry run changes nothing; --apply writes bun.lock and keeps bun.lockb as the backup', { skip: !hasBun && 'bun not installed' }, async () => {
  const dir = project({ 'package.json': fs.readFileSync(FIXTURE + 'package.json', 'utf8') });
  fs.copyFileSync(FIXTURE + 'bun.lockb', path.join(dir, 'bun.lockb'));
  const before = fs.readFileSync(path.join(dir, 'bun.lockb'));

  const dry = await repin(dir);
  assert.match(dry.out, /Lockfile  bun\.lockb \(bun, binary: read as bun\.lock\)/);
  assert.match(dry.out, /tar@7\.5\.22 +7\.5\.22 -> 7\.5\.22-echo\.2/);
  assert.match(dry.out, /minimatch@9\.0\.9 +9\.0\.9 -> 9\.0\.9-echo\.1/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['bun.lockb', 'package.json'], 'a dry run leaves the project as it was');
  assert.ok(fs.readFileSync(path.join(dir, 'bun.lockb')).equals(before));

  await repin(dir, ['--apply']);
  const files = fs.readdirSync(dir);
  assert.ok(files.includes('bun.lock') && !files.includes('bun.lockb'), files.join(' '));
  const backup = files.find((f) => f.startsWith('bun.lockb.repin-bak-'));
  assert.ok(backup && fs.readFileSync(path.join(dir, backup)).equals(before), 'the binary lockfile is kept as the backup, byte for byte');
  const text = fs.readFileSync(path.join(dir, 'bun.lock'), 'utf8');
  assert.ok(text.includes(`"${up('tar', '7.5.22-echo.2').url}"`) && text.includes(sri('tar@7.5.22-echo.2')));
  assert.ok(text.includes(`"${up('minimatch', '9.0.9-echo.1').url}"`));
  assert.match((await repin(dir)).out, /Nothing to change/, 'from then on the text lockfile is used');
});

test('bun.lockb out of sync with package.json is a clear error; with both lockfiles, bun.lock is used', { skip: !hasBun && 'bun not installed' }, async () => {
  const pkg = JSON.parse(fs.readFileSync(FIXTURE + 'package.json', 'utf8'));
  const dir = project({ 'package.json': JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, lodash: '4.17.21' } }) });
  fs.copyFileSync(FIXTURE + 'bun.lockb', path.join(dir, 'bun.lockb'));
  await assert.rejects(repin(dir), /bun could not convert bun\.lockb to text/);

  const both = project({ 'package.json': JSON.stringify(pkg), 'bun.lock': `{\n  "lockfileVersion": 1,\n  "packages": {\n    "tar": ["tar@7.5.22", "", {}, "${sri('tar@7.5.22')}"],\n  }\n}\n` });
  fs.copyFileSync(FIXTURE + 'bun.lockb', path.join(both, 'bun.lockb'));
  assert.match((await repin(both)).out, /Lockfile  bun\.lock \(bun\)\n/);
});

// ---------- registry config variants, retries ----------

test('bun: registry and credentials from bunfig.toml, including credentials inside the URL', async () => {
  const basic = REG.replace('/proj/repo', '/basic/repo');
  const lock = `{\n  "lockfileVersion": 1,\n  "packages": {\n    "tar": ["tar@7.5.22", "", {}, "${sri('tar@7.5.22')}"],\n  }\n}\n`;
  const dir = project({ 'bun.lock': lock, 'bunfig.toml': `[install]\nregistry = { url = "${basic.replace('http://', 'http://oauth2accesstoken:secret@')}/" }\n` });
  const env = { ...ENV() }; delete env.GAR_TOKEN;
  const out = [];
  await run(['--apply'], { cwd: dir, log: (s) => out.push(s), env });
  assert.match(out.join('\n'), /Registry  http:\/\/127\.0\.0\.1:\d+\/basic\/repo \(bunfig\.toml; credentials: the registry URL \(bunfig\.toml\)\)/);
  assert.ok(!out.join('\n').includes('secret'), 'credentials are not printed');
  assert.ok(fs.readFileSync(path.join(dir, 'bun.lock'), 'utf8').includes('tar-7.5.22-echo.2.tgz'));
});

test('the registry can come from $npm_config_registry / $YARN_NPM_REGISTRY_SERVER', async () => {
  const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22']]) });
  const out = [];
  await run([], { cwd: dir, log: (s) => out.push(s), env: { ...ENV(), npm_config_registry: `${REG}/` } });
  assert.match(out.join('\n'), /\(\$npm_config_registry;/);
  const berry = project({ 'yarn.lock': `__metadata:\n  version: 8\n\n"tar@npm:7.5.22":\n  version: 7.5.22\n  resolution: "tar@npm:7.5.22"\n  checksum: 10c0/abc\n` });
  const out2 = [];
  await run([], { cwd: berry, log: (s) => out2.push(s), env: { ...ENV(), YARN_NPM_REGISTRY_SERVER: REG } });
  assert.match(out2.join('\n'), /\(\$YARN_NPM_REGISTRY_SERVER;[\s\S]*tar@7\.5\.22/);
});

test('a busy registry (429, 503) is retried; a refusal is not', async () => {
  const dir = project({ 'package-lock.json': npmLock([['busy', '1.0.0']]) });
  busyLeft = 3;
  const r = await repin(dir);
  assert.match(r.out, /busy@1\.0\.0 +1\.0\.0 -> 1\.0\.0-echo\.1/);
  assert.equal(busyLeft, -1, 'asked again until it answered');
  busyLeft = 10;
  const r2 = await repin(dir);
  assert.match(r2.out, /Could not check busy \(HTTP (429|503)\)/, 'gives up after a few tries and says so');
  busyLeft = 0;
  requests = [];
  await assert.rejects(repin(dir, [], { ...ENV(), GAR_TOKEN: 'wrong' }), /HTTP 401/);
  assert.equal(requests.filter((u) => u.includes('busy')).length, 2, 'a 401 is asked once (plus its redirect)');
});

// ---------- moving to a new GAR repository ----------

const OLD = () => REG.replace('/proj/repo', '/proj/oldrepo');
const old = (name, v, integrity = sri(`${name}@${v}`)) => ({ url: `${OLD()}/${name}/-/${name.split('/').pop()}-${v}.tgz`, integrity });

test('npm: entries pointing at the previous GAR repo on the same host move to this one, not only the Echo builds', async () => {
  const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22', old('tar', '7.5.22', sri('tar@7.5.22-echo.1'))], ['lodash', '4.17.21', old('lodash', '4.17.21')]]) });
  const r = await repin(dir, ['--apply']);
  assert.equal(r.code, 0);
  assert.match(r.out, /tar@7\.5\.22 +7\.5\.22 -> 7\.5\.22-echo\.2/);
  assert.match(r.out, /1 more point at another repository on .*; they move to /);
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['node_modules/tar'].resolved, up('tar', '7.5.22-echo.2').url);
  assert.deepEqual(lock.packages['node_modules/lodash'], { version: '4.17.21', resolved: up('lodash', '4.17.21').url, integrity: up('lodash', '4.17.21').integrity });
  assert.ok(!fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8').includes('/oldrepo/'), 'nothing left on the old repo');
});

test('an entry from another repo on the same host whose hash this registry does not have (a private package) is reported and left alone', async () => {
  const priv = { url: REG.replace('/proj/repo', '/proj/private') + '/lodash/-/lodash-4.17.21.tgz', integrity: sri('our private lodash') };
  const dir = project({ 'package-lock.json': npmLock([['lodash', '4.17.21', priv], ['tar', '7.5.22', old('tar', '7.5.22')]]) });
  const before = fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8');
  const r = await repin(dir, ['--apply']);
  assert.match(r.out, /Could not check lodash@4\.17\.21 \(it comes from .*\/proj\/private, and this registry has no file with the same hash/);
  assert.equal(r.code, 1);
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  assert.deepEqual(lock.packages['node_modules/lodash'], JSON.parse(before).packages['node_modules/lodash'], 'the private entry is untouched');
  assert.equal(lock.packages['node_modules/tar'].resolved, up('tar', '7.5.22-echo.2').url, 'the rest still moves');
});

test('a scope with its own registry on the same GAR host (another repo) is private: never looked up', async () => {
  const corp = REG.replace('/proj/repo', '/proj/corp');
  const dir = project({
    'package-lock.json': npmLock([['@corp/secret', '1.0.0', { url: `${corp}/@corp/secret/-/secret-1.0.0.tgz`, integrity: sri('s') }], ['tar', '7.5.22']]),
    '.npmrc': `@corp:registry=${corp}/\n`,
  });
  requests = [];
  const r = await repin(dir);
  assert.ok(!requests.some((u) => u.includes('corp')), requests.join(' '));
  assert.match(r.out, /Not checking scopes with their own registry: @corp/);
});

test('CRLF lockfiles (core.autocrlf) are read, and written back with CRLF', async () => {
  const u = up('tar', '7.5.22');
  const y1 = `# yarn lockfile v1\n\n\ntar@7.5.22:\n  version "7.5.22"\n  resolved "${u.url}#${sha1('tar@7.5.22')}"\n  integrity ${u.integrity}\n`.replace(/\n/g, '\r\n');
  const bunLock = `{\n  "lockfileVersion": 1,\n  "packages": {\n    "tar": ["tar@7.5.22", "", {}, "${sri('tar@7.5.22')}"],\n  }\n}\n`.replace(/\n/g, '\r\n');
  for (const [file, text] of [['yarn.lock', y1], ['bun.lock', bunLock]]) {
    const dir = project({ [file]: text });
    const r = await repin(dir, ['--apply']);
    assert.match(r.out, /tar@7\.5\.22 +7\.5\.22 -> 7\.5\.22-echo\.2/, file);
    const out = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.ok(out.includes(up('tar', '7.5.22-echo.2').url), file);
    assert.ok(!/[^\r]\n/.test(out), `${file} keeps CRLF`);
  }
});

test('yarn classic: entries on the previous GAR repo move too', async () => {
  const o = old('lodash', '4.17.21');
  const lock = `# yarn lockfile v1\n\n\nlodash@^4.17.0:\n  version "4.17.21"\n  resolved "${o.url}#abc"\n  integrity ${o.integrity}\n`;
  const dir = project({ 'yarn.lock': lock });
  await repin(dir, ['--apply']);
  const out = fs.readFileSync(path.join(dir, 'yarn.lock'), 'utf8');
  assert.ok(out.includes(up('lodash', '4.17.21').url) && !out.includes('/oldrepo/'), out);
});

test('a plain version whose hash is not the registry\'s (Echo bytes from the old view, no Echo build listed now) is shown switching to upstream', async () => {
  const dir = project({ 'package-lock.json': npmLock([['lodash', '4.17.21', { url: up('lodash', '4.17.21').url, integrity: sri('lodash@4.17.21+echo') }]]) });
  const dry = await repin(dir);
  assert.match(dry.out, /lodash@4\.17\.21 +4\.17\.21 -> 4\.17\.21 upstream's file/);
  await repin(dir, ['--apply']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages['node_modules/lodash'].integrity, sri('lodash@4.17.21'));
});

test('pnpm: a plain entry with another hash is fixed the same way (pnpm has no URL to go by)', async () => {
  const lock = `lockfileVersion: '9.0'\n\npackages:\n\n  lodash@4.17.21:\n    resolution: {integrity: ${sri('lodash@4.17.21+echo')}}\n`;
  const dir = project({ 'pnpm-lock.yaml': lock });
  await repin(dir, ['--apply']);
  assert.ok(fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8').includes(sri('lodash@4.17.21')));
});

test('an old sha1-only hash is not taken for a different file', async () => {
  const dir = project({ 'package-lock.json': npmLock([['lodash', '4.17.21', { url: up('lodash', '4.17.21').url, integrity: 'sha1-' + Buffer.from('x').toString('base64') }]]) });
  const r = await repin(dir);
  assert.match(r.out, /Nothing to change/);
  assert.equal(r.code, 0);
});

test('a version the registry no longer lists is a reported problem, not skipped quietly (exit 1)', async () => {
  const dir = project({ 'package-lock.json': npmLock([['echoonly', '1.0.0', up('echoonly', '1.0.0-echo.1')], ['tar', '7.5.22']]) });
  const r = await repin(dir, ['--apply']);
  assert.match(r.out, /Could not check echoonly@1\.0\.0 \(this registry does not list this version/);
  assert.equal(r.code, 1, 'applies the rest, but fails');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages['node_modules/tar'].resolved, up('tar', '7.5.22-echo.2').url);
});

test('pnpm: package names that start like a protocol (file-type, https-proxy-agent) are checked', async () => {
  const lock = `lockfileVersion: '9.0'\n\npackages:\n\n  file-type@16.5.4:\n    resolution: {integrity: ${sri('file-type@16.5.4')}}\n\n  https-proxy-agent@7.0.2:\n    resolution: {integrity: ${sri('https-proxy-agent@7.0.2')}}\n\n  local@file:../local:\n    resolution: {directory: ../local, type: directory}\n`;
  assert.deepEqual(FORMATS.pnpm.list(lock).map((e) => e.name), ['file-type', 'https-proxy-agent']);
  const dir = project({ 'pnpm-lock.yaml': lock });
  const r = await repin(dir);
  assert.match(r.out, /file-type@16\.5\.4 +16\.5\.4 -> 16\.5\.4-echo\.1/);
  assert.match(r.out, /https-proxy-agent@7\.0\.2 +7\.0\.2 -> 7\.0\.2-echo\.1/);
});

test('exit status: 3 for a dry run with changes, 0 when up to date, 1 when packages could not be checked', async () => {
  const dir = project({ 'package-lock.json': npmLock([['tar', '7.5.22']]) });
  assert.equal((await repin(dir)).code, 3);
  assert.equal((await repin(dir, ['--apply'])).code, 0);
  assert.equal((await repin(dir)).code, 0);
  const missing = project({ 'package-lock.json': npmLock([['nosuchpkg', '1.0.0']]) });
  const r = await repin(missing);
  assert.match(r.out, /Could not check nosuchpkg \(HTTP 404: this registry does not have it\)/);
  assert.equal(r.code, 1);
});

test('says so when nothing has an Echo build listed (e.g. a GAR repo still on npm.echohq.com), and names registries it skipped', async () => {
  const dir = project({ 'package-lock.json': npmLock([['lodash', '4.17.21'], ['@other/x', '1.0.0', { url: 'https://npm.corp.example/@other/x/-/x-1.0.0.tgz', integrity: sri('o') }]]) });
  const r = await repin(dir);
  assert.match(r.out, /None of these packages has an Echo build listed/);
  assert.match(r.out, /Not checked: 1 entry from another registry \(npm\.corp\.example\)/);
  assert.match(r.out, /Checked 1 package versions/);
  assert.equal(r.code, 0);
});
