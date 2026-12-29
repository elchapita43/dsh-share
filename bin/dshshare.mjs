#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import readline from 'node:readline/promises';

/**
 * Version reported by `--version`. Read from package.json so it cannot drift
 * from the published manifest; falls back only if the file is unreadable.
 */
export const VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/* ------------------------------------------------------------------ *
 * Errors and exit codes
 * ------------------------------------------------------------------ */

/** A problem the user can fix (bad flag, unknown plugin): exit 1. */
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
    this.exitCode = 1;
    this.kind = 'user';
  }
}

/** A missing precondition — no pnpm, no token, no reachable GitHub: exit 2. */
export class EnvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnvError';
    this.exitCode = 2;
    this.kind = 'env';
  }
}

/* ------------------------------------------------------------------ *
 * Argument parsing (pure)
 * ------------------------------------------------------------------ */

export const COMMANDS = ['list', 'status', 'export', 'import', 'doctor'];

const VALUE_FLAGS = new Set(['profile', 'out', 'from']);
const BOOLEAN_FLAGS = new Set(['json', 'dry-run', 'help', 'all', 'yes', 'version']);

/**
 * Parse argv (already sliced past node and the script path).
 *
 * Returns `{ command, plugins, flags, errors, help }` and never throws, so it
 * is safe to unit-test directly.
 */
export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
  const errors = [];
  const plugins = [];
  let command = null;
  const flags = {
    profile: null,
    out: null,
    from: null,
    json: false,
    dryRun: false,
    help: false,
    all: false,
    yes: false,
    version: false,
  };

  const seen = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];

    if (arg === '--') {
      for (const rest of args.slice(i + 1)) plugins.push(rest);
      break;
    }

    if (arg === '-h') {
      flags.help = true;
      continue;
    }

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const rawName = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inlineValue = eq === -1 ? null : arg.slice(eq + 1);
      const name = rawName === 'dryrun' ? 'dry-run' : rawName;

      if (name === 'help') {
        if (inlineValue !== null) errors.push('--help does not take a value');
        flags.help = true;
        continue;
      }
      if (name === 'version') {
        if (inlineValue !== null) errors.push('--version does not take a value');
        flags.version = true;
        continue;
      }
      if (name === 'json' || name === 'all' || name === 'yes' || name === 'dry-run') {
        if (inlineValue !== null) {
          errors.push(`--${name} does not take a value`);
          continue;
        }
        if (name === 'dry-run') flags.dryRun = true;
        else flags[name] = true;
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        if (seen.has(name)) {
          errors.push(`--${name} given more than once`);
          continue;
        }
        seen.add(name);
        let value = inlineValue;
        if (value === null) {
          const next = args[i + 1];
          if (next === undefined || (next.startsWith('--') && next !== '--')) {
            errors.push(`--${name} needs a value`);
            continue;
          }
          value = next;
          i += 1;
        }
        if (value === '') {
          errors.push(`--${name} needs a non-empty value`);
          continue;
        }
        flags[name] = value;
        continue;
      }
      errors.push(`unknown option: ${arg}`);
      continue;
    }

    if (arg.startsWith('-') && arg !== '-') {
      errors.push(`unknown option: ${arg}`);
      continue;
    }

    if (command === null) command = arg;
    else plugins.push(arg);
  }

  if (command !== null && !COMMANDS.includes(command)) {
    errors.push(`unknown command: ${command}`);
    command = null;
  }

  return { command, plugins, flags, errors, help: flags.help };
}

/* ------------------------------------------------------------------ *
 * Output helpers
 * ------------------------------------------------------------------ */

function useColor(stream) {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  if ('NO_COLOR' in process.env && process.env.NO_COLOR === '') return false;
  return stream.isTTY === true;
}

/** One output object, so `--json` can silence the human channel in one place. */
function createIO({ json = false, stream = process.stdout, errorStream = process.stderr } = {}) {
  const color = !json && useColor(stream);
  const paint = (code) => (text) => (color ? `\u001B[${code}m${text}\u001B[0m` : String(text));
  const dim = paint('2');
  const bold = paint('1');
  const green = paint('32');
  const red = paint('31');
  const yellow = paint('33');

  const io = {
    json,
    color,
    dim, bold, green, red, yellow,
    /** Human line. Suppressed in json mode: stdout is JSON only. */
    line(text = '') {
      if (!json) stream.write(`${text}\n`);
    },
    /** Machine payload: the only thing written to stdout in json mode. */
    payload(value) {
      stream.write(`${JSON.stringify(value, null, 2)}\n`);
    },
    ok(text) { io.line(`${green('✓')} ${text}`); },
    fail(text) { io.line(`${red('✗')} ${text}`); },
    warn(text) { io.line(`${yellow('!')} ${text}`); },
    note(text) { io.line(dim(`  ${text}`)); },
    /** Diagnostics always go to stderr so they can never corrupt --json. */
    err(text = '') { errorStream.write(`${text}\n`); },
  };
  return io;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/* ------------------------------------------------------------------ *
 * Help text
 * ------------------------------------------------------------------ */

export function helpText() {
  return `dshshare ${VERSION} — DeepSeek Harness plugin sync
  Open Plugins → dshshare in DSH to sync through Tailscale.
  dshshare list                            list installed plugins
  dshshare status                          show the last sync and conflicts
  dshshare doctor                          check Node, profile, pnpm and Tailscale
  dshshare export (<names...> | --all) --out <file>
  dshshare import [names...] --from <file> [--yes]
  Options: --profile <name>, --json, --dry-run (export/import), --version`;
}

/* ------------------------------------------------------------------ *
 * Lazy core import
 * ------------------------------------------------------------------ */

let corePromise = null;

/** Load lib/bundle.mjs on demand, so --help and doctor keep working if it breaks. */
function core() {
  if (!corePromise) {
    const url = new URL('../lib/bundle.mjs', import.meta.url).href;
    corePromise = import(url).catch((error) => {
      throw new EnvError(`cannot load lib/bundle.mjs: ${error.message}`);
    });
  }
  return corePromise;
}

/**
 * Version of an installed plugin, as reported by lib/bundle.mjs.
 *
 * `listPlugins` resolves this itself (including the `link:` case, where there
 * is no node_modules copy to read). Do not re-derive it here: two sources of
 * truth would eventually disagree.
 */
function pluginVersion(plugin) {
  return plugin?.version ?? null;
}

async function resolveProfile(flags) {
  const { resolveProfileDir } = await core();
  try {
    return resolveProfileDir({ profile: flags.profile ?? undefined });
  } catch (error) {
    throw new UserError(error.message);
  }
}

function describeProfile(io, profile) {
  const inferred = profile.inferred ? ` ${io.dim('(inferred)')}` : '';
  io.note(`profile ${io.bold(profile.name)}${inferred} — ${profile.dir}`);
}

function printWarnings(io, warnings) {
  for (const warning of warnings ?? []) io.warn(warning);
}

/**
 * Point at the pre-write snapshot so the user can undo by hand. applyBundle
 * copies package.json and cordis.patch.yml here before it touches anything.
 */
function printBackup(io, result) {
  if (result?.backupDir) {
    io.note(`backup of package.json + cordis.patch.yml: ${result.backupDir}`);
  }
}

function printPlan(io, plan) {
  if (!plan) return;
  if (plan.changes.length === 0) {
    io.ok('nothing to do — the profile already matches the bundle');
    return;
  }
  io.line(io.bold('Plan:'));
  for (const change of plan.changes) io.line(`  • ${change}`);
  if (plan.alreadyPresent.length > 0) io.note(`already installed: ${plan.alreadyPresent.join(', ')}`);
}

/** Ask y/N on stderr; stdout stays clean. False on EOF or anything not yes. */
async function confirm(question) {
  if (!process.stdin.isTTY) {
    // A piped stdin that is not ours to read: refuse rather than hang.
    process.stderr.write(`${question}\n(no TTY on stdin — rerun with --yes to confirm)\n`);
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

/* ------------------------------------------------------------------ *
 * doctor helpers
 * ------------------------------------------------------------------ */

/** Locate pnpm the way lib/pack.mjs resolves it, without running anything. */
export function findPnpm({ dshHome = null } = {}) {
  if (dshHome) {
    try {
      for (const entry of readdirSync(join(dshHome, 'dsh-runtimes'), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = join(dshHome, 'dsh-runtimes', entry.name, 'dependencies', 'pnpm', 'bin', 'pnpm.cjs');
        if (existsSync(candidate)) return { path: candidate, kind: 'bundled DSH runtime' };
      }
    } catch { /* no runtimes dir: fall through to PATH */ }
  }

  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `pnpm${ext}`);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return { path: candidate, kind: 'PATH' };
      } catch { /* keep scanning */ }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Commands
 * ------------------------------------------------------------------ */

async function cmdList(io, flags) {
  const { listPlugins } = await core();
  const profile = await resolveProfile(flags);
  const plugins = listPlugins(profile.dir);

  if (io.json) {
    io.payload({
      ok: true,
      command: 'list',
      profile: { name: profile.name, dir: profile.dir, inferred: profile.inferred },
      plugins,
    });
    return 0;
  }

  io.line(io.bold(`Plugins in ${profile.name}`) + io.dim(` — ${profile.dir}`));
  if (plugins.length === 0) {
    io.line(io.dim('  (none installed)'));
    return 0;
  }
  for (const plugin of plugins) {
    const marks = [plugin.kind];
    if (plugin.bundle) marks.push('enabled');
    if (!plugin.portable) marks.push('not portable');
    const mark = plugin.portable ? io.green('✓') : io.yellow('!');
    io.line(`${mark} ${plugin.name} ${io.dim(pluginVersion(plugin) ?? '?')} ${io.dim(`[${marks.join(', ')}]`)}`);
  }
  io.line(io.dim(`  ${plugins.length} plugin${plugins.length === 1 ? '' : 's'}`));
  return 0;
}

async function cmdStatus(io, flags) {
  const { readState } = await import('../lib/sync.mjs');
  const profile = await resolveProfile(flags);
  const { lastSync, rows, errors } = readState(profile.dir);
  if (io.json) io.payload({ ok: true, command: 'status', profile: profile.name, lastSync, rows, errors });
  else {
    describeProfile(io, profile);
    io.line(lastSync ? 'Last sync ' + lastSync : 'No sync recorded. Open Plugins → dshshare in DSH.');
    for (const row of rows) io.line([row.name, row.version, row.status, row.machine].filter(Boolean).join('  '));
    printWarnings(io, errors);
  }
  return 0;
}

async function cmdExport(io, flags, pluginNames) {
  const { buildBundle, serializeBundle } = await core();
  const profile = await resolveProfile(flags);

  if (!flags.out) throw new UserError('export needs --out <file>');

  let bundle;
  let warnings;
  try {
    ({ bundle, warnings } = buildBundle({
      profileDir: profile.dir,
      profileName: profile.name,
      pluginNames,
      all: flags.all,
    }));
  } catch (error) {
    throw new UserError(error.message);
  }

  const text = `${serializeBundle(bundle)}\n`;
  const bytes = Buffer.byteLength(text, 'utf8');
  const file = resolve(flags.out);
  const plugins = bundle.plugins.map((p) => ({ name: p.name, version: p.version, kind: p.source.kind }));

  if (!flags.dryRun) writeFileSync(file, text, { mode: 0o600 });

  if (io.json) {
    io.payload({ ok: true, command: 'export', dryRun: flags.dryRun, file, bytes, plugins, warnings });
    return 0;
  }

  if (flags.dryRun) {
    io.line(io.bold('Would export') + ` ${plugins.length} plugin${plugins.length === 1 ? '' : 's'} to ${file}`);
    io.note(formatBytes(bytes));
  } else {
    io.ok(`exported ${plugins.length} plugin${plugins.length === 1 ? '' : 's'} to ${file} ${io.dim(`(${formatBytes(bytes)})`)}`);
  }
  printWarnings(io, warnings);
  return 0;
}

async function cmdImport(io, flags, pluginNames) {
  const { applyBundle, validateBundle } = await core();
  const profile = await resolveProfile(flags);

  if (!flags.from) throw new UserError('import needs --from <file>');
  const file = resolve(flags.from);
  if (!existsSync(file)) throw new UserError(`no such file: ${file}`);

  let bundle;
  try {
    bundle = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UserError(`${file} is not valid JSON: ${error.message}`);
  }
  try {
    validateBundle(bundle);
  } catch (error) {
    throw new UserError(`${file}: ${error.message}`);
  }

  // `import --from f` means "everything in this bundle"; naming plugins narrows it.
  const selectAll = flags.all || !pluginNames.length;

  const planned = await applyBundle({
    profileDir: profile.dir,
    bundle,
    pluginNames,
    all: selectAll,
    dryRun: true,
  }).catch((error) => { throw new UserError(error.message); });

  io.line(io.bold(`Bundle ${file}`));
  describeProfile(io, profile);
  io.line('');
  printPlan(io, planned.plan);
  printWarnings(io, planned.warnings);

  if (flags.dryRun) {
    if (io.json) {
      io.payload({
        ok: true, command: 'import', dryRun: true,
        profile: { name: profile.name, dir: profile.dir },
        file, plan: planned.plan, applied: [], warnings: planned.warnings,
      });
      return 0;
    }
    io.note('dry run: nothing written');
    return 0;
  }

  if (!flags.yes && !io.json && planned.plan.changes.length > 0) {
    if (!await confirm(`Apply this plan to ${profile.name}? [y/N] `)) {
      io.fail('aborted — nothing was written');
      return 1;
    }
  }

  const result = await applyBundle({
    profileDir: profile.dir,
    bundle,
    pluginNames,
    all: selectAll,
    dryRun: false,
  }).catch((error) => { throw new UserError(error.message); });

  if (io.json) {
    io.payload({
      ok: true, command: 'import',
      profile: { name: profile.name, dir: profile.dir },
      file, plan: result.plan, applied: result.applied, warnings: result.warnings,
      backupDir: result.backupDir ?? null,
    });
    return 0;
  }

  io.line('');
  if (result.applied.length > 0) io.ok(`installed ${result.applied.join(', ')}`);
  else io.ok('profile already up to date');
  printBackup(io, result);
  printWarnings(io, result.warnings);
  return 0;
}

async function cmdDoctor(io, flags) {
  const coreMod = await core();
  const checks = [];
  const record = (name, ok, detail, fatal = false) => {
    checks.push({ name, ok, detail, fatal });
    return ok;
  };

  // node
  const major = Number(process.versions.node.split('.')[0]);
  record('node', major >= 18, `v${process.versions.node}`, major < 18);

  // DSH home + profiles
  const dshHome = coreMod.resolveDshHome();
  const profilesRoot = join(dshHome, 'profiles');
  let profiles = [];
  let profilesError = null;
  try {
    profiles = readdirSync(profilesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(profilesRoot, e.name, 'package.json')))
      .map((e) => e.name)
      .sort();
  } catch (error) {
    profilesError = error.message;
  }
  record('dsh-home', true, dshHome);
  if (profilesError) {
    record('profiles', false, `cannot read ${profilesRoot}`, true);
  } else {
    record('profiles', profiles.length > 0,
      profiles.length > 0 ? profiles.join(', ') : `none under ${profilesRoot}`,
      profiles.length === 0);
  }

  // active profile
  let profile = null;
  try {
    profile = coreMod.resolveProfileDir({ profile: flags.profile ?? undefined });
    record('profile', true, `${profile.name}${profile.inferred ? ' (inferred)' : ''} — ${profile.dir}`);
  } catch (error) {
    record('profile', false, error.message, true);
  }

  // pnpm
  const pnpm = findPnpm({ dshHome });
  record('pnpm', Boolean(pnpm),
    pnpm ? `${pnpm.kind}: ${pnpm.path}` : 'not found — install pnpm or launch DSH once to fetch its runtime',
    !pnpm);

  try {
    const { tailnet } = await import('../lib/peer.mjs');
    const net = await tailnet();
    record('tailscale', true, net.self.machine);
  } catch (error) {
    record('tailscale', false, error.message, true);
  }

  const blocking = checks.filter((c) => !c.ok && c.fatal);
  const soft = checks.filter((c) => !c.ok && !c.fatal);
  const exitCode = blocking.length > 0 ? 2 : 0;

  if (io.json) {
    io.payload({
      ok: exitCode === 0,
      command: 'doctor',
      node: process.versions.node,
      dshHome,
      profiles,
      profile: profile ? { name: profile.name, dir: profile.dir } : null,
      pnpm: pnpm ? { path: pnpm.path, kind: pnpm.kind } : null,
      checks,
      exitCode,
    });
    return exitCode;
  }

  io.line(io.bold(`dshshare ${VERSION}`));
  for (const check of checks) {
    const mark = check.ok ? io.green('✓') : (check.fatal ? io.red('✗') : io.yellow('!'));
    io.line(`${mark} ${check.name.padEnd(10)} ${check.detail}`);
  }
  io.line('');
  if (blocking.length > 0) {
    io.fail(`${blocking.length} blocking problem${blocking.length === 1 ? '' : 's'} — fix ${blocking.length === 1 ? 'it' : 'them'} and rerun doctor`);
  } else if (soft.length > 0) {
    io.warn('usable, with warnings above');
  } else {
    io.ok('ready to sync in DSH');
  }
  return exitCode;
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

async function run(argv, io) {
  const parsed = parseArgs(argv);

  if (parsed.errors.length > 0) {
    throw new UserError(`${parsed.errors.join('\n')}\n\nRun \`dshshare --help\` for usage.`);
  }
  if (parsed.flags.version) {
    io.line(VERSION);
    return 0;
  }
  if (parsed.help) {
    io.line(helpText());
    return 0;
  }
  if (!parsed.command) {
    throw new UserError('no command given\n\nRun `dshshare --help` for usage.');
  }

  const { flags } = parsed;
  switch (parsed.command) {
    case 'list': return cmdList(io, flags);
    case 'status': return cmdStatus(io, flags);
    case 'export': return cmdExport(io, flags, parsed.plugins);
    case 'import': return cmdImport(io, flags, parsed.plugins);
    case 'doctor': return cmdDoctor(io, flags);
    default: throw new UserError(`unknown command: ${parsed.command}`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const wantsJson = argv.includes('--json');
  const io = createIO({ json: wantsJson });

  try {
    return await run(argv, io);
  } catch (error) {
    const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
    const message = typeof error?.message === 'string' && error.message !== '' ? error.message : String(error);

    if (wantsJson) {
      io.payload({ ok: false, error: { kind: error?.kind ?? 'error', message, exitCode } });
    } else {
      io.fail(message.split('\n').join('\n  '));
    }
    if (process.env.DSH_SHARE_DEBUG === '1' && error?.stack) io.err(error.stack);
    return exitCode;
  }
}

/**
 * Was this file run as the entry point, or imported (e.g. by the test suite)?
 *
 * Both sides are realpath'd: `node_modules/.bin/dshshare` is a symlink to this
 * file, and on macOS `/tmp` is a symlink to `/private/tmp`. A plain string
 * comparison of argv[1] against import.meta.url silently answers "imported" in
 * those cases, and the CLI would exit 0 having done nothing at all.
 */
function isDirectInvocation() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    if (realpathSync(entry) === realpathSync(self)) return true;
  } catch { /* argv[1] need not exist (e.g. `node -e`) — fall through */ }
  return resolve(entry) === resolve(self);
}

if (isDirectInvocation()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
