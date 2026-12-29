/**
 * Tests for the profile-facing core. No framework, no network:
 *   node test/bundle.test.mjs
 *
 * Every fixture is a throwaway profile in os.tmpdir(); nothing here reads or
 * writes a real DSH install.
 */
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'lib', 'bundle.mjs');
const M = await import(lib);

let passed = 0;
const failures = [];
const pending = [];

/** Register a case. Sync cases run immediately; async ones are collected so the
 *  runner can await them in order and still report failures per case. */
function test(name, fn) {
  if (fn.constructor.name === 'AsyncFunction') {
    pending.push((async () => {
      try {
        await fn();
        passed += 1;
        console.log(`  ✓ ${name}`);
      } catch (error) {
        failures.push({ name, error });
        console.log(`  ✗ ${name}\n      ${error.message.split('\n').join('\n      ')}`);
      }
    })());
    return;
  }
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}\n      ${error.message.split('\n').join('\n      ')}`);
  }
}

const roots = [];
function makeProfile({ patch, dependencies, bundles }) {
  const dir = mkdtempSync(join(tmpdir(), 'dshshare-profile-'));
  roots.push(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dependencies: dependencies ?? {},
    dsh: { profile: { bundles: bundles ?? [] } },
  }, null, 2));
  writeFileSync(join(dir, 'cordis.patch.yml'), patch ?? '[]\n');
  return dir;
}

/** A local plugin package laid out well enough for packing. */
function makePluginPackage(dir, { name, version = '1.0.0', body = 'export default 1;\n' }) {
  mkdirSync(join(dir, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name, version, type: 'module', main: './lib/index.js',
  }, null, 2));
  writeFileSync(join(dir, 'lib', 'index.js'), body);
  return dir;
}

const REAL_PATCH = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
- id: ui-chat
  name: '@deepseek-ai/dsh-client-ui-chat'
  config:
    transcriptView: detailed
- id: ui-skin-claude-style
  name: dsh-claude-style
  config:
    brand: claude
- id: ui-skin-claude-style
  disabled: true
- insert:
    - id: voice-gemini
      name: dsh-voice-gemini-plugin
      config:
        keyFile: /Users/someone/Code/.env
    - id: other-thing
      name: some-other-plugin
- id: image-gen
  name: dsh-image-gen
  config:
    provider: chatgpt-sub
- id: composer-predictions
  name: dsh-composer-predictions
  config:
    enabled: true
    maxTokens: 64
`;

console.log('\npatch layer');

test('split/join round-trips a real patch file byte-for-byte', () => {
  const split = M.splitPatch(REAL_PATCH);
  assert.equal(M.joinPatch(split), REAL_PATCH);
});

test('split/join round-trips an empty patch document', () => {
  for (const text of ['[]\n', '[]', '# only a comment\n[]\n', '']) {
    assert.equal(M.joinPatch(M.splitPatch(text)), text, `failed for ${JSON.stringify(text)}`);
  }
});

test('extract takes a plugin config row', () => {
  const r = M.extractPatchRows(REAL_PATCH, ['dsh-image-gen']);
  assert.equal(r.topRows.length, 1);
  assert.match(r.topRows[0], /image-gen/);
  assert.ok(!M.joinPatch({ preamble: r.preamble, rows: r.keptRows }).includes('image-gen'));
});

test('extract takes the disabled sibling row with its config row', () => {
  const r = M.extractPatchRows(REAL_PATCH, ['dsh-claude-style']);
  assert.equal(r.topRows.length, 2, 'config row and its `disabled: true` sibling must both travel');
  const joined = r.topRows.join('\n');
  assert.match(joined, /brand: claude/);
  assert.match(joined, /disabled: true/);
});

test('extract leaves unrelated plugins untouched', () => {
  const r = M.extractPatchRows(REAL_PATCH, ['dsh-image-gen']);
  const kept = M.joinPatch({ preamble: r.preamble, rows: r.keptRows });
  assert.match(kept, /ui-chat/);
  assert.match(kept, /composer-predictions/);
  assert.match(kept, /dsh-claude-style/);
  assert.ok(!kept.includes('chatgpt-sub'));
});

test('extract pulls an insert child and keeps its sibling', () => {
  const r = M.extractPatchRows(REAL_PATCH, ['dsh-voice-gemini-plugin']);
  assert.equal(r.insertChildren.length, 1);
  assert.match(r.insertChildren[0], /voice-gemini/);
  const kept = M.joinPatch({ preamble: r.preamble, rows: r.keptRows });
  assert.match(kept, /some-other-plugin/, 'the other insert child must survive');
  assert.ok(!kept.includes('voice-gemini'), 'the taken child must be gone');
});

test('extract of the only insert child drops the empty carrier', () => {
  const patch = '- insert:\n    - id: only\n      name: only-plugin\n- id: keep\n  name: keep-me\n';
  const r = M.extractPatchRows(patch, ['only-plugin']);
  const kept = M.joinPatch({ preamble: r.preamble, rows: r.keptRows });
  assert.ok(!kept.includes('insert:'), `empty carrier should be dropped, got:\n${kept}`);
  assert.match(kept, /keep-me/);
});

test('extract is a no-op for unknown names', () => {
  const r = M.extractPatchRows(REAL_PATCH, ['nothing-here']);
  assert.equal(r.topRows.length, 0);
  assert.equal(M.joinPatch({ preamble: r.preamble, rows: r.keptRows }), REAL_PATCH);
});

console.log('\nabsolute paths in config');

test('flags a POSIX path in a config value', () => {
  const found = M.findAbsolutePaths('  keyFile: /Users/someone/Code/.env');
  assert.deepEqual(found, ['/Users/someone/Code/.env']);
});

test('flags a Windows path in a config value', () => {
  const found = M.findAbsolutePaths('  keyFile: C:\\\\Users\\\\someone\\\\Code\\\\.env');
  assert.deepEqual(found, ['C:\\\\Users\\\\someone\\\\Code\\\\.env']);
});

test('does not flag a URL', () => {
  assert.deepEqual(M.findAbsolutePaths('  baseURL: https://amr-link.example.com/v1'), []);
});

test('does not flag a quoted relative path', () => {
  assert.deepEqual(M.findAbsolutePaths('  sourceDir: ./relative/dir'), []);
});

console.log('\nplugin classification');

test('classifies registry, local and git specifiers', () => {
  const dir = makeProfile({});
  assert.equal(M.classifySpecifier(dir, '0.9.1').kind, 'registry');
  assert.equal(M.classifySpecifier(dir, '^1.2.3').kind, 'registry');
  assert.equal(M.classifySpecifier(dir, 'link:/Users/x/plugin').kind, 'local');
  assert.equal(M.classifySpecifier(dir, 'file:../local-plugin').kind, 'local');
  assert.equal(M.classifySpecifier(dir, 'github:owner/repo').kind, 'git');
  assert.equal(M.classifySpecifier(dir, 'https://github.com/o/r.git').kind, 'git');
});

test('classify does not mistake the link: prefix for a registry version', () => {
  const dir = makeProfile({});
  const info = M.classifySpecifier(dir, 'link:/Users/x/plugin');
  assert.equal(info.kind, 'local', 'link: is not a semver range');
  assert.ok(info.path.endsWith('/Users/x/plugin') || info.path.includes('Users'));
});

console.log('\nbuildBundle');

test('rejects a plugin that is not installed, listing what is', () => {
  const dir = makeProfile({ dependencies: { 'dsh-image-gen': '0.9.1' } });
  const error = (() => { try { M.buildBundle({ profileDir: dir, pluginNames: ['nope'] }); } catch (e) { return e; } })();
  assert.ok(error, 'expected a throw');
  assert.match(error.message, /dsh-image-gen/, 'the error must list what is installed');
});

test('rejects an empty selection instead of silently taking everything', () => {
  const dir = makeProfile({ dependencies: { 'dsh-image-gen': '0.9.1' } });
  const error = (() => { try { M.buildBundle({ profileDir: dir, pluginNames: [] }); } catch (e) { return e; } })();
  assert.ok(error);
  assert.match(error.message, /--all/);
});

test('a registry plugin carries version and config but no tarball', () => {
  const dir = makeProfile({
    dependencies: { 'dsh-image-gen': '0.9.1' },
    bundles: ['dsh-image-gen'],
    patch: REAL_PATCH,
  });
  const { bundle } = M.buildBundle({ profileDir: dir, pluginNames: ['dsh-image-gen'] });
  const p = bundle.plugins[0];
  assert.equal(p.name, 'dsh-image-gen');
  assert.equal(p.source.kind, 'registry');
  assert.equal(p.source.specifier, '0.9.1');
  assert.equal(p.bundle, true);
  assert.equal(p.tarball, undefined, 'a registry plugin must not be repackaged');
  assert.equal(p.patch.rows.length, 1);
  assert.match(p.patch.rows[0], /chatgpt-sub/);
});

test('a local plugin is packed into a verified tarball', () => {
  const pkgDir = makePluginPackage(mkdtempSync(join(tmpdir(), 'dshshare-plugin-')), { name: 'dsh-local-thing' });
  roots.push(pkgDir);
  const dir = makeProfile({
    dependencies: { 'dsh-local-thing': `link:${pkgDir}` },
    patch: '- id: local-thing\n  name: dsh-local-thing\n',
  });
  const { bundle } = M.buildBundle({ profileDir: dir, pluginNames: ['dsh-local-thing'] });
  const p = bundle.plugins[0];
  assert.equal(p.source.kind, 'local');
  assert.ok(p.tarball, 'local plugin needs a tarball');
  assert.ok(p.tarball.base64.length > 0);
  assert.match(p.tarball.sha256, /^[0-9a-f]{64}$/);
  assert.equal(p.tarball.file, 'dsh-local-thing-1.0.0.tgz');
});

test('warns when config holds a path that cannot exist elsewhere', () => {
  const dir = makeProfile({
    dependencies: { 'dsh-voice-gemini-plugin': '1.0.0' },
    patch: '- insert:\n    - id: v\n      name: dsh-voice-gemini-plugin\n      config:\n        keyFile: /Users/someone/.env\n',
  });
  const { warnings } = M.buildBundle({ profileDir: dir, pluginNames: ['dsh-voice-gemini-plugin'] });
  assert.ok(warnings.some((w) => w.includes('/Users/someone/.env')), `expected a path warning, got ${JSON.stringify(warnings)}`);
});

test('a plugin with no patch row gets a warning, not an error', () => {
  const dir = makeProfile({ dependencies: { 'dsh-image-gen': '0.9.1' }, patch: '[]\n' });
  const { bundle, warnings } = M.buildBundle({ profileDir: dir, pluginNames: ['dsh-image-gen'] });
  assert.equal(bundle.plugins.length, 1);
  assert.ok(warnings.some((w) => /no cordis\.patch\.yml row/.test(w)));
});

test('bundle declares its format and version', () => {
  const dir = makeProfile({ dependencies: { 'dsh-image-gen': '0.9.1' } });
  const { bundle } = M.buildBundle({ profileDir: dir, pluginNames: ['dsh-image-gen'] });
  assert.equal(bundle.format, 'dshshare.bundle');
  assert.equal(bundle.version, 1);
  assert.ok(bundle.createdAt);
  assert.ok(bundle.source.platform);
});

console.log('\nvalidateBundle');

test('rejects a foreign JSON document', () => {
  assert.throws(() => M.validateBundle({ hello: 1 }), /format/);
  assert.throws(() => M.validateBundle(null), /not a JSON object/);
});

test('rejects a local plugin with no code', () => {
  assert.throws(() => M.validateBundle({
    format: 'dshshare.bundle', version: 1,
    plugins: [{ name: 'x', source: { kind: 'local' } }],
  }), /missing its code/);
});

test('accepts a well-formed bundle', () => {
  const bundle = {
    format: 'dshshare.bundle', version: 1,
    plugins: [{ name: 'x', version: '1.0.0', source: { kind: 'registry', specifier: '1.0.0' }, patch: { rows: [] } }],
  };
  assert.equal(M.validateBundle(bundle), bundle);
});

console.log('\nlistPlugins');

test('lists community plugins and hides in-box bundles', () => {
  const dir = makeProfile({
    dependencies: {
      'dsh-image-gen': '0.9.1',
      '@deepseek-ai/dsh-base': '0.2.1-rc.2',
    },
    bundles: ['dsh-image-gen'],
  });
  const list = M.listPlugins(dir);
  assert.deepEqual(list.map((p) => p.name), ['dsh-image-gen']);
  assert.equal(list[0].bundle, true);
});

console.log('\napplyBundle (dry run)');

function makeBundleFor(name, { kind = 'registry', specifier = '1.0.0', rows = [] } = {}) {
  return {
    format: 'dshshare.bundle', version: 1, createdAt: new Date().toISOString(),
    source: { platform: 'darwin', hostname: 'test' },
    plugins: [{
      name, version: '1.0.0', bundle: true,
      source: { kind, specifier },
      patch: { rows, insertChildren: [] },
    }],
  };
}

test('dry run reports the plan and writes nothing', async () => {
  const dir = makeProfile({ dependencies: {}, bundle: [], patch: '[]\n' });
  const before = readFileSync(join(dir, 'package.json'), 'utf8');
  const result = await M.applyBundle({
    profileDir: dir,
    bundle: makeBundleFor('dsh-image-gen', { rows: ['- id: image-gen\n  name: dsh-image-gen\n'] }),
    pluginNames: ['dsh-image-gen'],
    dryRun: true,
  });
  assert.equal(result.dryRun, true);
  assert.ok(result.plan.changes.length > 0);
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), before, 'dry run must not write');
});

test('dry run names the dependency and the patch row it would add', async () => {
  const dir = makeProfile({ dependencies: {}, patch: '[]\n' });
  const result = await M.applyBundle({
    profileDir: dir,
    bundle: makeBundleFor('dsh-image-gen', { rows: ['- id: image-gen\n  name: dsh-image-gen\n'] }),
    pluginNames: ['dsh-image-gen'],
    dryRun: true,
  });
  const changes = result.plan.changes.join('\n');
  assert.match(changes, /add dependency dsh-image-gen/);
  assert.match(changes, /add patch row/);
  assert.match(changes, /bundles/);
});

test('apply refuses a plugin that is not in the bundle', async () => {
  const dir = makeProfile({ dependencies: {} });
  await assert.rejects(
    () => M.applyBundle({ profileDir: dir, bundle: makeBundleFor('a'), pluginNames: ['b'], dryRun: true }),
    /not in this bundle/,
  );
});

test('apply of an already-present plugin is a no-op', async () => {
  const spec = 'file:./.dshshare/vendor/x-1.0.0.tgz';
  const dir = makeProfile({ dependencies: { x: spec }, bundles: ['x'] });
  const bundle = {
    format: 'dshshare.bundle', version: 1,
    plugins: [{
      name: 'x', version: '1.0.0', bundle: true,
      source: { kind: 'local' }, tarball: { base64: Buffer.from('nope').toString('base64') },
      patch: { rows: [] },
    }],
  };
  const result = await M.applyBundle({ profileDir: dir, bundle, pluginNames: ['x'], dryRun: true });
  assert.deepEqual(result.plan.changes, []);
});

console.log('\napplyBundle (disable toggle)');

test('a disabled sibling row travels alongside the named config row', async () => {
  const dir = makeProfile({ patch: '[]\n' });
  const name = 'dsh-toggle-me';
  const bundle = makeBundleFor(name, {
    kind: 'registry',
    specifier: '1.0.0',
    rows: [
      `- id: toggle-me\n  name: ${name}\n  config:\n    brand: claude\n`,
      // The toggle lives in its OWN row: same id, no name. Losing it silently
      // re-enables a plugin the user deliberately turned off.
      '- id: toggle-me\n  disabled: true\n',
    ],
  });

  // Planned the same way a real apply would plan it, but without running pnpm.
  const result = await M.applyBundle({
    profileDir: dir, bundle, pluginNames: [name], dryRun: true,
  });

  const toggleRows = result.plan.patchRowsAdded.filter((r) => r.id === 'toggle-me');
  assert.equal(toggleRows.length, 2,
    'both rows must be planned: the named config row AND the nameless disabled toggle');
  assert.ok(
    result.plan.patchRowsAdded.some((r) => r.id === 'toggle-me' && !r.name),
    'the disabled toggle must not be deduped away by the named row sharing its id',
  );
});

console.log('\napplyBundle (rollback)');

test('a failed install restores both files byte-for-byte', async () => {
  const dir = makeProfile({ dependencies: {}, patch: '# a comment worth keeping\n- id: keep\n  name: keep-me\n' });
  const beforeManifest = readFileSync(join(dir, 'package.json'), 'utf8');
  const beforePatch = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8');

  // A registry specifier that cannot resolve makes pnpm fail *after* the two
  // files have already been written, which is the path that must roll back.
  const bundle = makeBundleFor('dsh-definitely-not-a-real-package-xyz', {
    kind: 'registry',
    specifier: '99.99.99',
    rows: ['- id: nonexistent\n  name: dsh-definitely-not-a-real-package-xyz\n'],
  });
  bundle.plugins[0].name = 'dsh-definitely-not-a-real-package-xyz';

  await assert.rejects(
    () => M.applyBundle({ profileDir: dir, bundle, pluginNames: ['dsh-definitely-not-a-real-package-xyz'] }),
  );

  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), beforeManifest,
    'rollback must restore the exact bytes, not a re-serialisation');
  assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), beforePatch,
    'rollback must restore the patch file exactly');
});

await Promise.all(pending);

for (const root of roots) { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } }

console.log(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length > 0) {
  for (const f of failures) console.error(`FAILED: ${f.name}\n${f.error.stack}\n`);
  process.exit(1);
}
