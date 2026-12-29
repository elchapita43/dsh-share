// A wire entry carries only installable content. Never expose profile paths or
// hand a peer's dependency specifier, archive filename or raw YAML to pnpm/DSH.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { parseDocument, stringify } from 'yaml';
import { buildBundle, listPlugins, readManifest, validName } from './bundle.mjs';
import { sha256hex, unpackTarball } from './pack.mjs';

export const eligible = (name) =>
  validName(name) && name !== 'dshshare' && !name.startsWith('@deepseek-ai/');
const versionPattern = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
const privateKey =
  /key|secret|token|password|credential|auth|cookie|header|session|private|passphrase|endpoint|path|directory/i;
const localValue =
  /(?:^\s*(?:~|\/|[a-z]:[\\/]|\\\\)|\$\{|!!js|-----BEGIN|:\/\/[^/]*@|\b(?:sk-|gh[pousr]_|bearer ))/i;

function portable(value) {
  if (typeof value === 'string') return localValue.test(value) ? undefined : value;
  if (Array.isArray(value)) {
    const items = value.map(portable);
    return items.includes(undefined) ? undefined : items;
  }
  if (!value || typeof value !== 'object') return value;
  const result = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    if (privateKey.test(key) || Object.hasOwn(Object.prototype, key)) continue;
    const clean = portable(item);
    if (clean !== undefined) result[key] = clean;
  }
  return result;
}

function settings(entry) {
  const result = { rows: [], insertChildren: [] };
  const items = [];
  for (const kind of Object.keys(result)) {
    for (const text of entry.patch?.[kind] ?? []) {
      const doc = parseDocument(text, { schema: 'core' });
      if (doc.errors.length || doc.warnings.length) continue;
      const data = doc.toJS({ maxAliasCount: 0 });
      if (!Array.isArray(data) || data.length !== 1) continue;
      const row = data[0];
      if (!row || typeof row.id !== 'string' || !/^[\w.-]+$/.test(row.id)) continue;
      if (row.name !== undefined && row.name !== entry.name) continue;
      items.push({ kind, row });
    }
  }
  for (const { kind, row } of items) {
    const out = { id: row.id };
    if (row.name === entry.name) {
      out.name = entry.name;
      if (row.config) out.config = portable(row.config);
    } else if (kind !== 'rows' || !items.some((i) => i.row.name && i.row.id === row.id)) continue;
    if (typeof row.disabled === 'boolean') out.disabled = row.disabled;
    let text = stringify([out], { lineWidth: 0 }).trimEnd();
    if (kind === 'insertChildren') text = text.replace(/^/gm, '    ');
    result[kind].push(text);
  }
  return result;
}

export function wireEntry(p, incoming = false) {
  const { name, version } = p;
  if (!eligible(name) || typeof version !== 'string' || !versionPattern.test(version))
    throw new Error('Invalid plugin identity');
  const entry = { name, version, bundle: p.bundle === true, patch: settings(p) };
  if (p.source.kind === 'registry') {
    entry.source = { kind: 'registry', specifier: version };
  } else if (p.source.kind === 'local') {
    const bytes = Buffer.from(p.tarball.base64, 'base64');
    const sha256 = sha256hex(bytes);
    if (p.tarball.sha256 !== sha256) throw new Error('Archive checksum mismatch');
    if (incoming) {
      const dir = mkdtempSync(join(tmpdir(), 'dshshare-'));
      try {
        unpackTarball(bytes, dir, { maxOutputLength: 128 * 1024 * 1024 });
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (pkg.name !== name || pkg.version !== version) throw new Error('Package identity mismatch');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    entry.source = { kind: 'local' };
    entry.tarball = { sha256, base64: bytes.toString('base64'), bytes: bytes.length };
  } else throw new Error('Use a registry release or a local checkout for sync');
  return entry;
}

export function identity(entry) {
  // gzip output can vary with the platform's zlib version.
  const code = entry.tarball
    ? sha256hex(
        gunzipSync(Buffer.from(entry.tarball.base64, 'base64'), { maxOutputLength: 128 * 1024 * 1024 }),
      )
    : 'npm';
  return sha256hex(Buffer.from(JSON.stringify([entry.name, entry.version, code])));
}

export function catalog(dir, blocked = {}) {
  const entries = new Map(),
    errors = new Map();
  const { bundles } = readManifest(dir);
  const rank = (name) => (bundles.includes(name) ? bundles.indexOf(name) : bundles.length);
  for (const p of listPlugins(dir).sort((a, b) => rank(a.name) - rank(b.name))) {
    if (!eligible(p.name) || blocked[p.name] === 'blocked') continue;
    try {
      if (!p.version) throw new Error('Missing installation or version');
      const raw = buildBundle({ profileDir: dir, pluginNames: [p.name], snapshot: true }).bundle.plugins[0];
      const entry = wireEntry(raw);
      entries.set(p.name, { entry, hash: identity(entry) });
    } catch (err) {
      errors.set(p.name, err.message);
    }
  }
  return { entries, errors };
}
