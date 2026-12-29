#!/usr/bin/env node
/**
 * dshshare — test/pack.test.mjs
 *
 * Plain `node test/pack.test.mjs`. No framework, no dependencies, no install.
 * Exercises lib/pack.mjs against the real `tar` binary when it is available.
 *
 * The tar-parsing helpers below are an INDEPENDENT implementation on purpose:
 * they must not share code with lib/pack.mjs, or the tests would only be
 * proving that the module agrees with itself.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  packDirectory,
  runPnpmInstall,
  sha256hex,
  tarballFileName,
  unpackTarball,
} from '../lib/pack.mjs';

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------

const results = [];
let currentGroup = '';

function group(name) {
  currentGroup = name;
  process.stdout.write(`\n== ${name} ==\n`);
}

async function check(name, fn) {
  try {
    await fn();
    results.push({ ok: true, group: currentGroup, name });
    process.stdout.write(`  PASS  ${name}\n`);
  } catch (err) {
    results.push({ ok: false, group: currentGroup, name, err });
    process.stdout.write(`  FAIL  ${name}\n        ${String(err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n        ') : err)}\n`);
  }
}

function eq(actual, expected, label = '') {
  if (actual !== expected) {
    throw new Error(`${label ? label + ': ' : ''}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function ok(value, label = '') {
  if (!value) throw new Error(`${label || 'assertion'} failed (got ${JSON.stringify(value)})`);
}

function sameBytes(a, b, label = '') {
  if (!a.equals(b)) {
    throw new Error(
      `${label || 'bytes'} differ: expected ${a.length} bytes (sha256 ${sha256(a)}), got ${b.length} bytes (sha256 ${sha256(b)})`
    );
  }
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function read(file) {
  return fs.readFileSync(file);
}

function exists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

const tmpRoots = [];

function makeTmpRoot(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dshshare-pack-${label}-`));
  tmpRoots.push(dir);
  return dir;
}

function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeFile(file, content) {
  mkdirp(path.dirname(file));
  fs.writeFileSync(file, content);
}

// ---------------------------------------------------------------------------
// Independent ustar reader (for structural assertions)
// ---------------------------------------------------------------------------

function readString(block, offset, size) {
  const slice = block.subarray(offset, offset + size);
  const nul = slice.indexOf(0);
  return slice.toString('utf8', 0, nul === -1 ? slice.length : nul);
}

function readOctal(block, offset, size) {
  const text = readString(block, offset, size).trim();
  return text === '' ? 0 : parseInt(text, 8);
}

function isZero(block) {
  return block.every((b) => b === 0);
}

/** Parse a raw (already gunzipped) tar buffer into header records. */
function parseHeaders(raw) {
  const headers = [];
  let offset = 0;
  let zeroRun = 0;
  while (offset + 512 <= raw.length) {
    const block = raw.subarray(offset, offset + 512);
    if (isZero(block)) {
      zeroRun++;
      offset += 512;
      if (zeroRun >= 2) break;
      continue;
    }
    zeroRun = 0;

    const stored = block.subarray(148, 156);
    const storedChecksum = readString(block, 148, 8).trim();
    // Recompute with the checksum field replaced by spaces.
    const copy = Buffer.from(block);
    copy.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of copy) sum += byte;

    const size = readOctal(block, 124, 12);
    headers.push({
      name: readString(block, 0, 100),
      prefix: readString(block, 345, 155),
      mode: readOctal(block, 100, 8),
      uid: readOctal(block, 108, 8),
      gid: readOctal(block, 116, 8),
      size,
      mtime: readOctal(block, 136, 12),
      typeflag: String.fromCharCode(block[156]),
      magic: block.toString('latin1', 257, 263),
      version: block.toString('latin1', 263, 265),
      uname: readString(block, 265, 32),
      gname: readString(block, 297, 32),
      checksumStored: storedChecksum,
      checksumComputed: sum.toString(8),
      checksumOk: parseInt(storedChecksum, 8) === sum,
      hasStoredChecksumSpaces: stored.toString('latin1') === stored.toString('latin1'),
    });
    offset += 512 + size + ((512 - (size % 512)) % 512);
  }
  return headers;
}

/** Full archive path of a header (prefix + name). */
function headerPath(header) {
  return header.prefix ? `${header.prefix}/${header.name}` : header.name;
}

function listRaw(raw) {
  return parseHeaders(raw).map(headerPath);
}

// npm/pnpm strip the first path segment on install, so npm-compatible tarballs
// carry a mandatory wrapper directory. `packDirectory` defaults to this.
const PREFIX = 'package';

/** Archive members of `packDirectory` output, with the npm-style wrapper intact. */
function membersWithPrefix(raw, prefix = PREFIX) {
  return listRaw(raw).filter((p) => p !== prefix + '/');
}

/** Archive members relative to the wrapper directory (the plugin's own tree). */
function membersRelative(raw, prefix = PREFIX) {
  return membersWithPrefix(raw, prefix).map((p) => p.slice(prefix.length + 1));
}

/** Map of plugin-relative path -> payload bytes. */
function payloads(raw, prefix = PREFIX) {
  const result = new Map();
  let offset = 0;
  while (offset + 512 <= raw.length) {
    const block = raw.subarray(offset, offset + 512);
    if (isZero(block)) {
      offset += 512;
      continue;
    }
    const size = readOctal(block, 124, 12);
    const stored = readString(block, 0, 100);
    const prefixField = readString(block, 345, 155);
    const memberPath = prefixField ? `${prefixField}/${stored}` : stored;
    const relative = memberPath.startsWith(prefix + '/') ? memberPath.slice(prefix.length + 1) : memberPath;
    result.set(relative, raw.subarray(offset + 512, offset + 512 + size));
    offset += 512 + size + ((512 - (size % 512)) % 512);
  }
  return result;
}

/** Build a hand-rolled tar archive (independent of lib/pack.mjs) for edge cases. */
function buildRawTar(members) {
  const pieces = [];
  for (const member of members) {
    const block = Buffer.alloc(512);
    const storedName = member.name || '';
    Buffer.from(storedName, 'utf8').copy(block, 0);
    const octal = (value, offset, size) => {
      const digits = size - 1;
      // Tar numeric fields are OCTAL, not decimal.
      const text = Math.trunc(value).toString(8);
      if (text.length > digits) throw new Error(`test fixture: ${value} does not fit in ${digits} octal digits`);
      block.write(text.padStart(digits, '0'), offset, digits, 'ascii');
      block[offset + digits] = 0;
    };
    octal(member.mode === undefined ? 0o644 : member.mode, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    // Derive size from the payload so fixtures are always self-consistent.
    const declaredSize = member.size === undefined ? (member.data ? member.data.length : 0) : member.size;
    octal(declaredSize, 124, 12);
    octal(0, 136, 12);
    block.fill(0x20, 148, 156);
    block.write(member.typeflag || '0', 156, 1, 'ascii');
    block.write('ustar', 257, 5, 'ascii');
    block[262] = 0;
    block.write('00', 263, 2, 'ascii');
    octal(0, 329, 8);
    octal(0, 337, 8);
    if (member.prefix) Buffer.from(member.prefix, 'utf8').copy(block, 345);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
    block[154] = 0;
    block[155] = 0x20;
    pieces.push(block);
    if (member.data && member.data.length) {
      pieces.push(member.data);
      const pad = (512 - (member.data.length % 512)) % 512;
      if (pad) pieces.push(Buffer.alloc(pad));
    }
  }
  pieces.push(Buffer.alloc(1024));
  return Buffer.concat(pieces);
}

// ---------------------------------------------------------------------------
// Real tar availability
// ---------------------------------------------------------------------------

const tarProbe = spawnSync('tar', ['--version'], { encoding: 'utf8' });
const TAR_AVAILABLE = !tarProbe.error && tarProbe.status === 0;
const TAR_LABEL = TAR_AVAILABLE ? String(tarProbe.stdout || tarProbe.stderr).split('\n')[0].trim() : 'tar not available';

// A real pnpm is required for the install-level assertion: the npm-style
// wrapper exists purely because npm/pnpm STRIP the first path segment, so only
// an actual install can prove the layout survives. Skipped gracefully when
// pnpm is not on PATH.
const pnpmProbe = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['--version'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
});
const PNPM_AVAILABLE = !pnpmProbe.error && pnpmProbe.status === 0;
const PNPM_LABEL = PNPM_AVAILABLE ? String(pnpmProbe.stdout || '').trim() : 'pnpm not available';

function tarList(tgzFile) {
  const result = spawnSync('tar', ['tzf', tgzFile], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`tar tzf failed (${result.status}): ${result.stderr}`);
  return result.stdout.split('\n').filter((line) => line !== '');
}

function tarListVerbose(tgzFile) {
  const result = spawnSync('tar', ['tvzf', tgzFile], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`tar tvzf failed (${result.status}): ${result.stderr}`);
  return result.stdout.split('\n').filter((line) => line !== '');
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BINARY = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

const FIXTURE_FILES = {
  'package.json': '{\n  "name": "dsh-composer-predictions",\n  "version": "1.1.0"\n}\n',
  'cordis.patch.yml': '- id: composer-predictions\n  config:\n    enabled: true\n',
  'index.js': 'export const hello = () => "hi";\n',
  'README.md': '# dsh-composer-predictions\n',
  'bin/run.mjs': 'console.log("run");\n',
  'nested/deep/file.txt': 'deep file\n',
  'nested/deep/exactly-512.bin': Buffer.alloc(512, 0x41),
  'nested/deep/odd-1000.bin': Buffer.alloc(1000, 0x42),
  'nested/deep/all-bytes.bin': BINARY,
  'empty-file.txt': '',
  'empty-dir/.keep': '', // plus a genuinely empty dir handled below
  'unicode/ñandú-日本語.txt': 'unicode path\n',
};

function buildFixture(root) {
  for (const [rel, content] of Object.entries(FIXTURE_FILES)) {
    writeFile(path.join(root, rel), content);
  }
  // A directory that stays empty (no .keep inside).
  mkdirp(path.join(root, 'truly-empty-dir'));
  // Things that must always be excluded.
  writeFile(path.join(root, 'node_modules/dep/index.js'), 'module.exports = 1;\n');
  writeFile(path.join(root, 'nested/node_modules/inner.js'), 'inner\n');
  writeFile(path.join(root, '.git/config'), '[core]\n');
  writeFile(path.join(root, '.DS_Store'), 'mac junk');
  writeFile(path.join(root, 'nested/leftover.log'), 'log line\n');
  writeFile(path.join(root, 'error.log'), 'log line\n');
  // Things excluded only when requested.
  writeFile(path.join(root, 'exclude-me.tmp'), 'tmp\n');
  writeFile(path.join(root, 'secrets/data.txt'), 'secret\n');
  writeFile(path.join(root, 'nested/also-excluded.tmp'), 'tmp\n');
}

const EXPECTED_PATHS = [
  'package.json',
  'cordis.patch.yml',
  'index.js',
  'README.md',
  'bin/',
  'bin/run.mjs',
  'nested/',
  'nested/deep/',
  'nested/deep/file.txt',
  'nested/deep/exactly-512.bin',
  'nested/deep/odd-1000.bin',
  'nested/deep/all-bytes.bin',
  'empty-file.txt',
  'empty-dir/',
  'empty-dir/.keep',
  'truly-empty-dir/',
  'unicode/',
  'unicode/ñandú-日本語.txt',
];

const FORBIDDEN_PATHS = [
  'node_modules/',
  'node_modules/dep/',
  'node_modules/dep/index.js',
  'nested/node_modules/',
  'nested/node_modules/inner.js',
  '.git/',
  '.git/config',
  '.DS_Store',
  'error.log',
  'nested/leftover.log',
];

function copyTreeForCompare(sourceRoot) {
  // Only the files we expect to survive packing.
  const keep = Object.keys(FIXTURE_FILES);
  return keep.map((rel) => ({ rel, from: path.join(sourceRoot, rel), bytes: read(path.join(sourceRoot, rel)) }));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function main() {
  process.stdout.write(`dshshare pack tests | node ${process.version} | ${process.platform} ${process.arch}\n`);
  process.stdout.write(`tar: ${TAR_LABEL}\n`);

  // -------------------------------------------------------------------------
  group('sha256hex');
  await check('known digests', () => {
    eq(sha256hex(Buffer.alloc(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'empty');
    eq(sha256hex(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'abc');
    eq(sha256hex(Buffer.from('abc')).length, 64, 'length');
    eq(sha256hex(Buffer.from('abc')), sha256hex(Buffer.from('abc')), 'stable');
  });
  await check('accepts Uint8Array and string', () => {
    eq(sha256hex(new Uint8Array([0x61, 0x62, 0x63])), sha256hex(Buffer.from('abc')), 'uint8array');
    eq(sha256hex('abc'), sha256hex(Buffer.from('abc')), 'string');
  });
  await check('rejects garbage input', () => {
    let threw = false;
    try {
      sha256hex(42);
    } catch {
      threw = true;
    }
    ok(threw, 'expected a TypeError');
  });

  // -------------------------------------------------------------------------
  group('tarballFileName');
  await check('contract example', () => {
    eq(tarballFileName('dsh-composer-predictions', '1.1.0'), 'dsh-composer-predictions-1.1.0.tgz');
  });
  await check('scoped names stay a single safe file name', () => {
    eq(tarballFileName('@scope/pkg', '2.0.0'), '@scope-pkg-2.0.0.tgz');
    ok(!tarballFileName('@scope/pkg', '2.0.0').includes('/'), 'no slash');
  });
  await check('missing version falls back to 0.0.0', () => {
    eq(tarballFileName('thing'), 'thing-0.0.0.tgz');
  });

  // -------------------------------------------------------------------------
  group('packDirectory — structure');
  const fixtureRoot = path.join(makeTmpRoot('fixture'), 'plugin-root');
  buildFixture(fixtureRoot);

  let packed = null;
  await check('packs a fixture tree', () => {
    packed = packDirectory(fixtureRoot);
    ok(Buffer.isBuffer(packed), 'returns a Buffer');
    ok(packed.length > 0, 'non-empty');
    eq(packed[0], 0x1f, 'gzip magic 1');
    eq(packed[1], 0x8b, 'gzip magic 2');
  });

  await check('gzip header is deterministic (mtime=0, OS=unknown)', () => {
    eq(packed.readUInt32LE(4), 0, 'gzip MTIME');
    eq(packed[9], 0xff, 'gzip OS byte');
  });

  const raw = zlib.gunzipSync(packed);

  await check('raw ustar is a whole number of 512-byte blocks', () => {
    eq(raw.length % 512, 0, 'raw length % 512');
  });

  await check('ends with two zero blocks', () => {
    ok(isZero(raw.subarray(raw.length - 1024, raw.length - 512)), 'first end block');
    ok(isZero(raw.subarray(raw.length - 512)), 'second end block');
  });

  const headers = parseHeaders(raw);

  await check('every header has a valid checksum', () => {
    for (const header of headers) {
      ok(header.checksumOk, `checksum for ${headerPath(header)} (stored ${header.checksumStored}, computed ${header.checksumComputed})`);
    }
  });

  await check('POSIX ustar magic and version', () => {
    for (const header of headers) {
      eq(header.magic, 'ustar\0', `magic for ${headerPath(header)}`);
      eq(header.version, '00', `version for ${headerPath(header)}`);
    }
  });

  await check('deterministic fields: mtime/uid/gid/uname/gname', () => {
    for (const header of headers) {
      eq(header.mtime, 0, `mtime for ${headerPath(header)}`);
      eq(header.uid, 0, `uid for ${headerPath(header)}`);
      eq(header.gid, 0, `gid for ${headerPath(header)}`);
      eq(header.uname, '', `uname for ${headerPath(header)}`);
      eq(header.gname, '', `gname for ${headerPath(header)}`);
    }
  });

  await check('modes are 0755 for dirs and 0644 for files', () => {
    for (const header of headers) {
      const expected = header.typeflag === '5' ? 0o755 : 0o644;
      eq(header.mode, expected, `mode for ${headerPath(header)} (type ${header.typeflag})`);
    }
  });

  await check('directories are recorded as name/', () => {
    const dirHeaders = headers.filter((header) => header.typeflag === '5');
    ok(dirHeaders.length >= 6, `expected several dir headers, got ${dirHeaders.length}`);
    for (const header of dirHeaders) {
      ok(headerPath(header).endsWith('/'), `directory entry ends with '/': ${headerPath(header)}`);
      eq(header.size, 0, `dir size for ${headerPath(header)}`);
    }
    for (const header of headers.filter((h) => h.typeflag === '0')) {
      ok(!headerPath(header).endsWith('/'), `file entry does not end with '/': ${headerPath(header)}`);
    }
  });

  await check('entries are sorted by archive path (byte order)', () => {
    const paths = listRaw(raw);
    const sorted = [...paths].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    eq(paths.join('\n'), sorted.join('\n'), 'archive order');
  });

  await check('the npm-style wrapper directory is present and first', () => {
    const paths = listRaw(raw);
    eq(paths[0], PREFIX + '/', 'first member is the wrapper directory');
    ok(paths.every((p) => p === PREFIX + '/' || p.startsWith(PREFIX + '/')), 'every member is under the wrapper');
  });

  await check('expected entries present, excluded entries absent', () => {
    const paths = membersRelative(raw);
    for (const expected of EXPECTED_PATHS) {
      ok(paths.includes(expected), `missing expected entry: ${expected}`);
    }
    for (const forbidden of FORBIDDEN_PATHS) {
      ok(!paths.includes(forbidden), `found forbidden entry: ${forbidden}`);
    }
    const joined = paths.join('\n');
    ok(!/node_modules/.test(joined), 'no node_modules anywhere');
    ok(!/\.git(\/|$)/.test(joined), 'no .git anywhere');
    ok(!/\.DS_Store/.test(joined), 'no .DS_Store anywhere');
    ok(!/\.log$/.test(joined), 'no *.log anywhere');
  });

  await check('file payloads are correct inside the archive', () => {
    const seen = payloads(raw);
    for (const [rel, content] of Object.entries(FIXTURE_FILES)) {
      if (!seen.has(rel)) throw new Error(`missing payload: ${rel}`);
      const expected = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      sameBytes(seen.get(rel), expected, rel);
    }
  });

  // -------------------------------------------------------------------------
  group('packDirectory — determinism');
  await check('packing the same tree twice gives identical bytes and sha256', () => {
    const a = packDirectory(fixtureRoot);
    const b = packDirectory(fixtureRoot);
    sameBytes(a, b, 'same-tree repack');
    eq(sha256hex(a), sha256hex(b), 'sha256');
  });
  await check('mtimes and permission bits do not affect the output', () => {
    const before = sha256hex(packDirectory(fixtureRoot));
    const file = path.join(fixtureRoot, 'index.js');
    const past = new Date('2001-02-03T04:05:06Z');
    fs.utimesSync(file, past, past);
    fs.chmodSync(file, 0o600);
    const after = sha256hex(packDirectory(fixtureRoot));
    eq(after, before, 'sha256 after touch/chmod');
  });
  await check('a second copy of the tree packs identically', () => {
    const copyRoot = path.join(makeTmpRoot('copy'), 'plugin-root');
    buildFixture(copyRoot);
    eq(sha256hex(packDirectory(copyRoot)), sha256hex(packDirectory(fixtureRoot)), 'sha256 across copies');
  });

  // -------------------------------------------------------------------------
  group('packDirectory — exclude option');
  const excludeOpts = { exclude: ['*.tmp', 'secrets'] };
  await check('extra excludes are honoured', () => {
    const paths = membersRelative(zlib.gunzipSync(packDirectory(fixtureRoot, excludeOpts)));
    ok(!paths.includes('exclude-me.tmp'), 'basename glob exclude');
    ok(!paths.includes('nested/also-excluded.tmp'), 'nested basename glob exclude');
    ok(!paths.some((p) => p.startsWith('secrets/')), 'directory basename exclude');
    ok(paths.includes('package.json'), 'other files still present');
  });
  await check('excludes still contain the always-excluded set', () => {
    const paths = listRaw(zlib.gunzipSync(packDirectory(fixtureRoot, excludeOpts)));
    ok(!paths.some((p) => p.includes('node_modules')), 'no node_modules');
  });
  await check('exclude accepts nested paths', () => {
    const paths = membersRelative(zlib.gunzipSync(packDirectory(fixtureRoot, { exclude: ['nested/deep'] })));
    ok(!paths.some((p) => p.startsWith('nested/deep/')), 'nested/deep removed');
    ok(paths.includes('nested/'), 'parent still present');
  });
  await check('rejects a non-array exclude', () => {
    let threw = false;
    try {
      packDirectory(fixtureRoot, { exclude: 'node_modules' });
    } catch {
      threw = true;
    }
    ok(threw, 'expected a TypeError');
  });

  // -------------------------------------------------------------------------
  group('round-trip');
  const unpackRoot = path.join(makeTmpRoot('unpack'), 'out');
  let unpackedList = null;
  await check('unpackTarball reproduces every file byte-for-byte', () => {
    unpackedList = unpackTarball(packed, unpackRoot);
    for (const { rel, bytes } of copyTreeForCompare(fixtureRoot)) {
      const target = path.join(unpackRoot, rel);
      ok(exists(target), `missing after unpack: ${rel}`);
      sameBytes(read(target), bytes, rel);
    }
  });
  await check('unpacked directory tree matches the included skeleton', () => {
    ok(fs.statSync(path.join(unpackRoot, 'truly-empty-dir')).isDirectory(), 'truly-empty-dir');
    ok(!exists(path.join(unpackRoot, 'node_modules')), 'node_modules not unpacked');
    ok(!exists(path.join(unpackRoot, '.git')), '.git not unpacked');
    ok(!exists(path.join(unpackRoot, '.DS_Store')), '.DS_Store not unpacked');
  });
  await check('unpacked file modes are 0644 / dirs 0755', () => {
    if (process.platform === 'win32') return; // POSIX modes do not apply
    eq(fs.statSync(path.join(unpackRoot, 'package.json')).mode & 0o777, 0o644, 'file mode');
    eq(fs.statSync(path.join(unpackRoot, 'nested')).mode & 0o777, 0o755, 'dir mode');
  });
  await check('unpackTarball accepts a raw (non-gzipped) tar', () => {
    const rawOut = path.join(makeTmpRoot('raw-unpack'), 'out');
    unpackTarball(zlib.gunzipSync(packed), rawOut);
    sameBytes(read(path.join(rawOut, 'index.js')), read(path.join(fixtureRoot, 'index.js')), 'index.js');
  });
  await check('unpackTarball creates destDir when missing', () => {
    const nestedDest = path.join(makeTmpRoot('mkdest'), 'a', 'b', 'c');
    unpackTarball(packed, nestedDest);
    ok(fs.statSync(nestedDest).isDirectory(), 'dest created');
  });
  await check('unpackTarball returns the extracted relative paths', () => {
    ok(Array.isArray(unpackedList), 'array');
    ok(unpackedList.includes('package.json'), 'file listed');
    ok(unpackedList.includes('bin/'), 'directory listed with trailing slash');
  });
  await check('unpackTarball reports the wrapper it stripped', () => {
    eq(unpackedList.stripPrefix, PREFIX, 'prefixed archive reports the stripped root');
    const verbatimOut = path.join(makeTmpRoot('verbatim'), 'out');
    const verbatim = unpackTarball(packed, verbatimOut, { stripPrefix: null });
    eq(verbatim.stripPrefix, null, 'verbatim extraction reports null');
    ok(verbatim.includes(PREFIX + '/package.json'), 'verbatim keeps the wrapper in the paths');
    ok(exists(path.join(verbatimOut, PREFIX, 'package.json')), 'verbatim keeps the wrapper on disk');
  });
  await check('unpackTarball handles an unprefixed archive and says so', () => {
    const plainRoot = path.join(makeTmpRoot('plain-src'), 'src');
    writeFile(path.join(plainRoot, 'index.js'), 'plain\n');
    writeFile(path.join(plainRoot, 'lib', 'a.js'), 'a\n');
    // Hand-build an archive with NO wrapper directory.
    const plainArchive = zlib.gzipSync(
      buildRawTar([
        { name: 'index.js', data: Buffer.from('plain\n') },
        { name: 'lib/', typeflag: '5', mode: 0o755 },
        { name: 'lib/a.js', data: Buffer.from('a\n') },
      ])
    );
    const out = path.join(makeTmpRoot('plain-out'), 'out');
    const written = unpackTarball(plainArchive, out);
    eq(written.stripPrefix, null, 'unprefixed archive reports no stripped root');
    ok(written.includes('index.js'), 'top-level file extracted');
    ok(written.includes('lib/'), 'directory extracted');
    sameBytes(read(path.join(out, 'index.js')), Buffer.from('plain\n'), 'index.js bytes');
    sameBytes(read(path.join(out, 'lib', 'a.js')), Buffer.from('a\n'), 'lib/a.js bytes');
  });
  await check('a differently-named wrapper is only stripped on request', () => {
    const archive = zlib.gzipSync(
      buildRawTar([
        { name: 'vendor/', typeflag: '5', mode: 0o755 },
        { name: 'vendor/index.js', data: Buffer.from('v\n') },
      ])
    );
    // Default (npm conventional name) must not strip it.
    const keepOut = path.join(makeTmpRoot('vendor-keep'), 'out');
    const kept = unpackTarball(archive, keepOut);
    eq(kept.stripPrefix, null, 'non-npm wrapper is not stripped by default');
    ok(exists(path.join(keepOut, 'vendor', 'index.js')), 'vendor/ preserved by default');

    const stripOut = path.join(makeTmpRoot('vendor-strip'), 'out');
    const stripped = unpackTarball(archive, stripOut, { stripPrefix: 'vendor' });
    eq(stripped.stripPrefix, 'vendor', 'reports the custom root');
    sameBytes(read(path.join(stripOut, 'index.js')), Buffer.from('v\n'), 'custom wrapper stripped');
    ok(!exists(path.join(stripOut, 'vendor')), 'wrapper removed on disk');
  });
  await check('a plain tree with one top-level folder is NOT silently unwrapped', () => {
    // This is the corruption case the strip logic must never get wrong.
    const archive = zlib.gzipSync(
      buildRawTar([
        { name: 'lib/', typeflag: '5', mode: 0o755 },
        { name: 'lib/index.js', data: Buffer.from('x\n') },
      ])
    );
    const out = path.join(makeTmpRoot('single-dir'), 'out');
    const written = unpackTarball(archive, out);
    eq(written.stripPrefix, null, 'no wrapper stripped');
    ok(exists(path.join(out, 'lib', 'index.js')), 'lib/ kept intact');
  });

  // -------------------------------------------------------------------------
  group('real tar interoperability');
  const tarballPath = path.join(makeTmpRoot('tarball'), tarballFileName('dsh-composer-predictions', '1.1.0'));
  fs.writeFileSync(tarballPath, packed);

  await check('tar tzf lists the tree', () => {
    if (!TAR_AVAILABLE) {
      process.stdout.write('        SKIP (tar not available)\n');
      return;
    }
    const listing = tarList(tarballPath);
    // npm/pnpm strip the wrapper on install; tar shows it verbatim.
    const relative = listing.filter((p) => p.startsWith(PREFIX + '/')).map((p) => p.slice(PREFIX.length + 1));
    ok(listing.includes(PREFIX + '/'), 'tar tzf shows the wrapper directory');
    for (const expected of EXPECTED_PATHS) {
      ok(relative.includes(expected), `tar tzf missing: ${expected}`);
    }
    for (const forbidden of FORBIDDEN_PATHS) {
      ok(!relative.includes(forbidden), `tar tzf listed forbidden: ${forbidden}`);
    }
    const sorted = [...listing].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    eq(listing.join('\n'), sorted.join('\n'), 'tar lists in sorted order');
  });

  await check('tar tvzf reports the expected modes and epoch mtime', () => {
    if (!TAR_AVAILABLE) {
      process.stdout.write('        SKIP (tar not available)\n');
      return;
    }
    const verbose = tarListVerbose(tarballPath);
    const dirLine = verbose.find((line) => line.includes(' ' + PREFIX + '/bin/'));
    const fileLine = verbose.find((line) => line.endsWith(' ' + PREFIX + '/package.json'));
    ok(dirLine, 'dir line present');
    ok(fileLine, 'file line present');
    ok(dirLine.startsWith('drwxr-xr-x'), `dir mode in tvzf: ${dirLine}`);
    ok(fileLine.startsWith('-rw-r--r--'), `file mode in tvzf: ${fileLine}`);
    if (process.platform !== 'win32') {
      // bsdtar/GNU tar both render a 1970-01-01 epoch here.
      ok(/1970|Jan {1,2}1|Dec 31 {1,2}1969/.test(dirLine), `epoch mtime in tvzf: ${dirLine}`);
    }
  });

  await check('real tar extraction reproduces the source files byte-for-byte', () => {
    if (!TAR_AVAILABLE) {
      process.stdout.write('        SKIP (tar not available)\n');
      return;
    }
    const extractRoot = path.join(makeTmpRoot('tar-extract'), 'out');
    mkdirp(extractRoot);
    const result = spawnSync('tar', ['xzf', tarballPath, '-C', extractRoot], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`tar xzf failed (${result.status}): ${result.stderr}`);
    for (const { rel, bytes } of copyTreeForCompare(fixtureRoot)) {
      const extracted = path.join(extractRoot, PREFIX, rel);
      ok(exists(extracted), `tar did not extract: ${rel}`);
      sameBytes(read(extracted), bytes, rel);
    }
    ok(!exists(path.join(extractRoot, PREFIX, 'node_modules')), 'no node_modules extracted');
  });

  // -------------------------------------------------------------------------
  group('long paths (ustar prefix field)');
  const longRoot = path.join(makeTmpRoot('longpath'), 'root');
  const longSegments = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
  const longRel = `${longSegments.join('/')}/payload.bin`;
  const longRelBytes = Buffer.byteLength(longRel);
  await check('fixture long path exceeds 100 bytes but fits ustar', () => {
    ok(longRelBytes > 100, `expected > 100 bytes, got ${longRelBytes}`);
    ok(longRelBytes <= 256, `expected <= 256 bytes, got ${longRelBytes}`);
  });
  await check('long paths use the prefix field and round-trip', () => {
    writeFile(path.join(longRoot, longRel), 'long payload\n');
    const gz = packDirectory(longRoot);
    const rawLong = zlib.gunzipSync(gz);
    const longHeaders = parseHeaders(rawLong);
    const archivePath = PREFIX + '/' + longRel;
    const header = longHeaders.find((h) => headerPath(h) === archivePath);
    ok(header, `no header for ${archivePath}; got ${longHeaders.map(headerPath).join(', ')}`);
    eq(header.name, 'payload.bin', 'name field split at a slash');
    eq(header.prefix, PREFIX + '/' + longSegments.join('/'), 'prefix field carries the directories');
    ok(Buffer.byteLength(header.prefix) <= 155, 'prefix <= 155 bytes');
    ok(Buffer.byteLength(header.name) <= 100, 'name <= 100 bytes');

    const outDir = path.join(makeTmpRoot('longpath-out'), 'out');
    unpackTarball(gz, outDir);
    sameBytes(read(path.join(outDir, longRel)), Buffer.from('long payload\n'), 'long path payload');
  });
  await check('real tar reads the long path', () => {
    if (!TAR_AVAILABLE) {
      process.stdout.write('        SKIP (tar not available)\n');
      return;
    }
    const file = path.join(makeTmpRoot('longpath-tar'), 'long.tgz');
    fs.writeFileSync(file, packDirectory(longRoot));
    const listing = tarList(file);
    // Entries carry the npm-style root directory; tar shows it verbatim.
    ok(listing.includes(PREFIX + '/' + longRel), `tar tzf did not list ${PREFIX}/${longRel}: ${listing.join(', ')}`);
    const extractRoot = path.join(makeTmpRoot('longpath-tar-extract'), 'out');
    mkdirp(extractRoot);
    const result = spawnSync('tar', ['xzf', file, '-C', extractRoot], { encoding: 'utf8' });
    if (result.error) throw result.error;
    eq(result.status, 0, `tar xzf status: ${result.stderr}`);
    sameBytes(
      read(path.join(extractRoot, PREFIX, longRel)),
      Buffer.from('long payload\n'),
      'tar-extracted long path'
    );
  });
  await check('a path over 256 bytes is rejected, naming the path', () => {
    const tooLongRoot = path.join(makeTmpRoot('toolong'), 'root');
    const deepRel = Array.from({ length: 6 }, (_, i) => `${i}-${'x'.repeat(44)}`).join('/') + '/file.txt';
    ok(Buffer.byteLength(deepRel) > 256, `fixture must exceed 256 bytes, got ${Buffer.byteLength(deepRel)}`);
    writeFile(path.join(tooLongRoot, deepRel), 'nope\n');
    let message = '';
    try {
      packDirectory(tooLongRoot);
    } catch (err) {
      message = String(err.message || err);
    }
    ok(message !== '', 'expected packDirectory to throw');
    ok(message.includes('ustar'), `error should mention ustar: ${message}`);
    // The first offending entry is a directory on the way down, so the error
    // names that directory path rather than the leaf file.
    ok(message.includes('0-' + 'x'.repeat(44)), `error should name the offending path: ${message}`);
  });
  await check('a 256-byte archive path fills name+prefix exactly (and real tar agrees)', () => {
    const boundaryRoot = path.join(makeTmpRoot('boundary'), 'root');
    // The wrapper costs 8 bytes ("package/"), so the plugin-relative path is
    // 248 bytes: archive path = prefix field (155) + '/' + name field (100).
    const d1 = 'd'.repeat(73);
    const d2 = 'e'.repeat(73);
    const leaf = 'f'.repeat(100);
    const rel = `${d1}/${d2}/${leaf}`;
    eq(Buffer.byteLength(rel), 248, 'plugin-relative path is 248 bytes');
    eq(Buffer.byteLength(PREFIX + '/' + rel), 256, 'archive path is exactly 256 bytes');
    writeFile(path.join(boundaryRoot, rel), 'boundary payload\n');

    const gz = packDirectory(boundaryRoot);
    const leafHeader = parseHeaders(zlib.gunzipSync(gz)).find((h) => h.typeflag === '0');
    ok(leafHeader, 'leaf header present');
    eq(Buffer.byteLength(leafHeader.name), 100, 'name field is full');
    eq(Buffer.byteLength(leafHeader.prefix), 155, 'prefix field is full');

    const outDir = path.join(makeTmpRoot('boundary-out'), 'out');
    unpackTarball(gz, outDir);
    sameBytes(read(path.join(outDir, rel)), Buffer.from('boundary payload\n'), 'own round-trip');

    if (TAR_AVAILABLE) {
      const file = path.join(makeTmpRoot('boundary-tar'), 'b.tgz');
      fs.writeFileSync(file, gz);
      ok(tarList(file).includes(PREFIX + '/' + rel), 'tar tzf lists the 256-byte path');
      const extractRoot = path.join(makeTmpRoot('boundary-tar-extract'), 'out');
      mkdirp(extractRoot);
      const result = spawnSync('tar', ['xzf', file, '-C', extractRoot], { encoding: 'utf8' });
      eq(result.status, 0, `tar xzf: ${result.stderr}`);
      sameBytes(read(path.join(extractRoot, PREFIX, rel)), Buffer.from('boundary payload\n'), 'tar round-trip');
    } else {
      process.stdout.write('        SKIP real-tar half (tar not available)\n');
    }
  });
  await check('a multi-byte path is measured in BYTES, not characters', () => {
    const unicodeRoot = path.join(makeTmpRoot('unicode-limit'), 'root');
    // 188 characters but 608 bytes. Every segment is individually
    // representable (80 bytes + '/' <= 100), so the only reason to reject this
    // tree is that the accumulated path exceeds 256 BYTES.
    const rel = ['a'.repeat(20), 'é'.repeat(40), 'é'.repeat(40), 'é'.repeat(40), 'data.txt'].join('/');
    eq([...rel].length, 152, 'fixture is 152 characters');
    eq(Buffer.byteLength(rel), 272, 'fixture is 272 bytes');
    ok([...rel].length <= 256, 'would fit if the limit were characters');
    ok(Buffer.byteLength('é'.repeat(40)) + 1 <= 100, 'each segment fits the name field');
    writeFile(path.join(unicodeRoot, rel), 'x');
    let message = '';
    try {
      packDirectory(unicodeRoot);
    } catch (err) {
      message = String(err.message || err);
    }
    ok(message !== '', 'expected a throw (limits are measured in bytes)');
    ok(message.includes('ustar'), `should mention ustar: ${message}`);
    ok(/bytes, which exceeds/.test(message), `error should report a byte-length overflow: ${message}`);
  });
  await check('an over-long single file name is rejected, naming the file', () => {
    const longNameRoot = path.join(makeTmpRoot('toolong-name'), 'root');
    // 250 characters stays under the 256-byte total but cannot be split into
    // name (<=100) + prefix (<=155) without a slash, so it must be rejected.
    const longFileName = 'y'.repeat(250) + '.txt';
    writeFile(path.join(longNameRoot, longFileName), 'nope\n');
    let message = '';
    try {
      packDirectory(longNameRoot);
    } catch (err) {
      message = String(err.message || err);
    }
    ok(message !== '', 'expected packDirectory to throw');
    ok(message.includes('.txt'), `error should name the offending file: ${message}`);
    ok(message.includes('ustar'), `error should mention ustar: ${message}`);
  });

  // -------------------------------------------------------------------------
  group('traversal and hostile-input rejection');
  const traversalRoot = makeTmpRoot('traversal');
  const traversalDest = path.join(traversalRoot, 'dest');
  const escapeMarker = path.join(traversalRoot, 'PWNED.txt');

  const hostileCases = [
    { label: 'parent traversal', members: [{ name: '../PWNED.txt', data: Buffer.from('x'), size: 1 }] },
    { label: 'nested parent traversal', members: [{ name: 'a/../../PWNED.txt', data: Buffer.from('x'), size: 1 }] },
    { label: 'absolute path', members: [{ name: '/tmp/dshshare-PWNED.txt', data: Buffer.from('x'), size: 1 }] },
    { label: 'traversal hidden in the prefix field', members: [{ name: 'PWNED.txt', prefix: '../../..', data: Buffer.from('x'), size: 1 }] },
    { label: 'backslash path', members: [{ name: '..\\PWNED.txt', data: Buffer.from('x'), size: 1 }] },
    { label: 'drive-letter path', members: [{ name: 'C:/PWNED.txt', data: Buffer.from('x'), size: 1 }] },
  ];

  for (const hostile of hostileCases) {
    await check(`unpackTarball rejects ${hostile.label}`, () => {
      const archive = zlib.gzipSync(buildRawTar(hostile.members));
      let message = '';
      try {
        unpackTarball(archive, traversalDest);
      } catch (err) {
        message = String(err.message || err);
      }
      ok(message !== '', 'expected unpackTarball to throw');
      ok(!fs.existsSync(escapeMarker), 'nothing written outside destDir');
      ok(!fs.existsSync('/tmp/dshshare-PWNED.txt'), 'nothing written to an absolute path');
      const destIsEmpty = !fs.existsSync(traversalDest) || fs.readdirSync(traversalDest).length === 0;
      ok(destIsEmpty, `destDir should stay clean, found: ${fs.existsSync(traversalDest) ? fs.readdirSync(traversalDest).join(',') : ''}`);
    });
  }

  await check('unpackTarball ignores pax metadata and extracts the following member', () => {
    const out = path.join(makeTmpRoot('pax'), 'out');
    const paxData = Buffer.from('30 path=whatever\n');
    const archive = zlib.gzipSync(
      buildRawTar([
        { name: 'PaxHeader/entry', typeflag: 'x', data: paxData, size: paxData.length },
        { name: 'real-file.txt', data: Buffer.from('after pax\n') },
      ])
    );
    unpackTarball(archive, out);
    ok(!exists(path.join(out, 'PaxHeader')), 'pax header not extracted as a file');
    sameBytes(read(path.join(out, 'real-file.txt')), Buffer.from('after pax\n'), 'real-file.txt');
  });

  await check('unpackTarball supports a directory member', () => {
    const out = path.join(makeTmpRoot('dirmember'), 'out');
    const archive = zlib.gzipSync(buildRawTar([{ name: 'made-by-member/', typeflag: '5', mode: 0o755 }]));
    unpackTarball(archive, out);
    ok(fs.statSync(path.join(out, 'made-by-member')).isDirectory(), 'directory created');
  });

  await check('unpackTarball skips symlink members instead of creating them', () => {
    const out = path.join(makeTmpRoot('symlinkskip'), 'out');
    const archive = zlib.gzipSync(buildRawTar([{ name: 'escape', typeflag: '2', mode: 0o777 }]));
    unpackTarball(archive, out);
    ok(!exists(path.join(out, 'escape')), 'symlink member not created');
  });

  await check('unpackTarball does not follow a pre-existing symlink inside destDir', () => {
    if (process.platform === 'win32') return; // symlink creation needs privileges
    const root = makeTmpRoot('prelink');
    const out = path.join(root, 'out');
    const outside = path.join(root, 'outside');
    mkdirp(out);
    mkdirp(outside);
    fs.symlinkSync(outside, path.join(out, 'linkdir'), 'dir');
    const archive = zlib.gzipSync(buildRawTar([{ name: 'linkdir/evil.txt', data: Buffer.from('x'), size: 1 }]));
    let message = '';
    try {
      unpackTarball(archive, out);
    } catch (err) {
      message = String(err.message || err);
    }
    ok(message !== '', 'expected a throw');
    ok(!exists(path.join(outside, 'evil.txt')), 'nothing escaped through the symlink');
  });

  await check('unpackTarball rejects a non-tar buffer and a truncated archive', () => {
    let threw = false;
    try {
      unpackTarball(Buffer.from('this is definitely not a tar archive'), makeTmpRoot('bogus'));
    } catch {
      threw = true;
    }
    ok(threw, 'non-tar rejected');

    const complete = zlib.gunzipSync(packed);

    // (a) header present, payload cut short: the declared size runs past the buffer.
    const cutMidFile = complete.subarray(0, 512 + 5);
    let threwShort = false;
    try {
      unpackTarball(cutMidFile, makeTmpRoot('truncated-short'));
    } catch {
      threwShort = true;
    }
    ok(threwShort, 'archive cut mid-file rejected');

    // (b) members complete but no end-of-archive marker.
    let firstMemberEnd = 0;
    {
      let offset = 0;
      while (offset + 512 <= complete.length) {
        const block = complete.subarray(offset, offset + 512);
        if (isZero(block)) break;
        const size = readOctal(block, 124, 12);
        offset += 512 + size + ((512 - (size % 512)) % 512);
        firstMemberEnd = offset;
      }
    }
    ok(firstMemberEnd > 0, 'found at least one member');
    let threwNoMarker = false;
    try {
      unpackTarball(complete.subarray(0, firstMemberEnd), makeTmpRoot('truncated-nomarker'));
    } catch {
      threwNoMarker = true;
    }
    ok(threwNoMarker, 'archive without end-of-archive marker rejected');
  });

  // -------------------------------------------------------------------------
  group('packDirectory — input validation');
  await check('rejects a missing directory', () => {
    let message = '';
    try {
      packDirectory(path.join(makeTmpRoot('nope'), 'does-not-exist'));
    } catch (err) {
      message = String(err.message || err);
    }
    ok(message.includes('cannot pack') || message.includes('ENOENT'), `message: ${message}`);
  });
  await check('rejects a file path', () => {
    const file = path.join(makeTmpRoot('isfile'), 'file.txt');
    writeFile(file, 'x');
    let threw = false;
    try {
      packDirectory(file);
    } catch {
      threw = true;
    }
    ok(threw, 'expected an error');
  });
  await check('packs an empty directory into a valid npm-style archive', () => {
    const emptyRoot = makeTmpRoot('emptydir');
    const gz = packDirectory(emptyRoot);
    const rawEmpty = zlib.gunzipSync(gz);
    // npm-style archives carry the root directory entry even when the tree is
    // empty: one 512-byte header for "package/" plus the two end blocks.
    eq(rawEmpty.length, 1536, 'root dir header + two end blocks');
    eq(listRaw(rawEmpty).join(','), PREFIX + '/', 'only the wrapper directory entry');
    const out = path.join(makeTmpRoot('emptydir-out'), 'out');
    eq(unpackTarball(gz, out).length, 0, 'nothing extracted');
  });

  // -------------------------------------------------------------------------
  group('runPnpmInstall');
  const runRoot = makeTmpRoot('pnpm');
  const profileDir = path.join(runRoot, 'profile');
  mkdirp(profileDir);

  function makeFakePnpm(dirName, { exitCode = 0, lines = [], recordArgs = true } = {}) {
    const dir = path.join(runRoot, dirName);
    mkdirp(dir);
    const argsFile = path.join(dir, 'args.json');
    const script = path.join(dir, 'fake-pnpm.cjs');
    const body = [
      "const fs = require('node:fs');",
      recordArgs ? `fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));` : '',
      `process.stdout.write(${JSON.stringify(lines.join('\n') + (lines.length ? '\n' : ''))});`,
      `process.exitCode = ${exitCode};`,
    ].join('\n');
    fs.writeFileSync(script, body);
    return { script, argsFile };
  }

  await check('runs an explicit .cjs pnpmPath with node, in profileDir, with the purge flag', async () => {
    const fake = makeFakePnpm('ok-runner', { lines: ['fake pnpm 9.0.0', 'installing...'] });
    const logged = [];
    const result = await runPnpmInstall(profileDir, { pnpmPath: fake.script, onLog: (line) => logged.push(line) });
    eq(result.code, 0, 'exit code');
    ok(result.output.includes('fake pnpm 9.0.0'), 'output captured');
    ok(logged.includes('fake pnpm 9.0.0'), 'onLog received lines');
    ok(logged.includes('installing...'), 'onLog received all lines');
    const recorded = JSON.parse(fs.readFileSync(fake.argsFile, 'utf8'));
    ok(recorded.argv.includes('install'), `argv: ${JSON.stringify(recorded.argv)}`);
    ok(recorded.argv.includes('--config.confirmModulesPurge=false'), `argv: ${JSON.stringify(recorded.argv)}`);
    eq(fs.realpathSync(recorded.cwd), fs.realpathSync(profileDir), 'cwd is profileDir');
  });

  await check('splits CRLF output cleanly for onLog', async () => {
    const dir = path.join(runRoot, 'crlf-runner');
    mkdirp(dir);
    const script = path.join(dir, 'fake-pnpm.cjs');
    fs.writeFileSync(script, "process.stdout.write('one\\r\\ntwo\\r\\n');\n");
    const logged = [];
    await runPnpmInstall(profileDir, { pnpmPath: script, onLog: (line) => logged.push(line) });
    eq(logged.join('|'), 'one|two', 'CRLF stripped');
  });

  await check('rejects with the last ~30 lines when pnpm fails', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`);
    const fake = makeFakePnpm('failing-runner', { exitCode: 7, lines });
    let error = null;
    try {
      await runPnpmInstall(profileDir, { pnpmPath: fake.script });
    } catch (err) {
      error = err;
    }
    ok(error, 'expected a rejection');
    eq(error.code, 'DSHSHARE_PNPM_FAILED', 'error code');
    eq(error.exitCode, 2, 'contract exit code for environment errors');
    eq(error.status, 7, 'captured exit status');
    ok(error.output.includes('line 0'), 'full output captured');
    ok(Array.isArray(error.tail), 'tail array attached');
    eq(error.tail.length, 30, 'tail length');
    eq(error.tail[29], 'line 59', 'tail keeps the newest lines');
    ok(error.message.includes('line 59'), 'message contains the tail');
    ok(error.message.includes('line 30'), 'message contains the tail start');
    ok(!error.message.includes('line 29\n'), 'message is trimmed to ~30 lines');
  });

  await check('finds the bundled DSH runtime pnpm.cjs (lookup step 2)', async () => {
    const dshHome = path.join(runRoot, 'dsh-home');
    const runtimeDir = path.join(dshHome, 'dsh-runtimes', '2026.1.0', 'dependencies', 'pnpm', 'bin');
    mkdirp(runtimeDir);
    const argsFile = path.join(runRoot, 'bundled-args.json');
    fs.writeFileSync(
      path.join(runtimeDir, 'pnpm.cjs'),
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ argv: process.argv.slice(2), execPath: process.execPath, cwd: process.cwd() }));`,
        "process.stdout.write('bundled pnpm here\\n');",
      ].join('\n')
    );
    const result = await runPnpmInstall(profileDir, { dshHome });
    eq(result.code, 0, 'exit code');
    const recorded = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    ok(recorded.argv.includes('--config.confirmModulesPurge=false'), 'purge flag passed');
    ok(recorded.assertEqual === undefined, 'sanity');
    eq(fs.realpathSync(recorded.cwd), fs.realpathSync(profileDir), 'cwd');
  });

  await check('a bogus explicit pnpmPath fails with an actionable message', async () => {
    const missing = path.join(runRoot, 'definitely-not-here', 'pnpm.cjs');
    let error = null;
    try {
      await runPnpmInstall(profileDir, { pnpmPath: missing });
    } catch (err) {
      error = err;
    }
    ok(error, 'expected a rejection');
    eq(error.code, 'DSHSHARE_BAD_PNPM_PATH', 'error code');
    ok(error.message.includes(missing), 'message names the path');
    ok(/pnpm|corepack/.test(error.message), 'message suggests a fix');
  });

  await check('reports missing pnpm with setup instructions (no pnpmPath, empty dshHome)', async () => {
    const emptyHome = makeTmpRoot('empty-dsh-home');
    const savedPath = process.env.PATH;
    const savedDshHome = process.env.DSH_HOME;
    let error = null;
    try {
      // Neutralize PATH so the third lookup step cannot succeed on a machine
      // that happens to have pnpm installed.
      process.env.PATH = emptyHome;
      process.env.DSH_HOME = emptyHome;
      await runPnpmInstall(profileDir, { dshHome: emptyHome });
    } catch (err) {
      error = err;
    } finally {
      process.env.PATH = savedPath;
      if (savedDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = savedDshHome;
    }
    ok(error, 'expected a rejection');
    eq(error.code, 'DSHSHARE_PNPM_MISSING', 'error code');
    ok(error.message.includes('could not find pnpm'), 'message headline');
    ok(error.message.includes('Tried:'), 'lists what it tried');
    ok(error.message.includes('dsh-runtimes'), 'mentions the bundled runtime path');
    ok(/corepack|npm install -g pnpm/.test(error.message), 'suggests an install command');
  });

  await check('rejects a missing profile directory with a clear error', async () => {
    let error = null;
    try {
      await runPnpmInstall(path.join(runRoot, 'no-such-profile'));
    } catch (err) {
      error = err;
    }
    ok(error, 'expected a rejection');
    eq(error.code, 'DSHSHARE_BAD_PROFILE_DIR', 'error code');
  });

  await check('validates its arguments', async () => {
    let threw = 0;
    try {
      await runPnpmInstall('');
    } catch {
      threw++;
    }
    try {
      await runPnpmInstall(profileDir, { onLog: 'not-a-function' });
    } catch {
      threw++;
    }
    eq(threw, 2, 'both invalid inputs rejected');
  });

  // -------------------------------------------------------------------------
  group('real-world sanity: a plugin-shaped tree with an actual tar round-trip');
  await check('plugin dir survives a real tar out/in with identical content and layout', () => {
    if (!TAR_AVAILABLE) {
      process.stdout.write('        SKIP (tar not available)\n');
      return;
    }
    const pluginDir = path.join(makeTmpRoot('realshape'), 'dsh-composer-predictions');
    writeFile(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'dsh-composer-predictions', version: '1.1.0', type: 'module', main: 'index.js' }, null, 2) + '\n'
    );
    writeFile(path.join(pluginDir, 'index.js'), 'export default function apply() {}\n');
    writeFile(path.join(pluginDir, 'lib', 'internal.mjs'), 'export const x = 1;\n');
    writeFile(path.join(pluginDir, 'node_modules/leftover/index.js'), 'ignored\n');

    const file = path.join(makeTmpRoot('realshape-tar'), 'plugin.tgz');
    const gz = packDirectory(pluginDir);
    fs.writeFileSync(file, gz);

    const extractRoot = path.join(makeTmpRoot('realshape-extract'), 'out');
    mkdirp(extractRoot);
    const result = spawnSync('tar', ['xzf', file, '-C', extractRoot], { encoding: 'utf8' });
    eq(result.status, 0, `tar xzf: ${result.stderr}`);

    // Byte-identical repacking is NOT the right assertion here: real tar
    // materialises "package/" as a real directory on disk, and the extracted
    // tree differs in ways that legitimately change the bytes (the
    // plugin-root-relative repack adds its own "package/" wrapper). Byte
    // identity is asserted for pack-to-pack determinism instead.
    //
    // What must hold across a real tar trip: the same set of plugin-relative
    // paths and byte-identical file CONTENT. That is what an install depends
    // on. Note the installed tree lives under the npm-style wrapper.
    const extractedPluginRoot = path.join(extractRoot, PREFIX);
    ok(fs.statSync(extractedPluginRoot).isDirectory(), 'npm-style wrapper extracted as a directory');

    const listTree = (root, rel = '') => {
      const out = [];
      for (const dirent of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const childRel = rel ? `${rel}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) out.push(...listTree(root, childRel));
        else out.push(childRel);
      }
      return out;
    };

    const sourceFiles = listTree(pluginDir).filter((rel) => !rel.startsWith('node_modules/'));
    const extractedFiles = listTree(extractedPluginRoot);
    eq(extractedFiles.join(','), sourceFiles.join(','), 'same file set after extraction');
    for (const rel of sourceFiles) {
      sameBytes(
        read(path.join(extractedPluginRoot, rel)),
        read(path.join(pluginDir, rel)),
        `content of ${rel} after tar trip`
      );
    }

    // And pack-to-pack determinism still holds on the source tree.
    eq(sha256hex(packDirectory(pluginDir)), sha256hex(gz), 'pack-to-pack determinism with the prefix');
  });

  // -------------------------------------------------------------------------
  // The only test that proves the npm-style wrapper: a REAL pnpm install.
  // npm/pnpm strip the first path segment of every member, so without the
  // wrapper `lib/index.js` lands as `index.js` and the plugin cannot load.
  // -------------------------------------------------------------------------
  group('real pnpm install (proves the npm-style wrapper)');
  await check('pnpm install preserves the plugin layout and the plugin loads', async () => {
    if (!PNPM_AVAILABLE) {
      process.stdout.write('        SKIP (pnpm not on PATH)\n');
      return;
    }
    const workRoot = makeTmpRoot('pnpm-e2e');
    const pluginDir = path.join(workRoot, 'src', 'dsh-layout-probe');
    writeFile(
      path.join(pluginDir, 'package.json'),
      JSON.stringify(
        {
          name: 'dsh-layout-probe',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './lib/index.js' },
          main: './lib/index.js',
        },
        null,
        2
      ) + '\n'
    );
    writeFile(path.join(pluginDir, 'lib', 'index.js'), 'export default 42;\n');
    writeFile(path.join(pluginDir, 'lib', 'nested', 'deep.js'), 'export const deep = 1;\n');
    writeFile(path.join(pluginDir, 'locale', 'es.json'), '{"hello":"hola"}\n');
    writeFile(path.join(pluginDir, 'cordis.patch.yml'), '- id: probe\n  config: {}\n');
    // Must never ship.
    writeFile(path.join(pluginDir, 'node_modules', 'leftover', 'index.js'), 'ignored\n');

    const tarball = path.join(workRoot, tarballFileName('dsh-layout-probe', '1.0.0'));
    fs.writeFileSync(tarball, packDirectory(pluginDir, { name: 'dsh-layout-probe', version: '1.0.0' }));

    const profileDir = path.join(workRoot, 'profile');
    mkdirp(profileDir);
    fs.writeFileSync(
      path.join(profileDir, 'package.json'),
      JSON.stringify(
        {
          name: 'dshshare-e2e-profile',
          version: '1.0.0',
          private: true,
          type: 'module',
          dependencies: { 'dsh-layout-probe': `file:${tarball.replace(/\\/g, '/')}` },
        },
        null,
        2
      ) + '\n'
    );

    const result = await runPnpmInstall(profileDir, {});
    eq(result.code, 0, `pnpm install exit code (output: ${result.output.slice(-500)})`);

    const installed = path.join(profileDir, 'node_modules', 'dsh-layout-probe');
    // The exact regression: lib/ must not be flattened away.
    for (const rel of [
      'package.json',
      'cordis.patch.yml',
      'lib/index.js',
      'lib/nested/deep.js',
      'locale/es.json',
    ]) {
      ok(exists(path.join(installed, rel)), `installed layout is missing ${rel}`);
    }
    ok(!exists(path.join(installed, 'index.js')), 'lib/index.js was NOT flattened to index.js');
    ok(!exists(path.join(installed, 'node_modules')), 'node_modules was not shipped');

    for (const rel of ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/nested/deep.js', 'locale/es.json']) {
      sameBytes(read(path.join(installed, rel)), read(path.join(pluginDir, rel)), `installed content of ${rel}`);
    }

    // Prove the package actually resolves and imports through its exports map.
    const importProbe = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "const m = await import('dsh-layout-probe'); process.stdout.write(String(m.default));"],
      { cwd: profileDir, encoding: 'utf8' }
    );
    eq(importProbe.status, 0, `import('dsh-layout-probe') failed: ${importProbe.stderr}`);
    eq(importProbe.stdout.trim(), '42', 'plugin default export resolves via the exports map');
  });

  // -------------------------------------------------------------------------
  // Report
  // -------------------------------------------------------------------------
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  process.stdout.write(`\n${passed}/${results.length} checks passed`);
  if (failed > 0) {
    process.stdout.write(`, ${failed} FAILED\n\nFailed checks:\n`);
    for (const result of results.filter((r) => !r.ok)) {
      process.stdout.write(`  - [${result.group}] ${result.name}\n    ${String(result.err && result.err.message ? result.err.message : result.err)}\n`);
    }
  } else {
    process.stdout.write('\n');
  }
  return failed === 0 ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (err) {
  process.stdout.write(`\nHARNESS ERROR: ${err && err.stack ? err.stack : err}\n`);
  exitCode = 1;
} finally {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}

process.exit(exitCode);
