import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { eligible } from './catalog.mjs';

const exec = promisify(execFile);
const PORT = 49243;
const protocol = 'dshshare/1';

function nodeInfo(node) {
  const ip = node.TailscaleIPs?.find(
    (ip) => isIPv4(ip) && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip),
  );
  if (ip && node.ID) return { ip, id: node.ID, machine: node.HostName || ip, port: PORT };
}

export function networkInfo(status) {
  const self = status.Self && nodeInfo(status.Self);
  if (!self || status.BackendState !== 'Running' || !status.Self.Online)
    throw new Error('Connect to Tailscale, then sync again.');
  const peers = Object.values(status.Peer ?? {})
    .filter((p) => p.Online && !p.ShareeNode)
    .map(nodeInfo)
    .filter(Boolean);
  return { self, peers };
}

export async function tailnet() {
  const paths =
    process.platform === 'win32'
      ? [join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')]
      : [
          '/usr/local/bin/tailscale',
          '/opt/homebrew/bin/tailscale',
          '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
          '/usr/bin/tailscale',
        ];
  const command = paths.find((p) => existsSync(p)) ?? 'tailscale';
  try {
    const { stdout } = await exec(command, ['status', '--json'], {
      timeout: 6000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return networkInfo(JSON.parse(stdout));
  } catch {
    throw new Error('Tailscale is unavailable. Start Tailscale and check its CLI.');
  }
}

export function send(res, code, data) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

// Peers can request a pull. They never supply a URL, install spec or remote command.
export async function listen(net, inventory, download, onPush) {
  const { self } = await net();
  const server = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    try {
      if (req.headers.origin !== undefined || req.headers['x-dshshare'] !== protocol)
        return send(res, 403, {});
      const current = await net();
      const callers = current.peers.filter((peer) => peer.ip === req.socket.remoteAddress);
      if (current.self.id !== self.id || current.self.ip !== self.ip || !callers.length)
        return send(res, 403, {});
      if (req.method === 'POST' && onPush && callers.length === 1) {
        const offer = /^\/v1\/request\/([^/?]+)\/([a-f0-9]{64})$/.exec(req.url);
        if (!offer || req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0)
          return send(res, 403, {});
        const name = decodeURIComponent(offer[1]);
        if (!eligible(name)) return send(res, 400, {});
        const status = await onPush(callers[0].id, name, offer[2]);
        return send(res, 200, { status });
      }
      if (req.method !== 'GET') return send(res, 403, {});
      if (req.url === '/v1/plugins') return send(res, 200, await inventory());
      const match = /^\/v1\/bundle\/([^/?]+)\/([a-f0-9]{64})$/.exec(req.url);
      if (match) {
        const name = decodeURIComponent(match[1]);
        const entry = eligible(name) && (await download(name, match[2]));
        if (entry) return send(res, 200, entry);
      }
      send(res, 404, {});
    } catch {
      send(res, 503, {});
    }
  });
  server.requestTimeout = 15000;
  server.maxConnections = 12;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(self.port, self.ip, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

async function request(peer, path, limit, timeout, method = 'GET') {
  const response = await fetch('http://' + peer.ip + ':' + peer.port + path, {
    method,
    headers: { 'x-dshshare': protocol },
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error('Peer refused the request (' + response.status + ')');
  const data = [];
  for await (const chunk of response.body) {
    limit -= chunk.length;
    if (limit < 0) throw new Error('Peer response exceeds safety limit');
    data.push(chunk);
  }
  return JSON.parse(Buffer.concat(data).toString('utf8'));
}

export function validateInventory(data) {
  if (!Array.isArray(data) || data.length > 2048) throw new Error('Invalid catalog');
  const names = new Set();
  for (const r of data) {
    if (
      (r.base != null && !/^[a-f0-9]{64}$/.test(r.base)) ||
      !eligible(r.name) ||
      names.has(r.name) ||
      !/^[a-f0-9]{64}$/.test(r.hash) ||
      typeof r.version !== 'string' ||
      r.version.length > 128 ||
      typeof r.machine !== 'string' ||
      r.machine.length > 256 ||
      !Number.isFinite(Date.parse(r.changed)) ||
      !r.clock ||
      Array.isArray(r.clock) ||
      typeof r.clock !== 'object' ||
      !Object.keys(r.clock).length ||
      Object.keys(r.clock).length > 256 ||
      Object.entries(r.clock).some(
        ([id, n]) => !/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(n) || n < 1,
      )
    )
      throw new Error('Invalid revision');
    names.add(r.name);
  }
  return data.map(({ name, hash, version, clock, changed, machine, base }) => ({
    name,
    hash,
    version,
    clock,
    changed,
    machine,
    base,
  }));
}

export async function inventory(peer) {
  return validateInventory(await request(peer, '/v1/plugins', 2 * 1024 * 1024, 4500));
}
export function download(peer, name, hash) {
  return request(peer, '/v1/bundle/' + encodeURIComponent(name) + '/' + hash, 64 * 1024 * 1024, 30000);
}

export async function push(peer, name, hash) {
  const { status } = await request(
    peer,
    '/v1/request/' + encodeURIComponent(name) + '/' + hash,
    1024,
    90000,
    'POST',
  );
  if (
    ![
      'installed',
      'current',
      'local',
      'blocked',
      'frozen',
      'private',
      'conflict',
      'untrusted',
      'busy',
      'stale',
      'failed',
    ].includes(status)
  )
    throw new Error('Unknown push response');
  return status;
}
