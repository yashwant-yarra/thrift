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

export function config() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(readText(path.join(HOME, 'config.json'))) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

/** Reads UTF-8 and drops the byte-order mark that Windows PowerShell likes to add. */
export const readText = (file) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');

// Accept the original six-character suffix as well, so existing logs still expire.
const rawName = /^\d{8}-\d{6}-(?:[a-z0-9]{6}|[a-f0-9]{12})\.log$/;
export const newRawPath = () => {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return path.join(RAW, `${stamp}-${randomBytes(6).toString('hex')}.log`);
};

/** The pre-approved show command only handles regular log files directly inside RAW, which may itself be a link to a bigger disk. */
export function checkedRawPath(file) {
  const resolved = path.resolve(file);
  const real = (dir) => { try { return fs.realpathSync(dir); } catch { return null; } };
  const raw = real(RAW);
  if (raw && real(path.dirname(resolved)) === raw && rawName.test(path.basename(resolved))) {
    const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!st || (st.isFile() && st.nlink === 1)) return resolved;
  }
  throw new Error('Expected a Thrift raw log');
}

const uid = process.getuid?.(); // undefined on Windows, which keeps the profile and temp folder private by itself
const mine = (st) => uid === undefined || st.uid === uid;
const openToOthers = (st) => uid !== undefined && (st.mode & 0o077) !== 0;

/** Creates RAW and closes it to other users: full logs may hold secrets, and the shell creates them with ordinary permissions. */
export function prepareRaw() {
  fs.mkdirSync(RAW, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(RAW);
  // A link leads to a folder that may hold other things too, so its permissions are left alone.
  if (st.isDirectory() && openToOthers(st)) try { fs.chmodSync(RAW, 0o700); } catch { /* not ours to change */ }
}

// Codex's sandbox may only allow writes to the temp folder, so logs fall back to it.
const TMP = path.join(os.tmpdir(), uid === undefined ? 'thrift' : `thrift-${uid}`);
const TEMPS = [...new Set([TMP, path.join(os.tmpdir(), 'thrift')])]; // earlier versions used one name for everybody
/** Other users can write to the system temp folder too, so refuse a link or a folder that is not ours alone. */
function prepareTemp() {
  fs.mkdirSync(TMP, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(TMP);
  if (!st.isDirectory() || !mine(st) || openToOthers(st)) throw new Error(`${TMP} is not a private folder`);
}
const orTemp = (file, prepare, write) => {
  for (const [f, ready] of [[file, prepare], [path.join(TMP, path.basename(file)), prepareTemp]]) {
    try { ready(); write(f); return f; } catch { /* try the next place */ }
  }
  return null;
};

/** @returns {string|null} where the full output went, or null if nowhere is writable */
export const saveRaw = (text) => orTemp(newRawPath(), prepareRaw, (f) => fs.writeFileSync(f, text, { mode: 0o600 }));

/** Never follows linked files or removes unrelated ones. The temp folder may be shared, so a link is not accepted in its place either. */
function cleanDirectory(dir, cutoff, matches) {
  let names;
  try {
    if (!(TEMPS.includes(dir) ? fs.lstatSync : fs.statSync)(dir).isDirectory()) return;
    names = fs.readdirSync(dir);
  } catch { return; }
  for (const n of names) {
    if (!matches(n)) continue;
    const f = path.join(dir, n);
    try {
      const st = fs.lstatSync(f);
      if (st.isFile() && mine(st) && st.mtimeMs < cutoff) fs.unlinkSync(f);
    } catch { /* gone or read-only */ }
  }
}

const MIN_KEEP_HOURS = 1; // a quiet build may not touch its log for a while, and another build must not delete it
export function sweep(hours, now = Date.now()) {
  const given = typeof hours === 'string' && hours.trim() ? Number(hours) : hours; // "48" in config.json means 48
  const keep = Number.isFinite(given) ? given : DEFAULT_CONFIG.keepRawHours;
  if (keep < 0) return;
  const cutoff = now - Math.max(keep, MIN_KEEP_HOURS) * 3600e3;
  for (const dir of [RAW, ...TEMPS]) cleanDirectory(dir, cutoff, (n) => rawName.test(n));
  cleanDirectory(STATE, cutoff, (n) => /^[\w-]+\.txt$/.test(n));
}

export function purgeTemp() {
  for (const dir of TEMPS) cleanDirectory(dir, Infinity, (n) => rawName.test(n) || n === path.basename(SAVINGS));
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
  orTemp(SAVINGS, () => {}, (f) => appendCsv(f, ['time', 'tool', 'command', 'chars_before', 'chars_after'], [now.toISOString(), tool, String(command).slice(0, 80), before, after]));
const ownFile = (f) => { try { const st = fs.lstatSync(f); return st.isFile() && mine(st); } catch { return false; } };
export const readSavings = () => [SAVINGS, ...TEMPS.map((dir) => path.join(dir, path.basename(SAVINGS))).filter(ownFile)].flatMap((f) => readCsv(f));
