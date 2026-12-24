// Files thrift keeps on this machine: config, full command outputs, savings and limit logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const HOME = process.env.THRIFT_HOME || path.join(os.homedir(), '.thrift');
export const RAW = path.join(HOME, 'raw');
export const STATE = path.join(HOME, 'state');
export const SAVINGS = path.join(HOME, 'savings.csv');
export const LIMITS = path.join(HOME, 'limits.csv');
export const APP = path.join(HOME, 'app');

/** Forward slashes work in Git Bash, PowerShell, cmd and node alike; backslashes do not. */
export const slashed = (p) => p.replace(/\\/g, '/');

export const DEFAULT_CONFIG = {
  minChars: 3000, //      output shorter than this is never touched
  buildCap: 9500, //      most characters of build/test output the agent sees (Claude Code cuts failures at 10,000)
  otherCap: 16000, //     same, for commands thrift does not recognise
  wrap: true, //          Claude Code only: also trim failed builds and tests (needs to wrap the command)
  staleMinutes: 60, //    Claude Code only: pause before resending a big session idle this long. 0 = off
  staleTokens: 60000, //  ... and holding at least this many tokens
  keepRawHours: 48, //    how long full outputs stay on disk
};

const NUMERIC_KEYS = ['minChars', 'buildCap', 'otherCap', 'staleMinutes', 'staleTokens', 'keepRawHours'];
const toNumber = (v) => (typeof v === 'string' && v.trim() ? Number(v) : v);

export function config() {
  let raw = {};
  try { raw = JSON.parse(readText(path.join(HOME, 'config.json'))); } catch { return { ...DEFAULT_CONFIG }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_CONFIG };
  const out = { ...DEFAULT_CONFIG };
  for (const k of NUMERIC_KEYS) {
    if (!(k in raw)) continue;
    const n = toNumber(raw[k]);
    if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
  }
  if ('wrap' in raw) out.wrap = Boolean(raw.wrap);
  return out;
}

/** Reads UTF-8 and drops the byte-order mark that Windows PowerShell likes to add. */
export const readText = (file) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');

// Accept the original six-character suffix as well, so existing logs still expire.
const RAW_NAME = /^\d{8}-\d{6}-(?:[a-z0-9]{6}|[a-f0-9]{12})\.log$/;
export const newRawPath = () => {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return path.join(RAW, `${stamp}-${randomBytes(6).toString('hex')}.log`);
};

/** The pre-approved show command only handles regular, single-link log files directly inside RAW (which may itself be a link). */
export function checkedRawPath(file) {
  if (typeof file !== 'string' || !file) throw new Error('Expected a Thrift raw log');
  const resolved = path.resolve(file);
  const real = (dir) => { try { return fs.realpathSync(dir); } catch { return null; } };
  const raw = real(RAW);
  if (raw && real(path.dirname(resolved)) === raw && RAW_NAME.test(path.basename(resolved))) {
    const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!st || (st.isFile() && st.nlink <= 1)) return resolved;
  }
  throw new Error('Expected a Thrift raw log');
}

// Codex's sandbox may only allow writes to the temp folder, so logs fall back to a per-user directory inside it.
export const TMP = path.join(os.tmpdir(), process.getuid ? `thrift-${process.getuid()}` : 'thrift');
const isOwnDir = (dir, useLstat) => {
  const st = (useLstat ? fs.lstatSync : fs.statSync)(dir);
  return st.isDirectory() && (!useLstat || !process.getuid || st.uid === process.getuid());
};
const ensureSafeTmp = () => {
  fs.mkdirSync(TMP, { recursive: true, mode: 0o700 });
  if (!isOwnDir(TMP, true)) throw new Error('Unsafe temp directory');
};
const orTemp = (file, write) => {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); write(file); return file; } catch { /* try temp fallback */ }
  try { ensureSafeTmp(); const f = path.join(TMP, path.basename(file)); write(f); return f; } catch { return null; }
};

/** @returns {string|null} where the full output went, or null if nowhere is writable */
export const saveRaw = (text, file = newRawPath()) => orTemp(file, (f) => fs.writeFileSync(f, text, { mode: 0o600 }));

/** Never follows linked files or removes unrelated ones. TMP may live under a shared folder, so refuse symlinks and foreign ownership. */
function cleanDirectory(dir, cutoff, matches) {
  let names;
  try {
    if (!isOwnDir(dir, dir === TMP)) return;
    names = fs.readdirSync(dir);
  } catch { return; }
  for (const n of names) {
    if (!matches(n)) continue;
    const f = path.join(dir, n);
    try {
      const st = fs.lstatSync(f);
      if (process.getuid && st.uid !== process.getuid()) continue;
      if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(f);
    } catch { /* gone or read-only */ }
  }
}

const MIN_KEEP_HOURS = 1; // a quiet build may not touch its log for a while, and another build must not delete it
export function sweep(hours, now = Date.now()) {
  const given = toNumber(hours);
  const keep = typeof given === 'number' && Number.isFinite(given) ? given : DEFAULT_CONFIG.keepRawHours;
  if (keep < 0) return;
  const cutoff = now - Math.max(keep, MIN_KEEP_HOURS) * 3600e3;
  for (const dir of [RAW, TMP]) cleanDirectory(dir, cutoff, (n) => RAW_NAME.test(n));
  cleanDirectory(STATE, cutoff, (n) => /^[\w-]+\.txt$/.test(n));
}

export function purgeTemp() {
  cleanDirectory(TMP, Infinity, (n) => RAW_NAME.test(n) || n === path.basename(SAVINGS));
  try { if (!fs.readdirSync(TMP).length) fs.rmdirSync(TMP); } catch { /* non-empty or gone */ }
}

const cell = (v) => { const s = String(v ?? '').replace(/[\r\n]+/g, ' '); return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function appendCsv(file, header, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, header.join(',') + '\n', { mode: 0o600 });
  fs.appendFileSync(file, row.map(cell).join(',') + '\n');
}

export function readCsv(file) {
  let text;
  try { text = readText(file); } catch { return []; }
  const [head, ...rows] = text.split('\n').filter(Boolean).map((l) => (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')));
  return rows.map((r) => Object.fromEntries((head || []).map((h, i) => [h, r[i] ?? ''])));
}

export const logSaving = (tool, command, before, after, now = new Date()) =>
  orTemp(SAVINGS, (f) => appendCsv(f, ['time', 'tool', 'command', 'chars_before', 'chars_after'], [now.toISOString(), tool, String(command).slice(0, 80), before, after]));
export const readSavings = () => {
  const rows = readCsv(SAVINGS);
  try {
    const tmpSavings = path.join(TMP, path.basename(SAVINGS));
    if (isOwnDir(TMP, true)) {
      const st = fs.lstatSync(tmpSavings);
      if (st.isFile() && (!process.getuid || st.uid === process.getuid())) rows.push(...readCsv(tmpSavings));
    }
  } catch { /* no fallback savings file */ }
  return rows;
};
