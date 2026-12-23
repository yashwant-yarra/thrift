// The status line under Claude Code's prompt, the limits log it keeps, and the savings report.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, LIMITS, appendCsv, readCsv, readSavings } from './store.mjs';

const WEEK = 7 * 86400;
const paint = (code, s) => `\x1b[${code}m${s}\x1b[0m`;
const heat = (v, warn, bad, s) => (v >= bad ? paint(31, s) : v >= warn ? paint(33, s) : paint(32, s));

/** 1.0 = the weekly limit lasts exactly until reset. Null during the first half day, when the figure is meaningless. */
export function pace(usedPercent, resetsAt, now = Date.now() / 1000) {
  const gone = 1 - (resetsAt - now) / WEEK;
  if (!(gone > 0.07) || gone > 1) return null;
  return usedPercent / 100 / gone;
}

export function statusLine(i, now = new Date()) {
  const five = i.rate_limits?.five_hour;
  const week = i.rate_limits?.seven_day;
  const ctx = i.context_window?.total_input_tokens || 0;
  const parts = [];
  if (five) {
    const at = new Date(five.resets_at * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    parts.push(heat(five.used_percentage, 60, 85, `5h ${Math.round(five.used_percentage)}%`) + ` resets ${at}`);
  }
  if (week) {
    const p = pace(week.used_percentage, week.resets_at, now.getTime() / 1000);
    const day = new Date(week.resets_at * 1000).toLocaleDateString('en-GB', { weekday: 'short' });
    const label = `week ${Math.round(week.used_percentage)}%`;
    parts.push(p === null ? `${label} resets ${day}` : heat(p, 1.05, 1.3, `${label} pace ${p.toFixed(1)}`) + ` resets ${day}`);
  }
  if (ctx) parts.push(heat(ctx, 100000, 180000, `context ${Math.round(ctx / 1000)}k`) + (ctx >= 180000 ? ' /clear or /compact' : ''));
  if (five || week) recordLimits(i, five, week, ctx, now);
  return parts.join('  |  ') || 'thrift: limits appear after the first reply';
}

/** Adds a row only when a percentage moves, so the log stays small. */
function recordLimits(i, five, week, ctx, now) {
  const a = Math.round(five?.used_percentage ?? -1);
  const b = Math.round(week?.used_percentage ?? -1);
  const last = path.join(HOME, 'limits.last');
  const key = `${a}/${b}`;
  try { if (fs.readFileSync(last, 'utf8') === key) return; } catch { /* first row */ }
  appendCsv(LIMITS, ['time', 'five_hour_percent', 'week_percent', 'model', 'context_tokens', 'project'], [now.toISOString(), a < 0 ? '' : a, b < 0 ? '' : b, i.model?.id, ctx, path.basename(i.workspace?.project_dir || i.cwd || '')]);
  fs.writeFileSync(last, key);
}

export function report(days = 7, now = Date.now()) {
  const since = now - days * 86400e3;
  const recent = (rows) => rows.filter((r) => Date.parse(r.time) >= since);
  const n = (x) => Math.round(x).toLocaleString('en-GB');
  const out = [`Last ${days} days`, ''];

  const saved = recent(readSavings());
  if (!saved.length) out.push('No savings recorded yet.');
  else {
    const sum = (rows, k) => rows.reduce((t, r) => t + Number(r[k] || 0), 0);
    const before = sum(saved, 'chars_before');
    const after = sum(saved, 'chars_after');
    out.push(`Kept out of context: ${n(before - after)} of ${n(before)} characters (${Math.round((1 - after / before) * 100)}%), roughly ${n((before - after) / 4)} tokens, across ${saved.length} commands and reads.`);
    out.push('That counts each output once. Each one would also have been re-read on every later request in its session.', '');
    const by = {};
    for (const r of saved) (by[`${r.tool}: ${r.command}`] ||= []).push(r);
    out.push('Biggest savers:');
    for (const [k, rows] of Object.entries(by).sort((a, b) => sum(b[1], 'chars_before') - sum(b[1], 'chars_after') - sum(a[1], 'chars_before') + sum(a[1], 'chars_after')).slice(0, 8)) out.push(`  ${n(sum(rows, 'chars_before') - sum(rows, 'chars_after')).padStart(12)} characters  ${rows.length} x  ${k}`);
  }

  const lim = recent(readCsv(LIMITS));
  if (lim.length) {
    out.push('', 'Claude limits, highest seen each day:');
    const byDay = {};
    for (const r of lim) { const d = (byDay[r.time.slice(0, 10)] ||= { f: 0, w: 0 }); d.f = Math.max(d.f, +r.five_hour_percent || 0); d.w = Math.max(d.w, +r.week_percent || 0); }
    for (const [d, v] of Object.entries(byDay)) out.push(`  ${d}   5-hour ${String(v.f).padStart(3)}%   week ${String(v.w).padStart(3)}%`);
  }
  return out.join('\n');
}
