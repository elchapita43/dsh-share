/**
 * dshshare — lib/pack.mjs
 *
 * Deterministic POSIX ustar packing (gzipped) plus a defensive unpacker and a
 * pnpm-locate/spawn helper.
 *
 * Zero dependencies. Node >= 18. Pure ESM. Only `node:` builtins are used.
 *
 * Determinism contract: the same source tree must produce byte-identical
 * gzipped output on macOS and Windows, because the sha256 of the tarball is an
 * identity check when the other machine pulls it. Fixed mtime=0, uid=gid=0,
 * empty uname/gname, sorted entries, and a normalized gzip header (MTIME=0,
 * OS=0xff) get us there.
 *
 * Public API (frozen by docs/CONTRACT.md):
 *   packDirectory(srcDir, { name, version, exclude } = {}) -> Buffer
 *   sha256hex(buf) -> string
 *   tarballFileName(name, version) -> string
 *   runPnpmInstall(profileDir, { dshHome, pnpmPath, onLog } = {}) -> Promise<{ code, output }>
 *
 * Extra export used by lib/bundle.mjs:
 *   unpackTarball(gzBuffer, destDir) -> string[]
 */

import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

// ---------------------------------------------------------------------------
// ustar constants
// ---------------------------------------------------------------------------

const BLOCK_SIZE = 512;
const NAME_FIELD_SIZE = 100; // "name" field
const PREFIX_FIELD_SIZE = 155; // "prefix" field
const MAX_ARCHIVE_PATH_BYTES = NAME_FIELD_SIZE + 1 + PREFIX_FIELD_SIZE; // 256
// The size field is 12 bytes = 11 octal digits + NUL: max 0o77777777777.
const MAX_FILE_SIZE = 0o77777777777; // 8589934591 = 8 GiB - 1
const MODE_DIR = 0o755;
const MODE_FILE = 0o644;
const GZIP_OS_UNKNOWN = 0xff;

const ALWAYS_EXCLUDED_BASENAMES = new Set(['node_modules', '.git', '.DS_Store']);
const ALWAYS_EXCLUDED_GLOB_PATTERNS = ['*.log'];

// npm/pnpm strip the first path segment of every member when installing a
// tarball, so a top-level directory is mandatory for an installable archive.
// `npm pack` uses "package"; we match that exactly.
const DEFAULT_ARCHIVE_PREFIX = 'package';

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function byteLength(value) {
  return Buffer.byteLength(value, 'utf8');
}

/** Deterministic byte-order comparison of two strings (UTF-8 encoded). */
function compareBytes(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('dshshare: expected a Buffer or Uint8Array');
}

/** Escape a single glob character for use in a RegExp. */
function escapeRegExpChar(ch) {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? '\\' + ch : ch;
}

/**
 * Minimal, dependency-free glob -> RegExp.
 * Supports `*` (one path segment), `**` (any depth) and `?` (one character).
 * Slashes are real separators: a pattern containing `/` is matched against the
 * archive-relative path, otherwise against the basename only.
 */
function globToRegExp(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        source += '.*';
        if (pattern[i + 1] === '/') i++;
      } else {
        source += '[^/]*';
      }
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += escapeRegExpChar(ch);
    }
  }
  return new RegExp('^' + source + '$');
}

const ALWAYS_EXCLUDED_GLOB_REGEXPS = ALWAYS_EXCLUDED_GLOB_PATTERNS.map(globToRegExp);

/**
 * Build a predicate (relPath, basename) => shouldSkip.
 * `exclude` entries are basenames/globs; a pattern containing `/` is matched
 * against the whole archive-relative path.
 */
function buildExcluder(exclude) {
  const matchers = [];
  for (const raw of exclude) {
    if (typeof raw !== 'string') {
      throw new TypeError('dshshare: every `exclude` entry must be a string');
    }
    const pattern = raw.trim();
    if (!pattern) continue;
    const normalized = pattern.replace(/\\/g, '/');
    matchers.push({
      hasSlash: normalized.includes('/'),
      re: globToRegExp(normalized),
    });
  }

  return function isExcluded(relPath, basename) {
    if (ALWAYS_EXCLUDED_BASENAMES.has(basename)) return true;
    for (const re of ALWAYS_EXCLUDED_GLOB_REGEXPS) {
      if (re.test(basename)) return true;
    }
    for (const matcher of matchers) {
      if (matcher.hasSlash) {
        if (matcher.re.test(relPath)) return true;
      } else if (matcher.re.test(basename)) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Validate a path we are about to put in an archive. Rejects absolute paths,
 * drive-letter paths, NUL bytes and any `..` segment.
 */
function assertSafeMemberPath(relPath, what) {
  if (typeof relPath !== 'string' || relPath === '') {
    throw new Error(`dshshare: refusing to archive an empty path (${what})`);
  }
  if (relPath.includes('\0')) {
    throw new Error(`dshshare: refusing to archive a path containing NUL (${what})`);
  }
  if (relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw new Error(`dshshare: refusing to archive an absolute path (${what}): ${relPath}`);
  }
  if (/^[A-Za-z]:/.test(relPath)) {
    throw new Error(`dshshare: refusing to archive a drive-letter path (${what}): ${relPath}`);
  }
  if (relPath.includes('\\')) {
    throw new Error(`dshshare: refusing to archive a path containing a backslash (${what}): ${relPath}`);
  }
  for (const segment of relPath.split('/')) {
    if (segment === '..') {
      throw new Error(`dshshare: refusing to archive a path with a '..' segment (${what}): ${relPath}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Source tree walk
// ---------------------------------------------------------------------------

/**
 * Collect the entries to archive, as archive-relative POSIX paths.
 * Symlinks are never followed into directories (cycle + portability hazard);
 * a symlink that resolves to a regular file is dereferenced into a plain file.
 * Sockets, FIFOs and devices are skipped.
 */
function collectEntries(srcDir, exclude, skipLinks) {
  const isExcluded = buildExcluder(exclude);
  const entries = [];

  const walk = (absDir, relDir) => {
    let dirents;
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`dshshare: cannot read directory ${absDir}: ${err.message}`, { cause: err });
    }
    dirents.sort((a, b) => compareBytes(a.name, b.name));

    for (const dirent of dirents) {
      const name = dirent.name;
      const relPath = relDir ? relDir + '/' + name : name;
      const absPath = path.join(absDir, name);
      assertSafeMemberPath(relPath, 'source tree');

      if (isExcluded(relPath, name)) continue;

      let kind = null;
      if (dirent.isDirectory()) {
        kind = 'dir';
      } else if (dirent.isFile()) {
        kind = 'file';
      } else if (dirent.isSymbolicLink()) {
        if (skipLinks) continue;
        let target;
        try {
          target = fs.statSync(absPath);
        } catch {
          continue; // dangling symlink: nothing usable to archive
        }
        if (target.isFile()) kind = 'file';
        else if (target.isDirectory()) continue; // never follow dir symlinks
        else continue;
      } else {
        continue; // fifo / socket / device
      }

      if (kind === 'dir') {
        entries.push({ kind: 'dir', relPath });
        walk(absPath, relPath);
      } else {
        entries.push({ kind: 'file', relPath, absPath });
      }
    }
  };

  walk(srcDir, '');
  return entries;
}

// ---------------------------------------------------------------------------
// ustar header writing
// ---------------------------------------------------------------------------

function writeStringField(buf, offset, size, value) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > size) {
    throw new Error(`dshshare: field overflow (${bytes.length} > ${size}): ${value}`);
  }
  bytes.copy(buf, offset);
}

function writeOctalField(buf, offset, size, value) {
  const digits = size - 1; // last byte is the NUL terminator
  const str = Math.trunc(value).toString(8);
  if (!Number.isFinite(value) || value < 0 || str.length > digits) {
    throw new Error(`dshshare: numeric value ${value} does not fit in a ${digits}-digit octal field`);
  }
  buf.write(str.padStart(digits, '0'), offset, digits, 'ascii');
  buf[offset + digits] = 0;
}

/**
 * Split an archive path into the ustar `name` (<= 100 bytes) and `prefix`
 * (<= 155 bytes) fields, splitting on a `/` if needed.
 */
function splitUstarName(archivePath) {
  const totalBytes = byteLength(archivePath);
  if (totalBytes <= NAME_FIELD_SIZE) {
    return { name: archivePath, prefix: '' };
  }
  if (totalBytes > MAX_ARCHIVE_PATH_BYTES) {
    throw new Error(
      `dshshare: path is ${totalBytes} bytes, which exceeds the ustar limit of ` +
        `${MAX_ARCHIVE_PATH_BYTES} bytes (100-byte name + 155-byte prefix): ${archivePath}`
    );
  }

  for (let i = archivePath.length - 1; i > 0; i--) {
    if (archivePath[i] !== '/') continue;
    const prefix = archivePath.slice(0, i);
    const name = archivePath.slice(i + 1);
    const nameBytes = byteLength(name);
    const prefixBytes = byteLength(prefix);
    if (nameBytes === 0 || nameBytes > NAME_FIELD_SIZE) continue;
    if (prefixBytes === 0 || prefixBytes > PREFIX_FIELD_SIZE) continue;
    return { name, prefix };
  }

  throw new Error(
    `dshshare: cannot encode path in ustar name/prefix fields ` +
      `(no valid '/' split, or a single segment is too long): ${archivePath}`
  );
}

function buildHeader(archivePath, { size, typeflag, mode }) {
  const { name, prefix } = splitUstarName(archivePath);
  const buf = Buffer.alloc(BLOCK_SIZE);

  writeStringField(buf, 0, NAME_FIELD_SIZE, name); // name
  writeOctalField(buf, 100, 8, mode); // mode
  writeOctalField(buf, 108, 8, 0); // uid  = 0 (deterministic)
  writeOctalField(buf, 116, 8, 0); // gid  = 0 (deterministic)
  writeOctalField(buf, 124, 12, size); // size
  writeOctalField(buf, 136, 12, 0); // mtime = 0 (deterministic)

  buf.fill(0x20, 148, 156); // checksum placeholder: 8 spaces
  buf.write(typeflag, 156, 1, 'ascii'); // typeflag
  // linkname (157..257): all NUL, already zeroed
  buf.write('ustar', 257, 5, 'ascii'); // magic "ustar"
  buf[262] = 0;
  buf.write('00', 263, 2, 'ascii'); // version
  // uname/gname (265..297, 297..329): all NUL = "", already zeroed
  writeOctalField(buf, 329, 8, 0); // devmajor
  writeOctalField(buf, 337, 8, 0); // devminor
  writeStringField(buf, 345, PREFIX_FIELD_SIZE, prefix); // prefix

  let checksum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) checksum += buf[i];
  buf.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;

  return buf;
}

function padToBlock(length) {
  return (BLOCK_SIZE - (length % BLOCK_SIZE)) % BLOCK_SIZE;
}

/**
 * gzipSync at level 9, then normalize the 10-byte gzip header.
 *
 * zlib bakes a platform-specific "OS" byte (and could in principle differ in
 * MTIME) into the header, which would break the "byte-identical on macOS and
 * Windows" requirement even though the deflate stream itself is identical.
 * MTIME, XFL and OS are informational, so pinning them is safe for every
 * reader. We only touch the header when FLG == 0 (no optional fields), which
 * is what zlib.gzipSync always emits.
 */
function gzipDeterministic(raw) {
  const gz = zlib.gzipSync(raw, { level: 9 });
  if (gz.length >= 10 && gz[3] === 0) {
    gz.writeUInt32LE(0, 4); // MTIME = 0
    gz[8] = 0x02; // XFL = 2 (maximum compression, matches level 9)
    gz[9] = GZIP_OS_UNKNOWN; // OS = 255 (unknown), platform independent
  }
  return gz;
}

// ---------------------------------------------------------------------------
// packDirectory
// ---------------------------------------------------------------------------

/**
 * Pack a directory into a deterministic gzipped POSIX ustar Buffer.
 *
 * Every member is emitted under a leading `prefix/` directory (default
 * `"package"`), exactly like `npm pack`. This is NOT cosmetic: npm and pnpm
 * strip the first path segment of every member on install, so an archive
 * without the wrapper installs flattened — `lib/index.js` becomes `index.js`
 * and the plugin cannot load. `prefix: null` disables the wrapper and produces
 * a raw (non-installable) archive.
 *
 * @param {string} srcDir
 * @param {{ name?: string, version?: string, exclude?: string[], prefix?: string|null }} [options]
 *   `name`/`version` are accepted for contract signature compatibility; they
 *   are not embedded in the archive (callers name the file with
 *   `tarballFileName`). `prefix` is the npm-style root directory inside the
 *   archive (default `"package"`).
 * @returns {Buffer}
 */
export function packDirectory(srcDir, options = {}) {
  if (typeof srcDir !== 'string' || srcDir === '') {
    throw new TypeError('packDirectory: srcDir must be a non-empty string');
  }
  const opts = options === undefined || options === null ? {} : options;
  if (!isPlainObject(opts)) {
    throw new TypeError('packDirectory: options must be an object');
  }
  const exclude = opts.exclude === undefined ? [] : opts.exclude;
  if (!Array.isArray(exclude)) {
    throw new TypeError('packDirectory: `exclude` must be an array of strings');
  }

  // npm-style root directory. `null` (or an empty string) means "no wrapper".
  const rawPrefix = opts.prefix === undefined ? DEFAULT_ARCHIVE_PREFIX : opts.prefix;
  let archivePrefix = '';
  if (rawPrefix !== null && rawPrefix !== undefined && rawPrefix !== '') {
    if (typeof rawPrefix !== 'string') {
      throw new TypeError('packDirectory: `prefix` must be a string or null');
    }
    // Validate like any other member path: it becomes the first component of
    // every entry, and npm will strip exactly this segment.
    const normalized = rawPrefix.replace(/\/+$/, '');
    assertSafeMemberPath(normalized, 'prefix option');
    for (const segment of normalized.split('/')) {
      if (segment === '' || segment === '.') {
        throw new Error(`packDirectory: invalid prefix ${JSON.stringify(rawPrefix)}: empty path segment`);
      }
    }
    archivePrefix = normalized;
  }

  const rootAbs = path.resolve(srcDir);
  let rootStat;
  try {
    rootStat = fs.statSync(rootAbs);
  } catch (err) {
    throw new Error(`dshshare: cannot pack ${rootAbs}: ${err.message}`, { cause: err });
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`dshshare: cannot pack ${rootAbs}: not a directory`);
  }

  const entries = collectEntries(rootAbs, exclude, opts.skipLinks);
  entries.sort((a, b) => {
    const ap = a.kind === 'dir' ? a.relPath + '/' : a.relPath;
    const bp = b.kind === 'dir' ? b.relPath + '/' : b.relPath;
    return compareBytes(ap, bp);
  });

  const pieces = [];

  // Emit the wrapper directory itself (e.g. "package/") so the archive starts
  // with a directory entry, like npm's own tarballs.
  if (archivePrefix !== '') {
    pieces.push(buildHeader(archivePrefix + '/', { size: 0, typeflag: '5', mode: MODE_DIR }));
  }

  for (const entry of entries) {
    if (entry.kind === 'dir') {
      assertSafeMemberPath(entry.relPath, 'source tree');
      const archivePath = (archivePrefix ? archivePrefix + '/' : '') + entry.relPath + '/';
      pieces.push(buildHeader(archivePath, { size: 0, typeflag: '5', mode: MODE_DIR }));
      continue;
    }

    assertSafeMemberPath(entry.relPath, 'source tree');
    let data;
    try {
      data = fs.readFileSync(entry.absPath);
    } catch (err) {
      throw new Error(`dshshare: cannot read ${entry.absPath}: ${err.message}`, { cause: err });
    }
    if (data.length > MAX_FILE_SIZE) {
      throw new Error(
        `dshshare: file is too large for a ustar archive ` +
          `(${data.length} bytes > ${MAX_FILE_SIZE} bytes = 8 GiB - 1): ${entry.relPath}`
      );
    }
    const archivePath = (archivePrefix ? archivePrefix + '/' : '') + entry.relPath;
    pieces.push(buildHeader(archivePath, { size: data.length, typeflag: '0', mode: MODE_FILE }));
    pieces.push(data);
    const padding = padToBlock(data.length);
    if (padding) pieces.push(Buffer.alloc(padding));
  }

  // End-of-archive: two 512-byte zero blocks.
  pieces.push(Buffer.alloc(BLOCK_SIZE * 2));

  return gzipDeterministic(Buffer.concat(pieces));
}

// ---------------------------------------------------------------------------
// sha256hex / tarballFileName
// ---------------------------------------------------------------------------

/**
 * Lowercase hex sha256 of a Buffer/Uint8Array (a string is hashed as UTF-8).
 * @param {Buffer|Uint8Array|string} buf
 * @returns {string} 64 lowercase hex characters
 */
export function sha256hex(buf) {
  let data;
  if (typeof buf === 'string') data = Buffer.from(buf, 'utf8');
  else data = toBuffer(buf);
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Name of the tarball inside the vendor dir: `<name>-<version>.tgz`.
 * Path separators (scoped package names such as `@scope/pkg`) and trailing
 * dots/spaces (invalid on Windows) are normalized away so the result is always
 * a safe single file name. A missing version falls back to `0.0.0`.
 *
 * @param {string} name
 * @param {string} [version]
 * @returns {string}
 */
export function tarballFileName(name, version) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('tarballFileName: name must be a non-empty string');
  }
  const rawVersion = version === undefined || version === null || version === '' ? '0.0.0' : String(version);

  const sanitizePart = (value) =>
    value
      .replace(/[\\/\u0000-\u001f\u007f]+/g, '-')
      .replace(/[. ]+$/, '')
      .trim();

  const cleanName = sanitizePart(name);
  const cleanVersion = sanitizePart(rawVersion);
  if (!cleanName) throw new Error(`tarballFileName: name is not a usable file name: ${name}`);
  if (!cleanVersion) throw new Error(`tarballFileName: version is not a usable file name: ${rawVersion}`);

  return `${cleanName}-${cleanVersion}.tgz`;
}

// ---------------------------------------------------------------------------
// unpackTarball
// ---------------------------------------------------------------------------

function isZeroBlock(block) {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

/** Read a NUL-terminated string field (UTF-8). */
function readStringField(buf, offset, size) {
  const slice = buf.subarray(offset, offset + size);
  const nul = slice.indexOf(0);
  const end = nul === -1 ? slice.length : nul;
  return slice.toString('utf8', 0, end);
}

/**
 * Read a numeric field. Supports the classic octal encoding and GNU base-256
 * (high bit set) as a defensive measure for foreign archives.
 */
function readNumericField(buf, offset, size) {
  if (buf[offset] & 0x80) {
    let value = buf[offset] & 0x7f;
    for (let i = 1; i < size; i++) value = value * 256 + buf[offset + i];
    if (!Number.isSafeInteger(value)) {
      throw new Error('dshshare: archive contains a numeric field too large to represent');
    }
    return value;
  }
  const text = readStringField(buf, offset, size).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`dshshare: malformed octal field in tar header: ${JSON.stringify(text)}`);
  }
  return parseInt(text, 8);
}

/**
 * Normalize an archive member name into a safe archive-relative POSIX path.
 * Throws on absolute paths, drive letters, backslashes, NUL bytes and `..`
 * segments.
 */
function sanitizeMemberPath(rawName) {
  if (typeof rawName !== 'string') {
    throw new Error('dshshare: archive member name is not a string');
  }
  if (rawName.includes('\0')) {
    throw new Error('dshshare: archive member name contains a NUL byte');
  }
  if (rawName.includes('\\')) {
    throw new Error(`dshshare: refusing archive member with a backslash: ${JSON.stringify(rawName)}`);
  }
  if (rawName.startsWith('/')) {
    throw new Error(`dshshare: refusing absolute archive member path: ${JSON.stringify(rawName)}`);
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new Error(`dshshare: refusing drive-letter archive member path: ${JSON.stringify(rawName)}`);
  }

  const segments = [];
  for (const segment of rawName.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`dshshare: refusing archive member with a '..' segment: ${JSON.stringify(rawName)}`);
    }
    segments.push(segment);
  }
  return segments.join('/');
}

/** Create `destAbs/<relDir>` (posix-style relDir), refusing to traverse symlinks. */
function ensureDirectory(destAbs, relDir) {
  let current = destAbs;
  for (const part of relDir === '' ? [] : relDir.split('/')) {
    current = path.join(current, part);
    let stat = null;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new Error(`dshshare: refusing to extract through an existing symlink: ${current}`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`dshshare: refusing to extract: ${current} exists and is not a directory`);
      }
      continue;
    }
    fs.mkdirSync(current, { mode: MODE_DIR });
  }
}

/**
 * Extract a gzipped (or raw) POSIX ustar buffer into `destDir`.
 *
 * npm/pnpm tarballs wrap everything in a top-level directory (`package/`) and
 * pnpm strips exactly that segment on install. By default the npm conventional
 * wrapper is stripped, so `unpackTarball(packDirectory(dir))` reproduces `dir`
 * and `bundle.mjs` gets the plugin root rather than `<destDir>/package`.
 * Pass `{ stripPrefix: null }` to extract verbatim, or a different string to
 * strip a differently-named wrapper. The wrapper is only stripped when the
 * archive actually contains it as a directory entry and every member lives
 * under it.
 *
 * Extraction happens in two passes: the entire archive is parsed and validated
 * BEFORE anything is written, so a hostile or truncated archive cannot leave a
 * half-written destination behind.
 *
 * Defensive by construction: member names are sanitized, absolute paths and
 * `..` segments are rejected, every target is re-checked against `destDir`,
 * pre-existing symlinks are never followed, and pax/GNU metadata headers are
 * ignored. Regular files and directories are supported; other member types
 * (symlink/hardlink/device/fifo) are skipped.
 *
 * @param {Buffer|Uint8Array} buffer gzipped ustar archive
 * @param {string} destDir destination directory (created if missing)
 * @param {{ stripPrefix?: string|null }} [options]
 * @returns {string[]} extracted paths relative to destDir (directories end with '/')
 */
export function unpackTarball(buffer, destDir, options = {}) {
  if (typeof destDir !== 'string' || destDir === '') {
    throw new TypeError('unpackTarball: destDir must be a non-empty string');
  }
  if (options === null || typeof options !== 'object') {
    throw new TypeError('unpackTarball: options must be an object');
  }
  const input = toBuffer(buffer);
  const raw =
    input.length >= 2 && input[0] === 0x1f && input[1] === 0x8b ? zlib.gunzipSync(input, { maxOutputLength: options.maxOutputLength }) : input;
  if (raw.length < BLOCK_SIZE) {
    throw new Error('dshshare: not a tar archive (shorter than one 512-byte block)');
  }

  // ---- pass 1: parse and validate everything, write nothing -----------------
  const members = [];
  let offset = 0;
  let zeroRun = 0;
  let sawEndOfArchive = false;

  while (offset + BLOCK_SIZE <= raw.length) {
    const block = raw.subarray(offset, offset + BLOCK_SIZE);
    if (isZeroBlock(block)) {
      zeroRun++;
      offset += BLOCK_SIZE;
      if (zeroRun >= 2) {
        sawEndOfArchive = true; // end-of-archive marker
        break;
      }
      continue;
    }
    zeroRun = 0;

    const magic = block.toString('latin1', 257, 263);
    if (!magic.startsWith('ustar')) {
      throw new Error(`dshshare: not a ustar archive (bad magic at byte offset ${offset})`);
    }

    const storedName = readStringField(block, 0, NAME_FIELD_SIZE);
    const prefix = readStringField(block, 345, PREFIX_FIELD_SIZE);
    const size = readNumericField(block, 124, 12);
    const typeflag = String.fromCharCode(block[156]);
    const dataStart = offset + BLOCK_SIZE;
    const dataEnd = dataStart + size;
    if (dataEnd > raw.length) {
      throw new Error(
        `dshshare: truncated tar archive: member needs ${size} bytes at offset ${dataStart}, ` +
          `only ${raw.length - dataStart} remain`
      );
    }

    const isMetadata = typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || typeflag === 'K';
    const isDirectory = typeflag === '5';
    const isRegularFile = typeflag === '0' || typeflag === '\0' || typeflag === '7';

    if (!isMetadata && (isDirectory || isRegularFile)) {
      const memberPath = sanitizeMemberPath(prefix ? `${prefix}/${storedName}` : storedName);
      if (isRegularFile && memberPath === '') {
        throw new Error('dshshare: archive member has an empty path');
      }
      members.push({
        path: memberPath,
        isDirectory,
        data: raw.subarray(dataStart, dataEnd),
        rawName: prefix ? `${prefix}/${storedName}` : storedName,
      });
    }
    // Unsupported member types (symlink/hardlink/device/fifo) and metadata are
    // skipped entirely.

    offset = dataStart + size + padToBlock(size);
  }

  if (!sawEndOfArchive) {
    throw new Error(
      'dshshare: truncated tar archive: no end-of-archive marker (two 512-byte zero blocks) found'
    );
  }

  // ---- wrapper detection: strip the npm-style root directory ---------------
  // npm/pnpm tarballs wrap everything in a single top-level directory (npm uses
  // "package") and pnpm strips exactly that segment on install. We strip it
  // back off so `unpackTarball(packDirectory(dir))` reproduces `dir` and
  // callers get the plugin root, not `<destDir>/package`.
  //
  // This is deliberately NOT a "any single top-level directory" heuristic: a
  // plain tree that happens to have one top-level folder would be silently
  // unwrapped, which is how you corrupt someone's plugin directory. We only
  // strip the npm conventional name by default; callers may override with
  // `stripPrefix` (or disable it with `stripPrefix: null`).
  const stripOption = options.stripPrefix === undefined ? DEFAULT_ARCHIVE_PREFIX : options.stripPrefix;
  let stripPrefix = '';
  if (typeof stripOption === 'string' && stripOption !== '') {
    const candidate = stripOption.replace(/\/+$/, '');
    assertSafeMemberPath(candidate, 'stripPrefix option');
    const candidatePrefix = candidate + '/';
    const wrapperDirRecorded = members.some((m) => m.isDirectory && m.path === candidate);
    const allUnderWrapper =
      members.length > 0 &&
      members.every((m) => m.path === candidate || m.path.startsWith(candidatePrefix));
    if (wrapperDirRecorded && allUnderWrapper) stripPrefix = candidatePrefix;
  } else if (stripOption !== null && stripOption !== undefined && typeof stripOption !== 'string') {
    throw new TypeError('unpackTarball: `stripPrefix` must be a string or null');
  }

  // ---- pass 2: write -------------------------------------------------------
  const destAbs = path.resolve(destDir);
  fs.mkdirSync(destAbs, { recursive: true, mode: MODE_DIR });

  const written = [];
  for (const member of members) {
    let memberPath = member.path;
    if (stripPrefix !== '') {
      if (memberPath === stripPrefix.slice(0, -1)) {
        continue; // the wrapper directory entry itself ("package")
      }
      if (!memberPath.startsWith(stripPrefix)) {
        throw new Error(`dshshare: archive is not uniformly wrapped under ${stripPrefix}`);
      }
      memberPath = memberPath.slice(stripPrefix.length);
      if (memberPath === '') continue;
    }

    const target = path.resolve(destAbs, memberPath);
    if (target !== destAbs && !target.startsWith(destAbs + path.sep)) {
      throw new Error(`dshshare: refusing archive member outside the destination: ${member.rawName}`);
    }

    if (member.isDirectory) {
      if (memberPath === '') continue; // archive-root entry ("./"), dest already exists
      if (target !== destAbs) ensureDirectory(destAbs, memberPath);
      written.push(memberPath + '/');
      continue;
    }

    const slash = memberPath.lastIndexOf('/');
    ensureDirectory(destAbs, slash === -1 ? '' : memberPath.slice(0, slash));

    let existing = null;
    try {
      existing = fs.lstatSync(target);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (existing) {
      if (existing.isSymbolicLink()) fs.unlinkSync(target);
      else if (existing.isDirectory()) {
        throw new Error(`dshshare: refusing to overwrite a directory with a file: ${target}`);
      }
    }
    fs.writeFileSync(target, member.data, { mode: MODE_FILE });
    written.push(memberPath);
  }

  // Report which layout was seen. The return value stays an array (the
  // contract signature), carrying the detected prefix as a non-enumerable
  // property so existing callers keep working and nothing is silently lost.
  Object.defineProperty(written, 'stripPrefix', {
    value: stripPrefix === '' ? null : stripPrefix.slice(0, -1),
    enumerable: false,
    writable: false,
  });
  return written;
}

// ---------------------------------------------------------------------------
// runPnpmInstall
// ---------------------------------------------------------------------------

const PNPM_INSTALL_ARGS = ['install', '--config.confirmModulesPurge=false'];
const PNPM_PROBE_TIMEOUT_MS = 15_000;
const PNPM_TAIL_LINES = 30;
const IS_WINDOWS = process.platform === 'win32';

function environmentError(message, code, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.exitCode = 2; // "environment error" per docs/CONTRACT.md
  Object.assign(err, details);
  return err;
}

function isCmdShim(file) {
  return /\.(cmd|bat)$/i.test(file);
}

function isNodeScript(file) {
  return /\.(cjs|mjs)$/i.test(file);
}

/**
 * Resolve an explicit `pnpmPath` option.
 * - a node script (.cjs/.mjs) is run as `node <path>`
 * - a `.cmd`/`.bat` shim on Windows needs `shell: true`
 * - anything else is spawned directly
 * A value containing a path separator must exist; a bare command name is left
 * to PATH resolution (and probed later).
 */
function resolveExplicitPnpm(pnpmPath) {
  const value = String(pnpmPath);
  const looksLikePath = path.isAbsolute(value) || /[\\/]/.test(value);
  const absolute = path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);

  if (looksLikePath) {
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw environmentError(
        `dshshare: pnpm was not found at the requested path: ${absolute}\n` +
          'Check the --pnpm/pnpmPath value (it must point at a pnpm executable or a pnpm.cjs/pnpm.mjs file).',
        'DSHSHARE_BAD_PNPM_PATH',
        { pnpmPath: absolute }
      );
    }
    if (stat.isDirectory()) {
      throw environmentError(
        `dshshare: the requested pnpmPath is a directory, not a pnpm executable: ${absolute}`,
        'DSHSHARE_BAD_PNPM_PATH',
        { pnpmPath: absolute }
      );
    }
    if (isNodeScript(absolute)) {
      return { kind: 'node-script', file: process.execPath, args: [absolute], shell: false, label: `node ${absolute}` };
    }
    if (IS_WINDOWS && isCmdShim(absolute)) {
      return { kind: 'cmd-shim', file: absolute, args: [], shell: true, label: absolute };
    }
    return { kind: 'binary', file: absolute, args: [], shell: false, label: absolute };
  }

  if (isNodeScript(value)) {
    return { kind: 'node-script', file: process.execPath, args: [value], shell: false, label: `node ${value}` };
  }
  if (IS_WINDOWS && isCmdShim(value)) {
    return { kind: 'cmd-shim', file: value, args: [], shell: true, label: value };
  }
  return { kind: 'binary', file: value, args: [], shell: false, label: value };
}

/** Find `<dshHome>/dsh-runtimes/<runtime>/dependencies/pnpm/bin/pnpm.cjs`. */
function findBundledPnpm(dshHome) {
  const home = dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const homeAbs = path.resolve(String(home));
  const runtimesDir = path.join(homeAbs, 'dsh-runtimes');

  let dirents;
  try {
    dirents = fs.readdirSync(runtimesDir, { withFileTypes: true });
  } catch {
    return {
      candidate: null,
      attempted: `bundled DSH runtime: no runtimes directory at ${runtimesDir}`,
    };
  }

  const runtimeNames = dirents
    .filter((dirent) => dirent.isDirectory() || dirent.isSymbolicLink())
    .map((dirent) => dirent.name)
    .sort(compareBytes);

  for (const runtimeName of runtimeNames) {
    const candidate = path.join(runtimesDir, runtimeName, 'dependencies', 'pnpm', 'bin', 'pnpm.cjs');
    try {
      if (fs.statSync(candidate).isFile()) {
        return {
          candidate: {
            kind: 'node-script',
            file: process.execPath,
            args: [candidate],
            shell: false,
            label: `bundled pnpm (${candidate})`,
          },
          attempted: null,
        };
      }
    } catch {
      // keep looking
    }
  }

  return {
    candidate: null,
    attempted: `bundled DSH runtime: no pnpm.cjs under ${runtimesDir}/*/dependencies/pnpm/bin/`,
  };
}

/** Probe `pnpm --version` on PATH. Never throws; returns a located spec or null. */
function probePnpmOnPath() {
  const command = IS_WINDOWS ? 'pnpm.cmd' : 'pnpm';
  let result;
  try {
    result = spawnSync(command, ['--version'], {
      shell: IS_WINDOWS, // only the Windows .cmd shim needs a shell
      encoding: 'utf8',
      timeout: PNPM_PROBE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return { located: null, attempted: `pnpm on PATH: probe failed (${err.message})` };
  }
  if (result.error) {
    return { located: null, attempted: `pnpm on PATH: probe failed (${result.error.message})` };
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr || '').trim().split('\n').slice(-1)[0] || '';
    return {
      located: null,
      attempted: `pnpm on PATH: \`pnpm --version\` exited ${result.status}${stderr ? ` (${stderr})` : ''}`,
    };
  }
  return {
    located: {
      kind: IS_WINDOWS ? 'cmd-shim' : 'binary',
      file: command,
      args: [],
      shell: IS_WINDOWS,
      label: `pnpm on PATH (${command})`,
    },
    attempted: null,
  };
}

function noPnpmError(attempts) {
  return environmentError(
    [
      'dshshare: could not find pnpm.',
      '',
      'Tried:',
      ...attempts.map((attempt) => `  - ${attempt}`),
      '',
      'Fix it in one of these ways:',
      '  * enable or install pnpm: `corepack enable pnpm`, or `npm install -g pnpm`',
      '  * pass an explicit path: --pnpm <path> (or the `pnpmPath` option)',
      '  * point DSH_HOME at a DSH install that bundles a runtime, i.e. a file at',
      '    <DSH_HOME>/dsh-runtimes/*/dependencies/pnpm/bin/pnpm.cjs',
    ].join('\n'),
    'DSHSHARE_PNPM_MISSING',
    { attempts }
  );
}

/** Quote a single argv element for a Windows `cmd /c` command line. */
function quoteForShell(value) {
  const str = String(value);
  if (!/[\s"&|<>^]/.test(str)) return str;
  return '"' + str.replace(/"/g, '') + '"';
}

function buildSpawn(spec) {
  const args = [...spec.args, ...PNPM_INSTALL_ARGS, '--ignore-scripts', '--no-frozen-lockfile'];
  if (spec.shell) {
    // Node deprecates passing args together with shell: true, so build one
    // command line. Our args are fixed and safe; only the binary path is
    // user-controlled and it is quoted.
    const commandLine = [spec.file, ...args].map(quoteForShell).join(' ');
    return { command: commandLine, args: [], shell: true };
  }
  return { command: spec.file, args, shell: false };
}

function runPnpmInstallProcess(located, cwd, onLog) {
  return new Promise((resolve, reject) => {
    const { command, args, shell } = buildSpawn(located);
    let settled = false;
    let output = '';
    let pendingLine = '';
    const recentLines = [];

    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const emitLine = (line) => {
      recentLines.push(line);
      if (recentLines.length > 500) recentLines.shift();
      if (!onLog) return;
      try {
        onLog(line);
      } catch {
        // A misbehaving log callback must never break the install.
      }
    };
    const consume = (chunk) => {
      const text = chunk.toString('utf8');
      output += text;
      pendingLine += text;
      let newlineIndex;
      while ((newlineIndex = pendingLine.indexOf('\n')) !== -1) {
        emitLine(pendingLine.slice(0, newlineIndex).replace(/\r$/, ''));
        pendingLine = pendingLine.slice(newlineIndex + 1);
      }
      // Guard against a single unbounded line (e.g. a huge progress bar).
      if (pendingLine.length > 64 * 1024) {
        emitLine(pendingLine.replace(/\r$/, ''));
        pendingLine = '';
      }
    };

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        shell,
        env: { ...process.env, ...located.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      settleReject(
        environmentError(
          `dshshare: failed to start pnpm (${located.label}): ${err.message}`,
          'DSHSHARE_PNPM_FAILED',
          { output: '', status: null }
        )
      );
      return;
    }

    child.stdout.on('data', consume);
    child.stderr.on('data', consume);

    child.on('error', (err) => {
      settleReject(
        environmentError(
          `dshshare: failed to start pnpm (${located.label}): ${err.message}` +
            (err.code === 'ENOENT'
              ? '\nThe pnpm executable does not exist or is not executable. Pass --pnpm <path> or install pnpm.'
              : ''),
          err.code === 'ENOENT' ? 'DSHSHARE_PNPM_MISSING' : 'DSHSHARE_PNPM_FAILED',
          { output, status: null, cause: err }
        )
      );
    });

    child.on('close', (code, signal) => {
      if (pendingLine !== '') {
        emitLine(pendingLine.replace(/\r$/, ''));
        pendingLine = '';
      }
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve({ code: 0, output });
        return;
      }
      const tail = recentLines.slice(-PNPM_TAIL_LINES);
      const reason = code === null ? `killed by signal ${signal}` : `exit code ${code}`;
      const err = environmentError(
        `dshshare: \`pnpm install\` failed (${reason}) in ${cwd}` +
          (tail.length
            ? `\nLast ${tail.length} output lines:\n${tail.join('\n')}`
            : '\n(pnpm produced no output)'),
        'DSHSHARE_PNPM_FAILED',
        { output, status: code, signal, tail, cwd }
      );
      reject(err);
    });
  });
}

/**
 * Locate pnpm and run `pnpm install --config.confirmModulesPurge=false` in
 * `profileDir`.
 *
 * Lookup order (per docs/CONTRACT.md):
 *   1. explicit `pnpmPath` (a `.cjs`/`.mjs` file is run with `process.execPath`)
 *   2. bundled DSH runtime: <dshHome>/dsh-runtimes/<runtime>/dependencies/pnpm/bin/pnpm.cjs
 *   3. `pnpm` on PATH (probed with `pnpm --version`)
 *
 * Output is streamed line by line through the optional `onLog(line)` callback,
 * captured in full, and also returned. On a non-zero exit the promise rejects
 * with the last ~30 output lines in the message and on `err.tail`.
 *
 * @param {string} profileDir
 * @param {{ dshHome?: string, pnpmPath?: string, onLog?: (line: string) => void }} [options]
 * @returns {Promise<{ code: number, output: string }>}
 */
export async function runPnpmInstall(profileDir, options = {}) {
  if (typeof profileDir !== 'string' || profileDir === '') {
    throw new TypeError('runPnpmInstall: profileDir must be a non-empty string');
  }
  const opts = options === undefined || options === null ? {} : options;
  if (!isPlainObject(opts)) {
    throw new TypeError('runPnpmInstall: options must be an object');
  }
  const { dshHome, pnpmPath, onLog, packageManager } = opts;
  if (packageManager) {
    const { command, args, env } = packageManager;
    return runPnpmInstallProcess({ file: command, args, env, shell: false, label: 'DSH pnpm' }, profileDir, onLog);
  }
  if (onLog !== undefined && onLog !== null && typeof onLog !== 'function') {
    throw new TypeError('runPnpmInstall: `onLog` must be a function');
  }

  const cwd = path.resolve(profileDir);
  let stat;
  try {
    stat = fs.statSync(cwd);
  } catch (err) {
    throw environmentError(
      `dshshare: profile directory not found: ${cwd}`,
      'DSHSHARE_BAD_PROFILE_DIR',
      { cause: err }
    );
  }
  if (!stat.isDirectory()) {
    throw environmentError(`dshshare: profile path is not a directory: ${cwd}`, 'DSHSHARE_BAD_PROFILE_DIR');
  }

  const attempts = [];
  let located = null;

  if (pnpmPath !== undefined && pnpmPath !== null && String(pnpmPath).trim() !== '') {
    located = resolveExplicitPnpm(pnpmPath); // throws a clear error if the path is bogus
  }

  if (!located) {
    const bundled = findBundledPnpm(dshHome);
    if (bundled.candidate) located = bundled.candidate;
    else if (bundled.attempted) attempts.push(bundled.attempted);
  }

  if (!located) {
    const onPath = probePnpmOnPath();
    if (onPath.located) located = onPath.located;
    else if (onPath.attempted) attempts.push(onPath.attempted);
  }

  if (!located) throw noPnpmError(attempts);

  return runPnpmInstallProcess(located, cwd, onLog);
}
