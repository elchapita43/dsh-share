import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Sync } from '../lib/sync.mjs';
import { listen, inventory, networkInfo, validateInventory, download, push } from '../lib/peer.mjs';
import { catalog, wireEntry } from '../lib/catalog.mjs';
import { start } from '../lib/host.mjs';

const name = 'dsh-demo',
  sync = { type: 'sync' };
const text = (dir, file) => readFileSync(join(dir, file), 'utf8');
const json = (dir, file) => JSON.parse(text(dir, file));
const write = (dir, file, value) =>
  writeFileSync(join(dir, file), typeof value === 'string' ? value : JSON.stringify(value));
function profile(t, source) {
  const home = mkdtempSync(join(tmpdir(), 'dshshare-test-'));
  const dir = join(home, 'profiles', 'desktop');
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const src = join(dir, 'src');
  mkdirSync(src);
  write(src, 'package.json', { name, version: '1.0.0', type: 'module', main: 'index.js' });
  write(src, 'index.js', 'export const value = 1;');
  write(src, '.env.local', 'FAKE_PRIVATE_VALUE');
  write(dir, 'package.json', {
    name: 'profile',
    private: true,
    dependencies: source ? { [name]: 'link:./src' } : {},
    dsh: { profile: { bundles: source ? [name] : [] } },
  });
  write(
    dir,
    'cordis.patch.yml',
    source
      ? '- insert:\n    - id: demo\n      name: dsh-demo\n      config:\n        color: red\n        apiKey: EXAMPLE_ONLY\n        file: /Users/test/file\n'
      : '# Local settings\n[]\n',
  );
  write(dir, 'pnpm-workspace.yaml', 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n');
  return dir;
}
const installed = (dir) => join(dir, 'node_modules', name);
const change = (dir, n) => write(dir, 'index.js', 'export const value = ' + n + ';');
const value = (dir) => text(dir, 'index.js');
async function device(t, id, source = false, autoShare = true) {
  const dir = profile(t, source);
  const node = { self: { ip: '127.0.0.1', port: 0, id, machine: id }, peers: [] };
  const net = async () => node;
  const engine = new Sync(dir, { net });
  // Most existing mesh scenarios intentionally exercise opt-in automatic sharing.
  if (autoShare) engine.state.privateDefault = false;
  const server = await listen(
    net,
    () => engine.share(),
    (name, hash) => engine.share(name, hash),
    (id, name, hash) => engine.receive(id, name, hash),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  node.self.port = server.address().port;
  return { engine, node, dir, net };
}
function connect(...machines) {
  for (const m of machines)
    m.node.peers = machines.filter((other) => other !== m).map((other) => other.node.self);
}
async function approve(receiver, sender) {
  await receiver.engine.act(sync);
  assert.ok(receiver.engine.peers.some((p) => p.id === sender.node.self.id));
  return check(receiver, { type: 'trust', id: sender.node.self.id, value: true });
}
async function check(m, action = sync) {
  const result = await m.engine.act(action);
  assert.deepEqual(result.errors, []);
  return result.rows.find((row) => row.name === name);
}
test('three real HTTP peers, real pnpm, diverged edits, offline resolution, Block and Freeze', async (t) => {
  const a = await device(t, 'Mac', true),
    b = await device(t, 'PC'),
    c = await device(t, 'Laptop');
  connect(a, b, c);
  const src = join(a.dir, 'src'),
    dest = installed(b.dir);
  const first = await check(b);
  assert.equal(first, undefined);
  assert.equal(existsSync(dest), false);
  await approve(b, a);
  assert.equal(value(dest), value(src));
  assert.equal(existsSync(join(dest, '.env.local')), false);
  const patch = text(b.dir, 'cordis.patch.yml');
  assert.match(patch, /- insert:\n    - id: demo/);
  assert.match(patch, /color: red/);
  assert.doesNotMatch(patch, /EXAMPLE_ONLY|Users|\[\]/);
  assert.deepEqual(json(b.dir, 'package.json').dsh.profile.bundles, [name]);
  const custom = patch.replace('red', 'blue');
  write(b.dir, 'cordis.patch.yml', custom);
  await approve(c, b);
  await approve(b, c);
  assert.equal((await check(b)).status, 'in sync');
  change(src, 2);
  await check(b);
  assert.equal(value(dest), value(src));
  assert.equal(text(b.dir, 'cordis.patch.yml'), custom);
  change(src, 3);
  change(dest, 4);
  const conflict = await check(b);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.copies.length, 2);
  assert.match(value(dest), /4/);
  b.engine = new Sync(b.dir, { net: b.net });
  b.node.peers = [];
  assert.equal((await check(b)).status, 'conflict');
  connect(a, b, c);
  const chosen = conflict.copies.find((r) => r.machine === 'Mac');
  await check(b, { type: 'choose', name, hash: chosen.hash, fingerprint: conflict.fingerprint });
  assert.equal(value(dest), value(src));
  await check(c);
  assert.equal(value(installed(c.dir)), value(src));
  await check(b, { type: 'rule', name, value: 'frozen' });
  change(src, 5);
  await check(b);
  assert.match(value(dest), /3/);
  await check(b, { type: 'rule', name, value: 'sync' });
  assert.equal(value(dest), value(src));
  await check(b, { type: 'rule', name, value: 'blocked' });
  assert.equal((await check(b)).status, 'blocked');
  assert.equal(existsSync(dest), false);
  assert.deepEqual(json(b.dir, 'package.json').dsh.profile.bundles, []);
  assert.doesNotMatch(text(b.dir, 'cordis.patch.yml'), /dsh-demo/);
  await check(b, { type: 'rule', name, value: 'sync' });
  assert.equal(value(dest), value(src));
  assert.equal(text(b.dir, 'cordis.patch.yml').includes('blue'), false);
  const status = JSON.parse(
    execFileSync(
      process.execPath,
      ['bin/dshshare.mjs', 'status', '--json', '--profile', b.dir.split(/[\\/]/).pop()],
      { env: { ...process.env, DSH_HOME: join(b.dir, '..', '..') } },
    ).toString(),
  );
  assert.ok(status.ok);
  assert.equal(status.rows[0].name, name);
});
test('different copies at first contact wait, old choices cannot overwrite later edits', async (t) => {
  const a = await device(t, 'Mac', true),
    b = await device(t, 'PC', true);
  connect(a, b);
  change(join(b.dir, 'src'), 2);
  const r = await approve(b, a);
  assert.equal(r.status, 'conflict');
  change(join(a.dir, 'src'), 3);
  const res = await b.engine.act({ type: 'choose', name, hash: r.hash, fingerprint: r.fingerprint });
  assert.equal(res.rows[0].status, 'conflict');
  assert.ok(res.errors.length);
  assert.match(value(join(b.dir, 'src')), /2/);
});
test('peer endpoint rejects unknown addresses, arbitrary writes and browser requests', async (t) => {
  const a = await device(t, 'Mac', true);
  await assert.rejects(inventory(a.node.self), /403/);
  a.node.peers = [a.node.self];
  assert.equal((await inventory(a.node.self))[0].name, name);
  const url = 'http://127.0.0.1:' + a.node.self.port + '/v1/plugins';
  for (const opts of [
    {},
    { method: 'POST', headers: { 'x-dshshare': 'dshshare/1' } },
    { headers: { origin: 'https://example.org', 'x-dshshare': 'dshshare/1' } },
  ])
    assert.equal((await fetch(url, opts)).status, 403);
  assert.throws(() =>
    networkInfo({
      Self: { ID: 'a', Online: true, TailscaleIPs: ['192.168.1.1'] },
      BackendState: 'Running',
    }),
  );
  assert.throws(() => validateInventory([{ name: '../bad' }]));
  const { entry } = catalog(a.dir).entries.get(name);
  assert.doesNotMatch(JSON.stringify(entry), /EXAMPLE_ONLY|resolvedDir|Users/);
  assert.throws(() => wireEntry({ ...entry, name: 'other' }, true), /identity/);
  entry.tarball.sha256 = 'bad';
  assert.throws(() => wireEntry(entry, true), /checksum/);
});
test('host starts offline, creates no session and closes cleanly', async (t) => {
  const dir = profile(t, false);
  const host = start({ dir }, async () => {
    throw new Error('disconnected');
  });
  await host.ready;
  host.close();
  assert.match(text(dir, '.dshshare/state.json'), /disconnected/);
});
test('hourly check runs without an agent, shutdown cancels the timer', async (t) => {
  const dir = profile(t, false);
  let calls = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = start({ dir }, async () => {
    calls++;
    throw new Error('offline');
  });
  await host.ready;
  const before = calls;
  t.mock.timers.tick(3599999);
  assert.equal(calls, before);
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls > before);
  host.close();
  const stopped = calls;
  t.mock.timers.tick(3600000);
  assert.equal(calls, stopped);
});
test('CLI file backup, dry-run restore and retired commands', (t) => {
  const dir = profile(t, true),
    to = profile(t, false),
    file = join(dir, 'backup.json');
  const cli = (where, ...args) =>
    JSON.parse(
      execFileSync(process.execPath, ['bin/dshshare.mjs', ...args, '--json'], {
        env: { ...process.env, DSH_HOME: join(where, '..', '..') },
        stdio: 'pipe',
      }),
    );
  assert.equal(cli(dir, 'export', '--all', '--out', file).plugins.length, 1);
  assert.equal(cli(to, 'import', '--dry-run', '--from', file).plan.install[0].name, name);
  assert.equal(existsSync(installed(to)), false);
  assert.throws(() => cli(dir, 'push', '--all'));
  assert.throws(() => cli(dir, 'pull'));
});

test('registry versions are pinned, settings filtered, built-ins and dshshare excluded', (t) => {
  const dir = profile(t, false);
  const pkg = json(dir, 'package.json');
  pkg.dependencies = { '@example/demo': '^1.0.0', dshshare: '0.2.0', '@deepseek-ai/dsh-base': '1.0.0' };
  const lib = join(dir, 'node_modules', '@example', 'demo');
  mkdirSync(lib, { recursive: true });
  write(lib, 'package.json', { name: '@example/demo', version: '1.2.0' });
  write(dir, 'package.json', pkg);
  write(
    dir,
    'cordis.patch.yml',
    "- id: demo\n  name: '@example/demo'\n  config:\n    zoom: 2\n    nested:\n      password: REMOVED\n- id: demo\n  disabled: true\n",
  );
  const result = catalog(dir);
  assert.equal(result.errors.size, 0);
  assert.deepEqual([...result.entries.keys()], ['@example/demo']);
  const item = result.entries.get('@example/demo');
  const entry = wireEntry(item.entry, true);
  assert.equal(entry.source.specifier, '1.2.0');
  assert.equal(entry.tarball, undefined);
  assert.match(entry.patch.rows.join(''), /disabled: true/);
  assert.match(entry.patch.rows.join(''), /zoom: 2/);
  assert.doesNotMatch(JSON.stringify(entry), /REMOVED/);
  write(dir, 'cordis.patch.yml', '[]\n');
  assert.equal(catalog(dir).entries.get('@example/demo').hash, item.hash);
});

test('a concurrent DSH edit defers the install and the next sync can retry', async (t) => {
  const a = await device(t, 'Source', true),
    b = await device(t, 'Target');
  connect(a, b);
  await check(b);
  const lock = join(b.dir, 'package.json.lock');
  writeFileSync(lock, 'busy');
  const before = text(b.dir, 'package.json');
  const result = await b.engine.act({ type: 'trust', id: 'Source', value: true });
  assert.equal(result.rows[0].status, 'error');
  assert.equal(text(b.dir, 'package.json'), before);
  assert.equal(b.engine.state.revisions[name], undefined);
  assert.equal(readFileSync(lock, 'utf8'), 'busy');
  rmSync(lock);
  assert.equal((await check(b)).status, 'installed');
  b.node.peers = [];
  const view = await b.engine.act(sync);
  assert.equal(view.peers[0].offline, true);
  await b.engine.act({ type: 'trust', id: 'Source', value: false });
  connect(a, b);
  change(join(a.dir, 'src'), 9);
  assert.equal((await check(b)).status, 'local');
  assert.match(value(installed(b.dir)), /1/);
});

test('Block removes a link from node_modules without touching the development checkout', async (t) => {
  const m = await device(t, 'Dev', true);
  const src = join(m.dir, 'src');
  mkdirSync(join(m.dir, 'node_modules'));
  symlinkSync(src, installed(m.dir), 'junction');
  await check(m);
  await check(m, { type: 'rule', name, value: 'blocked' });
  assert.equal(existsSync(installed(m.dir)), false);
  assert.match(value(src), /1/);
});

test('updating a linked plugin leaves its original checkout intact', async (t) => {
  const a = await device(t, 'Mac', true),
    b = await device(t, 'PC', true);
  connect(a, b);
  const src = join(b.dir, 'src');
  mkdirSync(join(b.dir, 'node_modules'));
  symlinkSync(src, installed(b.dir), 'junction');
  await approve(b, a);
  change(join(a.dir, 'src'), 8);
  await check(b);
  assert.match(value(installed(b.dir)), /8/);
  assert.match(value(src), /1/);
});

const refresh = { type: 'refresh' };
const visibility = (value) => ({ type: 'visibility', name, value });
function addSecond(dir) {
  const pkg = json(dir, 'package.json');
  mkdirSync(join(dir, 'second'));
  write(dir, 'second/package.json', { name: 'another-plugin', version: '2.0.0' });
  pkg.dependencies['another-plugin'] = 'link:./second';
  pkg.dsh.profile.bundles.push('another-plugin');
  write(dir, 'package.json', pkg);
}
test('private plugins disappear from browse and direct downloads across restarts', async (t) => {
  const a = await device(t, 'A', true),
    b = await device(t, 'B');
  connect(a, b);
  const before = await a.engine.act(refresh);
  const { hash } = before.rows[0];
  assert.equal((await download(a.node.self, name, hash)).name, name);
  await a.engine.act(visibility(true));
  assert.deepEqual(await inventory(a.node.self), []);
  await assert.rejects(download(a.node.self, name, hash), /404/);
  const reopened = new Sync(a.dir, { net: a.net });
  assert.deepEqual(await reopened.share(), []);
  assert.equal(await reopened.share(name, hash), null);
  await assert.rejects(a.engine.act({ type: 'push', name, hash, targets: ['B'] }), /shared/);
  await a.engine.act(visibility(false));
  await a.engine.act({ type: 'privateDefault', value: true });
  addSecond(a.dir);
  assert.deepEqual(
    (await inventory(a.node.self)).map((r) => r.name),
    [name],
  );
  assert.equal((await a.engine.act(refresh)).rows.find((r) => r.name === 'another-plugin').private, true);
});
test('browse and one-time Fetch select a single exact revision without persistent trust', async (t) => {
  const a = await device(t, 'A', true),
    b = await device(t, 'B');
  connect(a, b);
  addSecond(a.dir);
  const library = await b.engine.act(refresh);
  assert.equal(library.peers[0].plugins.length, 2);
  assert.equal(existsSync(installed(b.dir)), false);
  const offer = {
    type: 'fetch',
    id: 'A',
    name,
    hash: library.peers[0].plugins.find((r) => r.name === name).hash,
  };
  await assert.rejects(b.engine.act(offer), /Confirm/);
  const result = await b.engine.act({ ...offer, confirm: true });
  assert.equal(result.results[0].status, 'installed');
  assert.equal(result.peers[0].trusted, false);
  assert.deepEqual(Object.keys(json(b.dir, 'package.json').dependencies), [name]);
  change(join(a.dir, 'src'), 4);
  assert.equal((await b.engine.act({ ...offer, confirm: true })).results[0].status, 'stale');
  await check(b);
  assert.match(value(installed(b.dir)), /1/);
});
test('Push asks selected peers to pull only the offered revision and respects their rules', async (t) => {
  const a = await device(t, 'A', true),
    b = await device(t, 'B'),
    c = await device(t, 'C');
  // Real Tailnet nodes have distinct IPs. Each receiving loopback server maps only A.
  a.node.peers = [b.node.self, c.node.self];
  b.node.peers = c.node.peers = [a.node.self];
  await a.engine.act(refresh);
  await a.engine.act(visibility(true));
  await approve(b, a);
  await a.engine.act(visibility(false));
  addSecond(a.dir);
  const send = async (targets = ['B']) => {
    const rows = (await a.engine.act(refresh)).rows;
    return (
      await a.engine.act({ type: 'push', name, hash: rows.find((r) => r.name === name).hash, targets })
    ).results.map((r) => r.status);
  };
  assert.deepEqual(await send(['B', 'C']), ['installed', 'untrusted']);
  assert.equal(existsSync(installed(c.dir)), false);
  assert.deepEqual(Object.keys(json(b.dir, 'package.json').dependencies), [name]);
  assert.deepEqual(await send(), ['current']);
  await b.engine.act(visibility(true));
  assert.deepEqual(await send(), ['private']);
  await b.engine.act(visibility(false));
  await check(b, { type: 'rule', name, value: 'frozen' });
  change(join(a.dir, 'src'), 3);
  assert.deepEqual(await send(), ['frozen']);
  assert.match(value(installed(b.dir)), /1/);
  await check(b, { type: 'rule', name, value: 'sync' });
  change(installed(b.dir), 5);
  change(join(a.dir, 'src'), 6);
  assert.deepEqual(await send(), ['conflict']);
  assert.match(value(installed(b.dir)), /5/);
  assert.equal(b.engine.view().rows.find((r) => r.name === name).copies.length, 2);
  await check(b, { type: 'rule', name, value: 'blocked' });
  assert.deepEqual(await send(), ['blocked']);
  assert.equal(existsSync(installed(b.dir)), false);
});
test('a notification cannot spoof an identity or supply a URL or payload', async (t) => {
  const a = await device(t, 'A', true),
    b = await device(t, 'B');
  connect(a, b);
  const hash = (await inventory(a.node.self))[0].hash;
  assert.equal(await push(b.node.self, name, hash), 'untrusted');
  const url = 'http://127.0.0.1:' + b.node.self.port + '/v1/request/' + name + '/' + hash;
  for (const opts of [{ body: '{"id":"trusted"}' }, { headers: { origin: 'https://invalid.example' } }]) {
    const res = await fetch(url, {
      method: 'POST',
      body: opts.body,
      headers: { 'x-dshshare': 'dshshare/1', ...opts.headers },
    });
    assert.equal(res.status, 403);
  }
  assert.equal(existsSync(installed(b.dir)), false);
});

test('one-time Fetch leaves independent edits pending until the user picks a copy', async (t) => {
  const a = await device(t, 'A', true),
    b = await device(t, 'B', true);
  connect(a, b);
  change(join(a.dir, 'src'), 7);
  const library = await b.engine.act(refresh);
  const { hash } = library.peers[0].plugins[0];
  const result = await b.engine.act({ type: 'fetch', name, id: 'A', hash, confirm: true });
  assert.equal(result.results[0].status, 'conflict');
  assert.match(value(join(b.dir, 'src')), /1/);
  const row = await check(b, { type: 'choose', name, hash, fingerprint: result.rows[0].fingerprint });
  assert.equal(row.status, 'installed');
  assert.match(value(installed(b.dir)), /7/);
  assert.deepEqual(b.engine.state.trusted, []);
});

test('beta keeps local and received plugins off the network until expressly shared', async (t) => {
  const a = await device(t, 'Mac', true, false);
  const b = await device(t, 'PC', false, false);
  connect(a, b);
  const initial = await a.engine.act(refresh);
  assert.equal(initial.privateDefault, true);
  assert.equal(initial.rows[0].private, true);
  assert.deepEqual(await inventory(a.node.self), []);
  assert.equal(await a.engine.share(name, initial.rows[0].hash), null);
  await a.engine.act(visibility(false));
  const result = await approve(b, a);
  assert.equal(result.receiveOnly, true);
  assert.deepEqual(await inventory(b.node.self), []);
  await assert.rejects(b.engine.act({ type: 'push', name, hash: result.hash, targets: ['Mac'] }), /shared/);
  change(join(a.dir, 'src'), 12);
  await check(b);
  assert.match(value(installed(b.dir)), /12/);
  assert.deepEqual(await inventory(b.node.self), []);
  await b.engine.act(visibility(false));
  assert.equal((await inventory(b.node.self))[0].name, name);
  const restarted = new Sync(b.dir, { net: b.net });
  assert.equal((await restarted.share())[0].name, name);
});

test('upgrading from the internal build clears implicit sharing without losing rules', async (t) => {
  const a = await device(t, 'Mac', true, false);
  const old = a.engine.state;
  delete old.sharingVersion;
  old.privateDefault = false;
  old.visibility[name] = 'shared';
  old.rules[name] = 'frozen';
  a.engine.save();
  const beta = new Sync(a.dir, { net: a.net });
  assert.equal(beta.state.privateDefault, true);
  assert.equal(beta.state.rules[name], 'frozen');
  assert.deepEqual(await beta.share(), []);
  assert.equal(beta.isPrivate(name), true);
});
