import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyBundle, atomicWrite, BUNDLE_FORMAT, BUNDLE_VERSION } from './bundle.mjs';
import { catalog, eligible, identity, wireEntry } from './catalog.mjs';
import { heads, revision } from './revisions.mjs';
import * as transport from './peer.mjs';

const stateFile = (dir) => join(dir, '.dshshare', 'state.json');
export function readState(dir) {
  if (existsSync(stateFile(dir))) return JSON.parse(readFileSync(stateFile(dir), 'utf8'));
  return {
    device: randomUUID(),
    interval: 60,
    rules: {},
    revisions: {},
    conflicts: {},
    trusted: [],
    rows: [],
    lastSync: null,
    errors: [],
  };
}

const summary = ({ hash, version, clock, changed, machine, base }) => ({
  hash,
  version,
  clock,
  changed,
  machine,
  base,
});

export class Sync {
  constructor(dir, { net = transport.tailnet, peer = transport, packageManager } = {}) {
    this.dir = dir;
    this.net = net;
    this.peer = peer;
    this.manager = packageManager;
    this.state = readState(dir);
    this.state.labels ??= {};
    this.state.visibility ??= {};
    // Internal builds auto-shared newly discovered code. Do not treat that
    // implicit default as consent to publish it in the first public beta.
    if (this.state.sharingVersion !== 1) {
      for (const name of Object.keys(this.state.visibility)) {
        this.state.visibility[name] = 'private';
      }
      this.state.privateDefault = true;
      this.state.sharingVersion = 1;
    }
    this.peers = [];
    this.queue = Promise.resolve();
    this.restart = false;
  }

  // Serialize profile mutations. Peer GETs never wait for outbound network I/O
  // (otherwise two devices syncing simultaneously would wait for each other).
  run(task) {
    const next = this.queue.then(() => {
      if (this.closed) throw new Error('Plugin unloaded');
      return task();
    });
    this.queue = next.catch(() => {});
    return next;
  }

  save() {
    mkdirSync(join(this.dir, '.dshshare'), { recursive: true, mode: 0o700 });
    atomicWrite(stateFile(this.dir), JSON.stringify(this.state, null, 2));
  }

  view() {
    const { interval, rows, errors, lastSync, trusted } = this.state;
    return {
      interval,
      rows: rows.map((row) => ({
        ...row,
        private: this.isPrivate(row.name),
        receiveOnly: this.state.visibility[row.name] === 'receive-only',
      })),
      privateDefault: this.state.privateDefault,
      errors,
      lastSync,
      restart: this.restart,
      busy: !!this.busy,
      peers: [
        ...this.peers.map(({ machine, id, list }) => ({
          machine,
          id,
          trusted: trusted.includes(id),
          plugins: list.map(({ name, version, hash, changed }) => ({ name, version, hash, changed })),
        })),
        ...trusted
          .filter((id) => !this.peers.some((p) => p.id === id))
          .map((id) => ({ machine: this.state.labels[id] ?? id, id, offline: true, trusted: true })),
      ],
    };
  }

  isPrivate(name) {
    return this.state.visibility[name] === 'private';
  }

  observe(machine) {
    if (this.writing) throw new Error('Profile is being installed');
    const { entries, errors } = catalog(this.dir, this.state.rules);
    const { revisions } = this.state;
    let changed = false;
    for (const [name, { hash, entry }] of entries) {
      if (!this.state.visibility[name]) {
        this.state.visibility[name] = this.state.privateDefault ? 'private' : 'shared';
        changed = true;
      }
      const last = revisions[name];
      if (last?.hash === hash) continue;
      revisions[name] = revision(this.state.device, machine, hash, entry.version, last ? [last] : []);
      changed = true;
    }
    if (changed) this.save();
    return { entries, errors };
  }

  async share(name, hash) {
    const { self } = await this.net();
    const { entries } = this.observe(self.machine);
    if (name) {
      if (this.state.visibility[name] !== 'shared') return null;
      const local = entries.get(name);
      return local?.hash === hash ? local.entry : null;
    }
    return [...entries.keys()]
      .filter((name) => this.state.visibility[name] === 'shared')
      .map((name) => ({ name, ...this.state.revisions[name] }));
  }

  async install(local, plugins, remove = []) {
    if (!plugins.length && !remove.length) return;
    this.writing = true;
    try {
      if (this.closed) throw new Error('Plugin unloaded');
      await applyBundle({
        profileDir: this.dir,
        all: true,
        sync: true,
        remove,
        packageManager: this.manager,
        bundle: { format: BUNDLE_FORMAT, version: BUNDLE_VERSION, plugins },
        check: () => {
          const now = catalog(this.dir, this.state.rules);
          for (const { name } of plugins) {
            if (now.errors.has(name) || now.entries.get(name)?.hash !== local.entries.get(name)?.hash)
              throw new Error(name + ' changed while syncing. Retry to compare the new copy.');
          }
        },
      });
      this.restart = true;
    } finally {
      this.writing = false;
    }
  }

  async fetchCopy(name, candidate, local, explicit = false) {
    if (local.entries.get(name)?.hash === candidate.hash) return;
    const peer = this.peers.find(
      (p) => p.id === candidate.peer && (explicit || this.state.trusted.includes(p.id)),
    );
    if (!peer) throw new Error('Source offline or untrusted. Sync again when it is available.');
    const entry = wireEntry(await this.peer.download(peer, name, candidate.hash), true);
    if (entry.name !== name || identity(entry) !== candidate.hash || entry.version !== candidate.version)
      throw new Error('Peer copy changed. Sync again.');
    return entry;
  }

  async discover() {
    const net = await this.net().catch((error) => ({
      self: { machine: 'This device' },
      peers: [],
      error: error.message,
    }));
    const results = await Promise.all(
      net.peers.map(async (p) => {
        try {
          return { ...p, list: await this.peer.inventory(p) };
        } catch {
          return null;
        } // Most Tailnet devices do not run DSH.
      }),
    );
    this.peers = results.filter(Boolean);
    return net;
  }

  // Refresh is a preview. It must never install another item as a side effect
  // of browsing, changing visibility, or selecting one plugin.
  async refresh() {
    const net = await this.discover();
    const local = this.observe(net.self.machine);
    const s = this.state;
    const previous = new Map(s.rows.map((row) => [row.name, row]));
    s.rows = [
      ...new Set([
        ...local.entries.keys(),
        ...local.errors.keys(),
        ...Object.keys(s.rules),
        ...Object.keys(s.conflicts),
      ]),
    ].map((name) => {
      const rev = local.entries.has(name) ? s.revisions[name] : null;
      const old = previous.get(name);
      const copies = s.conflicts[name];
      const status =
        s.rules[name] ??
        (local.errors.has(name)
          ? 'error'
          : copies
            ? 'conflict'
            : old?.hash === rev?.hash && old?.status === 'in sync'
              ? 'in sync'
              : 'local');
      return {
        name,
        ...rev,
        status,
        ...(copies && { copies: copies.map(summary), fingerprint: fingerprint(copies) }),
      };
    });
    s.errors = [
      ...(net.error ? [net.error] : []),
      ...[...local.errors].map(([name, error]) => name + ' · ' + error),
    ];
    this.save();
  }

  // Only the receiver decides how to handle a notification. Peer identity comes
  // from the socket and a fresh Tailnet lookup, never from the request payload.
  async receive(id, name, hash) {
    if (!this.state.trusted.includes(id)) return 'untrusted';
    if (this.busy || this.receiving) return 'busy';
    this.receiving = true;
    try {
      return await this.run(async () => {
        this.busy = true;
        try {
          if (!this.state.trusted.includes(id)) return 'untrusted';
          return await this.transfer({ id, name, hash });
        } finally {
          this.busy = false;
        }
      });
    } catch {
      return 'failed';
    } finally {
      this.receiving = false;
    }
  }

  async transfer({ id, name, hash }, explicit = false) {
    if (!eligible(name) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
      throw new Error('Invalid selection');
    if (this.state.rules[name]) return this.state.rules[name];
    if (this.isPrivate(name)) return 'private';
    if (this.state.conflicts[name]) return 'conflict';
    const net = await this.net();
    const source = net.peers.find((p) => p.id === id);
    if (!source) return 'stale';
    const list = await this.peer.inventory(source);
    this.peers = [...this.peers.filter((p) => p.id !== id), { ...source, list }];
    const offer = list.find((r) => r.name === name && r.hash === hash);
    if (!offer) return 'stale';
    const local = this.observe(net.self.machine);
    if (this.isPrivate(name)) return 'private';
    if (local.errors.has(name)) return 'failed';
    const here = local.entries.has(name) ? this.state.revisions[name] : null;
    const candidates = heads([...(here ? [here] : []), { ...offer, peer: id }]);
    const row = { name, ...here };
    let result;
    if (candidates.length > 1) {
      this.state.conflicts[name] = candidates;
      row.status = result = 'conflict';
      row.copies = candidates.map(summary);
      row.fingerprint = fingerprint(candidates);
    } else {
      const winner = candidates[0];
      if (winner.hash !== hash) return 'local';
      const entry = await this.fetchCopy(name, winner, local, explicit);
      if (entry) await this.install(local, [entry]);
      this.state.revisions[name] = summary(winner);
      this.state.visibility[name] ??= this.state.privateDefault ? 'receive-only' : 'shared';
      result = entry ? 'installed' : 'current';
      Object.assign(row, summary(winner), { status: entry ? 'installed' : 'in sync' });
    }
    this.state.rows = [row, ...this.state.rows.filter((r) => r.name !== name)];
    this.save();
    return result;
  }

  async push({ name, hash, targets }) {
    if (
      !eligible(name) ||
      !Array.isArray(targets) ||
      !targets.length ||
      targets.some((id) => !this.peers.some((p) => p.id === id))
    )
      throw new Error('Choose online devices');
    const net = await this.net();
    const local = this.observe(net.self.machine);
    if (
      this.state.visibility[name] !== 'shared' ||
      !local.entries.has(name) ||
      local.entries.get(name).hash !== hash ||
      this.state.conflicts[name]
    )
      throw new Error('Refresh the library and choose a shared, resolved plugin.');
    return Promise.all(
      [...new Set(targets)].map(async (id) => {
        const peer = net.peers.find((p) => p.id === id);
        const machine = this.peers.find((p) => p.id === id).machine;
        if (!peer) return { machine, status: 'stale' };
        try {
          const status = await this.peer.push(peer, name, hash);
          return { machine, status };
        } catch {
          return { machine, status: 'unreachable' };
        }
      }),
    );
  }

  async cycle(choice) {
    const s = this.state;
    const net = await this.discover();
    const remote = new Map();
    for (const p of this.peers) {
      if (!s.trusted.includes(p.id)) continue;
      for (const r of p.list) {
        if (!remote.has(r.name)) remote.set(r.name, []);
        remote.get(r.name).push({ ...r, peer: p.id });
      }
    }
    const local = this.observe(net.self.machine);
    const names = new Set([
      ...remote.keys(),
      ...local.entries.keys(),
      ...local.errors.keys(),
      ...Object.keys(s.rules),
      ...Object.keys(s.conflicts),
    ]);
    const rows = [],
      updates = [],
      changes = new Map();
    const errors = net.error ? [net.error] : [];
    let resolved = false;
    for (const name of names) {
      const here = local.entries.has(name) ? s.revisions[name] : null;
      const row = { name, ...(here && summary(here)), status: 'local' };
      rows.push(row);
      if (s.rules[name]) {
        row.status = s.rules[name];
        continue;
      }
      if (this.isPrivate(name)) {
        if (s.conflicts[name]) {
          row.status = 'conflict';
          row.copies = s.conflicts[name].map(summary);
        }
        continue;
      }
      if (local.errors.has(name)) {
        row.status = 'error';
        errors.push(name + ': ' + local.errors.get(name));
        continue;
      }
      // Retain unresolved branches when one of their devices goes offline.
      const candidates = heads([
        ...(here ? [here] : []),
        ...(remote.get(name) ?? []),
        ...(s.conflicts[name] ?? []),
      ]);
      let winner = candidates[0];
      if (!winner) continue;
      const choosing = choice?.name === name;
      if (candidates.length > 1) {
        s.conflicts[name] = candidates;
        row.status = 'conflict';
        row.copies = candidates.map(summary);
        if (!choosing) continue;
        winner = candidates.find((c) => c.hash === choice.hash);
        if (!winner || choice.fingerprint !== fingerprint(candidates)) {
          errors.push(name + ' changed. Review the new copies.');
          continue;
        }
        resolved = true;
      }
      try {
        // A local choice can authorize an exact one-time fetch. It never
        // promotes the source to an automatic sync peer.
        const explicit = choosing && candidates.length > 1 && choice.hash === winner.hash;
        const entry = await this.fetchCopy(name, winner, local, explicit);
        if (entry) updates.push(entry);
        const next =
          choosing && candidates.length > 1
            ? revision(s.device, net.self.machine, winner.hash, winner.version, candidates)
            : summary(winner);
        changes.set(name, { row, next, entry });
      } catch (error) {
        if (!row.copies) row.status = 'error';
        errors.push(name + ': ' + error.message);
      }
    }
    if (choice && !resolved) errors.push('That conflict is no longer current.');
    try {
      await this.install(local, updates);
      for (const [name, { row, next, entry }] of changes) {
        s.revisions[name] = next;
        s.visibility[name] ??= s.privateDefault ? 'receive-only' : 'shared';
        delete s.conflicts[name];
        delete row.copies;
        Object.assign(row, next, { status: entry ? 'installed' : remote.has(name) ? 'in sync' : 'local' });
      }
    } catch (error) {
      errors.push(error.message);
      for (const { row, entry } of changes.values()) if (entry && !row.copies) row.status = 'error';
    }
    for (const row of rows) if (row.copies) row.fingerprint = fingerprint(row.copies);
    s.rows = rows;
    s.errors = errors;
    s.lastSync = new Date().toISOString();
    this.save();
  }

  act(action = {}) {
    return this.run(async () => {
      this.busy = true;
      try {
        const { type, name, value } = action;
        const s = this.state;
        if (type === 'refresh') {
          await this.refresh();
        } else if (type === 'visibility' || type === 'privateDefault') {
          if (typeof value !== 'boolean') throw new Error('Invalid visibility');
          if (type === 'privateDefault') {
            this.observe('This device');
            s.privateDefault = value;
          } else {
            if (!eligible(name) || !s.rows.some((r) => r.name === name && r.version))
              throw new Error('Choose an installed plugin');
            s.visibility[name] = value ? 'private' : 'shared';
          }
        } else if (type === 'fetch') {
          const source = this.peers.find((p) => p.id === action.id);
          if (!source || (!s.trusted.includes(action.id) && action.confirm !== true))
            throw new Error('Confirm this one-time installation first.');
          const status = await this.transfer(action, true);
          return { ...this.view(), busy: false, results: [{ machine: source.machine, status }] };
        } else if (type === 'push') {
          const results = await this.push(action);
          return { ...this.view(), busy: false, results };
        } else if (type === 'interval') {
          if (![0, 15, 30, 60, 180, 360].includes(value)) throw new Error('Unknown interval');
          s.interval = value;
        } else if (type === 'trust') {
          if (!this.peers.some((p) => p.id === action.id) && !s.trusted.includes(action.id))
            throw new Error('Unknown source');
          s.trusted = s.trusted.filter((id) => id !== action.id);
          if (value === true) {
            s.trusted.push(action.id);
            s.labels[action.id] = this.peers.find((p) => p.id === action.id).machine;
          } else {
            delete s.labels[action.id];
            for (const [key, copies] of Object.entries(s.conflicts)) {
              s.conflicts[key] = copies.filter((c) => c.peer !== action.id);
              if (s.conflicts[key].length < 2) delete s.conflicts[key];
            }
          }
        } else if (type === 'rule') {
          if (
            !eligible(name) ||
            !s.rows.some((r) => r.name === name) ||
            !['blocked', 'frozen', 'sync'].includes(value)
          )
            throw new Error('Invalid plugin rule');
          if (value === 'blocked') {
            await this.install(null, [], [name]);
            delete s.revisions[name];
            delete s.visibility[name];
          }
          if (value === 'frozen' && !s.revisions[name])
            throw new Error('Install the plugin before freezing it.');
          if (value === 'sync') delete s.rules[name];
          else {
            s.rules[name] = value;
            delete s.conflicts[name];
          }
        } else if (type === 'choose') {
          if (!eligible(name) || !s.conflicts[name]) throw new Error('Conflict no longer pending');
        } else if (type !== 'sync') throw new Error('Invalid action');
        this.save();
        if (['rule', 'trust', 'sync', 'choose'].includes(type))
          await this.cycle(type === 'choose' ? action : null);
      } finally {
        this.busy = false;
      }
      return this.view();
    });
  }
}

function fingerprint(copies) {
  return copies
    .map((c) => c.hash)
    .sort()
    .join('.');
}
