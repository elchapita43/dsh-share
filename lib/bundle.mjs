/**
 * dshshare core — everything that reads or writes a DSH profile.
 *
 * Shared by the DSH plugin and offline CLI.
 *
 * Two design rules drive everything below.
 *
 * 1. The patch layer is handled as TEXT, never as parsed-then-serialized YAML.
 *    A real `cordis.patch.yml` carries comments, `!!js` expressions, and
 *    duplicate `id:` rows that a round-trip would silently destroy — and the
 *    profile's patch layer is the single most user-edited file in the whole
 *    install. So rows are moved as verbatim line blocks.
 *
 * 2. A profile edit is a transaction. `applyBundle` computes a full plan, shows
 *    it under --dry-run, snapshots the two files it can change, writes through
 *    temp-file+rename, and restores both files if the install step fails.
 */
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  readlinkSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, hostname, platform, arch } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  packDirectory, sha256hex, tarballFileName, runPnpmInstall,
} from './pack.mjs';

export const BUNDLE_FORMAT = 'dshshare.bundle';
export const BUNDLE_VERSION = 1;
export const BUNDLE_FILE = 'dshshare-bundle.json';
export const VENDOR_DIR = '.dshshare/vendor';
const BACKUP_DIR = '.dshshare/backups';

/** Bundles that ship inside DSH itself: never shared, never a dependency of ours. */
const INBOX_BUNDLES = new Set([
  'dshshare',
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-headless',
]);

/* ------------------------------------------------------------------ *
 * Profile resolution
 * ------------------------------------------------------------------ */

export function resolveDshHome(env = process.env) {
  const configured = env.DSH_HOME?.trim();
  return resolve(configured && configured.length > 0 ? configured : join(homedir(), '.dsh'));
}

/**
 * Locate the profile directory to operate on.
 *
 * When the user names no profile we infer one: DSH Desktop owns `desktop`,
 * plain `dsh web` owns `web`. Guessing wrong is the one mistake that would
 * write into a profile the user did not mean, so the caller always reports
 * `name` and `inferred` back to the user.
 */
export function resolveProfileDir({ profile, explicit, dshHome } = {}) {
  const home = dshHome ?? resolveDshHome();
  const profilesRoot = join(home, 'profiles');

  if (explicit) return { dir: resolve(explicit), name: basename(resolve(explicit)), inferred: false, dshHome: home };
  if (profile) return { dir: join(profilesRoot, profile), name: profile, inferred: false, dshHome: home };

  let available = [];
  try {
    available = readdirSync(profilesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .filter((n) => existsSync(join(profilesRoot, n, 'package.json')));
  } catch {
    throw new Error(`no DSH profiles found under ${profilesRoot}. Pass --profile <name>.`);
  }

  for (const candidate of ['desktop', 'web']) {
    if (available.includes(candidate)) {
      return { dir: join(profilesRoot, candidate), name: candidate, inferred: true, dshHome: home };
    }
  }
  if (available.length === 1) {
    return { dir: join(profilesRoot, available[0]), name: available[0], inferred: true, dshHome: home };
  }
  throw new Error(
    available.length === 0
      ? `no DSH profiles found under ${profilesRoot}. Pass --profile <name>.`
      : `several profiles exist (${available.join(', ')}). Pass --profile <name> to choose one.`,
  );
}

export function readManifest(profileDir) {
  const file = join(profileDir, 'package.json');
  if (!existsSync(file)) throw new Error(`not a DSH profile (no package.json): ${profileDir}`);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const dependencies = (raw.dependencies && typeof raw.dependencies === 'object' && !Array.isArray(raw.dependencies))
    ? raw.dependencies
    : {};
  const bundles = Array.isArray(raw.dsh?.profile?.bundles) ? [...raw.dsh.profile.bundles] : [];
  return { dependencies, bundles, raw };
}

/** Version string of an installed package, or null. */
function installedVersion(profileDir, name, specifier) {
  // node_modules first (that is what the loader will read), then the link:
  // source directory, which is the only place a version exists when the
  // symlink was never materialised or points at a missing directory.
  const candidates = [join(profileDir, 'node_modules', name, 'package.json')];
  const linked = specifier === undefined ? null : localPathFromSpecifier(profileDir, specifier);
  if (linked) candidates.push(join(linked, 'package.json'));
  for (const candidate of candidates) {
    const pkg = readJsonSafe(candidate);
    if (pkg?.version) return pkg.version;
  }
  return null;
}

/**
 * Resolve the directory holding a plugin's real files.
 *
 * `link:` deps and copied `file:` deps both land in node_modules; the local
 * source path in the manifest is the more faithful answer when it still
 * exists, because a `link:` symlink target is what the user actually edits.
 */
export function resolvePluginDir(profileDir, name, specifier) {
  const fromSpec = localPathFromSpecifier(profileDir, specifier);
  if (fromSpec && existsSync(fromSpec)) {
    try {
      const st = statSync(fromSpec);
      if (st.isDirectory()) return realpathSync(fromSpec);
    } catch { /* keep falling back */ }
  }
  const nm = join(profileDir, 'node_modules', name);
  if (existsSync(nm)) {
    try {
      const st = lstatSync(nm);
      return realpathSync(nm);
    } catch {
      return nm;
    }
  }
  return null;
}

/** Extract a filesystem path from a local-style dependency specifier, if it is one. */
function localPathFromSpecifier(profileDir, specifier) {
  if (typeof specifier !== 'string') return null;
  const spec = specifier.trim();
  const prefixes = ['link:', 'file:', 'portal:', 'workspace:'];
  for (const prefix of prefixes) {
    if (spec.startsWith(prefix)) {
      const rest = spec.slice(prefix.length);
      if (rest === '' || rest === '*' || rest === '^' || rest === '~') return null;
      return isAbsolute(rest) ? rest : resolve(profileDir, rest);
    }
  }
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('~/') || spec.startsWith('~\\')) {
    return spec.startsWith('~') ? resolve(homedir(), spec.slice(2)) : resolve(profileDir, spec);
  }
  if (isAbsolute(spec)) return spec;
  if (/^[A-Za-z]:[\\/]/.test(spec)) return spec; // Windows drive path
  return null;
}

/** Classify a dependency specifier for sharing purposes. */
export function classifySpecifier(profileDir, specifier) {
  const spec = typeof specifier === 'string' ? specifier.trim() : '';
  const localPath = localPathFromSpecifier(profileDir, spec);
  if (localPath) return { kind: 'local', path: localPath, specifier: spec };
  if (/^(git\+|git:|github:|https?:\/\/|git@)/i.test(spec) || /github\.com/i.test(spec)) {
    return { kind: 'git', specifier: spec, portable: !/^file:|^link:/i.test(spec) };
  }
  return { kind: 'registry', specifier: spec, version: spec.replace(/^[~^=v]/, '') };
}

/* ------------------------------------------------------------------ *
 * Patch layer: text surgery
 * ------------------------------------------------------------------ */

const TOP_ROW_RE = /^- /;
const INSERT_CHILD_RE = /^    - /;

/**
 * Split the patch file into its preamble (everything before the first top-level
 * row: comments and blank lines) and its top-level row blocks, each kept as its
 * original lines. Round-tripping the array reproduces the file byte-for-byte.
 */
export function splitPatch(patchText) {
  const lines = patchText.split('\n');
  const preamble = [];
  const rows = [];
  let current = null;

  for (const line of lines) {
    if (TOP_ROW_RE.test(line)) {
      if (current) rows.push(current);
      current = { lines: [line], text: null };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) rows.push(current);

  for (const row of rows) row.text = row.lines.join('\n');
  return { preamble, rows };
}

/**
 * Exact inverse of {@link splitPatch}: the preamble's lines followed by every
 * row's own lines, in their original order. No normalisation at all — spacing
 * between rows belongs to the previous row's block, so concatenating is what
 * makes the round-trip byte-identical.
 */
export function joinPatch({ preamble, rows }) {
  return [...preamble, ...rows.flatMap((row) => row.lines)].join('\n');
}

/** Read a top-level `key: value` from a row block (indent 2 only). */
function rowField(lines, key) {
  // A top-level row's first key sits on the `- key:` head line; every later key
  // is indented two spaces. Both must be readable or `id:` on `- id: X` is
  // invisible, which would silently drop an id-only sibling row.
  const head = new RegExp(`^- ${key}:\\s*(.*)$`);
  const body = new RegExp(`^  ${key}:\\s*(.*)$`);
  for (const line of lines) {
    const m = line.match(head) ?? line.match(body);
    if (m) return unquote(m[1]);
  }
  return null;
}

function unquote(value) {
  if (typeof value !== 'string') return value;
  const v = value.trim();
  if (v.length >= 2) {
    const first = v[0];
    const last = v[v.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) return v.slice(1, -1);
  }
  return v;
}

/** Split a `- insert:` carrier row into its child blocks (indent 4). */
function splitInsertChildren(rowLines) {
  const children = [];
  let current = null;
  let head = [];
  for (const line of rowLines) {
    if (INSERT_CHILD_RE.test(line)) {
      if (current) children.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    } else {
      head.push(line);
    }
  }
  if (current) children.push(current);
  return { head, children };
}

/**
 * Collect every patch row belonging to `names`.
 *
 * Matching runs in two passes on purpose. A plugin's config row carries
 * `name: <package>`; a sibling row that just disables it carries only the same
 * `id:` and no `name:` at all (that is exactly how DSH's market writes a
 * toggle). Matching on name alone would silently drop the disabled state.
 */
export function extractPatchRows(patchText, names) {
  const wanted = new Set(names);
  const { preamble, rows } = splitPatch(patchText);

  const kept = [];
  const matchedIds = new Set();
  const topRows = [];
  const insertChildren = [];

  for (const row of rows) {
    const name = rowField(row.lines, 'name');
    const isInsertCarrier = /^- insert:\s*$/.test(row.lines[0]);

    if (isInsertCarrier) {
      const { head, children } = splitInsertChildren(row.lines);
      const hit = [];
      const rest = [];
      for (const child of children) {
        const childName = childField(child, 'name');
        if (childName && wanted.has(childName)) hit.push(child);
        else rest.push(child);
      }
      if (hit.length > 0) {
        for (const child of hit) {
          const id = childField(child, 'id');
          if (id) matchedIds.add(id);
          insertChildren.push(child.join('\n'));
        }
        // Keep any children that were not taken; drop the carrier when empty.
        if (rest.length > 0) {
          kept.push({ lines: [...head, ...rest.flat()] });
        }
      } else {
        kept.push(row);
      }
      continue;
    }

    if (name && wanted.has(name)) {
      const id = rowField(row.lines, 'id');
      if (id) matchedIds.add(id);
      topRows.push(row.text);
      continue;
    }
    kept.push(row);
  }

  // Pass two: a row with a matched id but no name is a sibling toggle/override
  // (`- id: X` / `  disabled: true`) and must travel with its plugin.
  const finalKept = [];
  for (const row of kept) {
    const id = rowField(row.lines, 'id');
    const name = rowField(row.lines, 'name');
    if (id && matchedIds.has(id) && !name) topRows.push(row.text);
    else finalKept.push(row);
  }

  return { preamble, keptRows: finalKept, topRows, insertChildren };
}

/** Read `key: value` from an insert child block: `- id:` at 4 spaces, fields at 6. */
function unquoteFieldAt(line, key) {
  const first = line.match(new RegExp(`^    - ${key}:\\s*(.*)$`));
  if (first) return unquote(first[1]);
  const rest = line.match(new RegExp(`^      ${key}:\\s*(.*)$`));
  return rest ? unquote(rest[1]) : null;
}

/** Read any key from a child block, checking both the `- key:` head and the body. */
function childField(childLines, key) {
  for (const line of childLines) {
    const found = unquoteFieldAt(line, key);
    if (found !== null) return found;
  }
  return null;
}

/** Absolute paths inside a patch row will not exist on the other machine. */
export function findAbsolutePaths(text) {
  const found = new Set();
  for (const line of text.split('\n')) {
    const value = line.replace(/^\s*[-\w]+:\s*/, '').trim();
    if (value === '') continue;
    // Strip a wrapping pair of quotes before judging the value.
    const bare = /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value;
    // A POSIX absolute path only counts where a value *starts* with it, which
    // keeps URLs (`https://…`) and mid-token slashes out of the report.
    const posix = bare.match(/^\/[^\s:'"]+/);
    if (posix && !bare.startsWith('//')) found.add(posix[0]);
    const win = bare.match(/^[A-Za-z]:[\\/][^\s:'"]+/);
    if (win) found.add(win[0]);
  }
  return [...found];
}

/* ------------------------------------------------------------------ *
 * buildBundle — export side
 * ------------------------------------------------------------------ */

export function buildBundle({ profileDir, profileName, pluginNames, snapshot = false, all = false } = {}) {
  if (!profileDir) throw new Error('buildBundle: profileDir is required');
  const { dependencies, bundles } = readManifest(profileDir);
  const installed = Object.keys(dependencies).filter((n) => !INBOX_BUNDLES.has(n));

  let selected;
  if (all) {
    selected = installed;
  } else {
    selected = [...new Set(pluginNames ?? [])];
    if (selected.length === 0) {
      throw new Error(
        installed.length === 0
          ? 'no plugins installed in this profile'
          : `name at least one plugin, or pass --all.\nInstalled: ${installed.join(', ')}`,
      );
    }
    const unknown = selected.filter((n) => !dependencies[n]);
    if (unknown.length > 0) {
      throw new Error(
        `not installed in this profile: ${unknown.join(', ')}\nInstalled: ${installed.join(', ')}`,
      );
    }
  }

  const patchPath = join(profileDir, 'cordis.patch.yml');
  const patchText = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '[]\n';
  const { topRows, insertChildren } = extractPatchRows(patchText, selected);

  const warnings = [];
  const plugins = [];

  for (const name of selected) {
    const specifier = dependencies[name];
    const info = classifySpecifier(profileDir, specifier);
    const version = installedVersion(profileDir, name, specifier);

    const entry = {
      name,
      version: version ?? '0.0.0',
      bundle: bundles.includes(name),
      source: { kind: info.kind, specifier },
      patch: { rows: [], insertChildren: [] },
    };

    // Attach the patch rows whose `name:` is this package.
    for (const rowText of topRows) {
      const lines = rowText.split('\n');
      if (unquote(rowField(lines, 'name') ?? '') === name) entry.patch.rows.push(rowText);
    }

    // Rows matched only by id (disable toggles) are attached to whichever plugin
    // owned that id — the config row for the same id.
    const ids = new Set();
    for (const rowText of entry.patch.rows) {
      const id = rowField(rowText.split('\n'), 'id');
      if (id) ids.add(id);
    }
    for (const childText of insertChildren) {
      const lines = childText.split('\n');
      if (childField(lines, 'name') === name) ids.add(childField(lines, 'id'));
    }
    for (const rowText of topRows) {
      if (entry.patch.rows.includes(rowText)) continue;
      const id = rowField(rowText.split('\n'), 'id');
      const rowName = rowField(rowText.split('\n'), 'name');
      if (id && ids.has(id) && !rowName) entry.patch.rows.push(rowText);
    }
    for (const childText of insertChildren) {
      if (childField(childText.split('\n'), 'name') === name) {
        entry.patch.insertChildren.push(childText);
      }
    }

    if (entry.patch.rows.length + entry.patch.insertChildren.length === 0) {
      warnings.push(`${name}: no cordis.patch.yml row found — it will install but may need enabling by hand.`);
    }

    for (const rowText of [...entry.patch.rows, ...entry.patch.insertChildren]) {
      const paths = findAbsolutePaths(rowText);
      for (const p of paths) {
        warnings.push(`${name}: config points at ${p} — that path will not exist on the other machine.`);
      }
    }

    if (info.kind === 'local' || (snapshot && info.kind === 'git')) {
      const dir = resolvePluginDir(profileDir, name, specifier);
      if (!dir) throw new Error(`${name}: local plugin source not found (${specifier}). Is it still on disk?`);
      const pkg = readJsonSafe(join(dir, 'package.json'));
      if (!pkg) throw new Error(`${name}: ${dir} has no package.json — not a plugin package.`);
      const pkgVersion = pkg.version ?? entry.version;
      entry.version = pkgVersion;

      // Exclude machine-local state and common credential files.
      const tgz = packDirectory(dir, {
        name,
        version: pkgVersion,
        skipLinks: true,
        exclude: ['.env*', '.npmrc', '.yarnrc*', '*.pem', '*.key', '*.p12', '*.pfx', '.dshshare', '.credentials*', 'credentials.json', 'docs', 'test', 'tests', '__tests__', 'coverage', '*.log', '.github'],
      });
      entry.tarball = {
        file: tarballFileName(name, pkgVersion),
        sha256: sha256hex(tgz),
        bytes: tgz.length,
        base64: tgz.toString('base64'),
      };
      entry.source = { kind: 'local', specifier, resolvedDir: dir };
    } else if (info.kind === 'git') {
      if (!/^(https?:\/\/|git\+https?:\/\/|github:|git@)/i.test(info.specifier)) {
        warnings.push(`${name}: git specifier "${info.specifier}" is not a URL — the other machine may not resolve it.`);
      }
    } else {
      entry.source = { kind: 'registry', specifier };
    }

    plugins.push(entry);
  }

  const dshVersion = readJsonSafe(join(profileDir, 'node_modules', 'dshmarket', 'package.json'))?.version ?? null;

  const bundle = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    createdAt: new Date().toISOString(),
    source: {
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      dshVersion,
      profile: profileName ?? basename(profileDir),
    },
    plugins,
  };

  return { bundle, warnings };
}

function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

/* ------------------------------------------------------------------ *
 * applyBundle — import side
 * ------------------------------------------------------------------ */

/** Serialize a bundle for transport, stripping bulky payloads when asked. */
export function serializeBundle(bundle, { includeTarballs = true } = {}) {
  const copy = JSON.parse(JSON.stringify(bundle));
  if (!includeTarballs) {
    for (const p of copy.plugins) if (p.tarball) delete p.tarball.base64;
  }
  return JSON.stringify(copy, null, 2);
}

export function validName(name) {
  return typeof name === 'string' && name.length <= 214 && !Object.hasOwn(Object.prototype, name)
    && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name);
}

export function validateBundle(value) {
  if (value === null || typeof value !== 'object') throw new Error('bundle is not a JSON object');
  if (value.format !== BUNDLE_FORMAT) {
    throw new Error(`unrecognised file: format is ${JSON.stringify(value.format)}, expected "${BUNDLE_FORMAT}"`);
  }
  if (value.version !== BUNDLE_VERSION) {
    throw new Error(`bundle version ${value.version} is not supported (this tool reads version ${BUNDLE_VERSION})`);
  }
  if (!Array.isArray(value.plugins)) throw new Error('bundle has no plugins array');
  for (const p of value.plugins) {
    if (!p || typeof p.name !== 'string' || p.name === '') throw new Error('bundle has a plugin with no name');
    if (!validName(p.name)) throw new Error(`invalid plugin name: ${p.name}`);
    if (p.source?.kind === 'local' && !p.tarball?.base64) {
      throw new Error(`${p.name}: local plugin is missing its code — the bundle was exported without tarballs`);
    }
  }
  return value;
}

/**
 * Plan and apply a bundle.
 *
 * Nothing is written until the plan is complete. Writes go through a temp file
 * and a rename, the two files that can change are copied to
 * `.dshshare/backups/<timestamp>/` first, and a failed install restores both.
 */
export async function applyBundle(options = {}) {
  if (options.dryRun) return applyLocked(options);
  // Follow DSH's own package.json.lock protocol so its manager cannot edit mid-install.
  const lock = join(options.profileDir, 'package.json.lock');
  writeFileSync(lock, process.pid + '\n', { flag: 'wx', mode: 0o600 });
  try {
    options.check?.();
    return await applyLocked(options);
  } finally {
    rmSync(lock, { force: true });
  }
}

async function applyLocked({ profileDir, bundle, pluginNames, all = false, dryRun = false, onLog,
                             remove = [], sync = false, packageManager } = {}) {
  validateBundle(bundle);
  const { dependencies, raw: manifestRaw } = readManifest(profileDir);
  // The exact bytes on disk, so a rollback restores the file rather than a
  // re-serialisation of it. Re-indenting a user's package.json is a change.
  const manifestPath = join(profileDir, 'package.json');
  const originalManifestText = readFileSync(manifestPath, 'utf8');


  const available = bundle.plugins.map((p) => p.name);
  let selected;
  if (all) {
    selected = available;
  } else {
    const requested = [...new Set(pluginNames ?? [])];
    if (requested.length === 0) {
      throw new Error(available.length === 0
        ? 'the bundle contains no plugins'
        : `name at least one plugin, or pass --all.\nIn the bundle: ${available.join(', ')}`);
    }
    const missing = requested.filter((n) => !available.includes(n));
    if (missing.length > 0) {
      throw new Error(`not in this bundle: ${missing.join(', ')}\nIn the bundle: ${available.join(', ')}`);
    }
    selected = requested;
  }

  const plan = { install: [], bundlesAdded: [], patchRowsAdded: [], alreadyPresent: [], warnings: [], changes: [] };

  const manifest = JSON.parse(JSON.stringify(manifestRaw));
  manifest.dependencies = manifest.dependencies ?? {};
  manifest.dsh = manifest.dsh ?? {};
  manifest.dsh.profile = manifest.dsh.profile ?? {};
  const bundleList = Array.isArray(manifest.dsh.profile.bundles) ? [...manifest.dsh.profile.bundles] : [];

  const patchPath = join(profileDir, 'cordis.patch.yml');
  const originalPatchText = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : null;
  let patchText = originalPatchText ?? '[]\n';
  const linked = new Map();
  for (const name of remove) {
    if (!validName(name) || INBOX_BUNDLES.has(name)) throw new Error('Protected package');
    if (!Object.hasOwn(dependencies, name)) continue;
    // pnpm's hoisted linker can leave an orphan link when removing a link: dependency.
    const path = join(profileDir, 'node_modules', name);
    if (dependencies[name].startsWith('link:') && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      linked.set(path, readlinkSync(path));
    }
    delete manifest.dependencies[name];
    const index = bundleList.indexOf(name);
    if (index >= 0) bundleList.splice(index, 1);
    const { preamble, keptRows } = extractPatchRows(patchText, [name]);
    patchText = joinPatch({ preamble, rows: keptRows });
    if (!keptRows.length && !patchText.includes('[]')) patchText += '\n[]\n';
    plan.changes.push('remove ' + name);
  }

  const vendorDir = join(profileDir, VENDOR_DIR);
  const tarballsToWrite = [];

  for (const entry of bundle.plugins.filter((p) => selected.includes(p.name))) {
    const already = dependencies[entry.name];
    let spec;

    if (entry.source.kind === 'local') {
      if (!entry.tarball?.base64) throw new Error(`${entry.name}: bundle carries no code for this local plugin`);
      const bytes = Buffer.from(entry.tarball.base64, 'base64');
      const digest = sha256hex(bytes);
      if (entry.tarball.sha256 && digest !== entry.tarball.sha256) {
        throw new Error(`${entry.name}: tarball checksum mismatch (expected ${entry.tarball.sha256.slice(0, 12)}…, got ${digest.slice(0, 12)}…) — the bundle is corrupt`);
      }
      const fileName = sync || entry.tarball.sha256
        ? digest + '.tgz' : tarballFileName(entry.name, entry.version);
      tarballsToWrite.push({ fileName, bytes });
      spec = `file:./${VENDOR_DIR.split(sep).join('/')}/${fileName}`;
    } else {
      spec = entry.source.specifier;
    }

    if (already !== undefined && already === spec) {
      plan.alreadyPresent.push(entry.name);
    } else {
      manifest.dependencies[entry.name] = spec;
      plan.install.push({ name: entry.name, spec, replaced: already ?? null });
      plan.changes.push(`${already ? 're-point' : 'add'} dependency ${entry.name} → ${spec}`);
    }

    if (sync && already !== undefined) continue; // Never touch local settings on update.
    if (entry.bundle && !bundleList.includes(entry.name)) {
      bundleList.push(entry.name);
      plan.bundlesAdded.push(entry.name);
      plan.changes.push(`add ${entry.name} to dsh.profile.bundles`);
    }

    const rowsToAdd = [...(entry.patch?.rows ?? []), ...(entry.patch?.insertChildren ?? [])];
    for (const rowText of rowsToAdd) {
      const child = /^    - /.test(rowText);
      const field = child ? childField : rowField;
      const id = field(rowText.split('\n'), 'id');
      const name = field(rowText.split('\n'), 'name');
      if (child && extractPatchRows(patchText, [name]).insertChildren.length) continue;
      const present = patchHasRow(patchText, { id, name });
      if (present) continue;
      patchText = appendPatchRow(patchText, child ? '- insert:\n' + rowText : rowText);
      plan.patchRowsAdded.push({ plugin: entry.name, id, name });
      plan.changes.push(`add patch row${id ? ` id: ${id}` : ''} for ${entry.name}`);
    }

    for (const rowText of rowsToAdd) {
      for (const p of findAbsolutePaths(rowText)) {
        plan.warnings.push(`${entry.name}: config points at ${p} — that path does not exist here; edit it after install.`);
      }
    }
    if (entry.source.kind === 'registry' && !installedVersion(profileDir, entry.name, spec)) {
      plan.warnings.push(`${entry.name}: comes from npm at ${spec} — installing it needs network access.`);
    }
  }

  manifest.dsh.profile.bundles = bundleList;

  const result = { plan, applied: [], warnings: plan.warnings, dryRun };
  if (dryRun) return result;

  if (plan.changes.length === 0) return result;

  // --- write phase -------------------------------------------------
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();
  const backupDir = join(profileDir, BACKUP_DIR, stamp);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const lockPath = join(profileDir, 'pnpm-lock.yaml');
  const originals = new Map([[manifestPath, originalManifestText], [patchPath, originalPatchText],
    [lockPath, existsSync(lockPath) ? readFileSync(lockPath) : null]]);
  for (const [file, bytes] of originals) {
    if (bytes !== null) writeFileSync(join(backupDir, basename(file)), bytes, { mode: 0o600 });
  }
  for (const { fileName, bytes } of tarballsToWrite) {
    mkdirSync(vendorDir, { recursive: true });
    atomicWrite(join(vendorDir, fileName), bytes);
  }
  try {
    if (patchText !== originalPatchText) atomicWrite(patchPath, patchText);
    atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    if (plan.install.length || remove.length) {
      const { code, output } = await runPnpmInstall(profileDir, { onLog, packageManager });
      if (code !== 0) throw new Error('pnpm install failed: ' + output.slice(-900));
      for (const [path, target] of linked) {
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(path) === target) {
          unlinkSync(path); // Remove only the unchanged link. Never traverse the user's checkout.
        }
      }
    }
  } catch (error) {
    for (const [file, bytes] of originals) {
      if (bytes === null) rmSync(file, { force: true });
      else atomicWrite(file, bytes);
    }
    throw new Error(error.message + '\nRolled back profile files. Backup: ' + backupDir);
  }

  result.applied = plan.install.map((i) => i.name);
  result.backupDir = backupDir;
  return result;
}

function patchHasRow(patchText, { id, name }) {
  const { rows } = splitPatch(patchText);
  for (const row of rows) {
    const rowId = rowField(row.lines, 'id');
    const rowName = rowField(row.lines, 'name');
    if (name && rowName === name) return true;
    // A row with an `id` but no `name` is a toggle (e.g. `disabled: true`) that
    // lives in a SEPARATE sibling row sharing the plugin's id. It is only
    // already-present if an existing row is itself a nameless row with that id —
    // matching the named config row would drop the toggle and re-enable a
    // plugin the user had turned off.
    if (id && !name && rowId === id && !rowName) return true;
    if (id && name && rowId === id && rowName === name) return true;
  }
  return false;
}

/** Append a top-level row, replacing a bare `[]` document if that is all there is. */
function appendPatchRow(patchText, rowText) {
  const trimmed = patchText.trimEnd();
  if (/^\[\]$/m.test(trimmed) || trimmed === '') {
    // Keep any leading comment lines, drop only the empty flow sequence.
    const lines = patchText.split('\n');
    const index = lines.findIndex((l) => l.trim() === '[]');
    const head = index >= 0 ? lines.slice(0, index) : lines;
    const headText = head.join('\n').replace(/\n+$/, '');
    return `${headText}\n${rowText.replace(/\n+$/, '')}\n`;
  }
  return `${trimmed}\n${rowText.replace(/\n+$/, '')}\n`;
}

export function atomicWrite(file, content) {
  const tmp = `${file}.dshshare-tmp-${randomUUID()}`;
  writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/* ------------------------------------------------------------------ *
 * Listing and status helpers
 * ------------------------------------------------------------------ */

/** Installed plugins with a portability verdict, for `list` and `status`. */
export function listPlugins(profileDir) {
  const { dependencies, bundles } = readManifest(profileDir);
  return Object.entries(dependencies)
    .filter(([name]) => !INBOX_BUNDLES.has(name))
    .map(([name, specifier]) => {
      const info = classifySpecifier(profileDir, specifier);
      const version = installedVersion(profileDir, name, specifier);
      return {
        name,
        specifier,
        version,
        bundle: bundles.includes(name),
        kind: info.kind,
        portable: info.kind !== 'git' || Boolean(info.portable),
        resolvedDir: info.kind === 'local' ? resolvePluginDir(profileDir, name, specifier) : null,
      };
    });
}

export function diffBundleAgainstProfile(profileDir, bundle) {
  const { dependencies } = readManifest(profileDir);
  return bundle.plugins.map((p) => ({
    name: p.name,
    inBundle: p.version,
    installed: dependencies[p.name] !== undefined,
    installedVersion: installedVersion(profileDir, p.name),
  }));
}

export { extractPatchRows as _extractPatchRows, splitPatch as _splitPatch, joinPatch as _joinPatch };
