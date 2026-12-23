// One small adapter per tool. Each takes the tool's hook input and returns the JSON to print, or null for "carry on".
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { trim, footer, isGenerated, isBulkyData, isNoisy, classify, generatedReads } from './trim.mjs';
import { APP, STATE, RAW, config, newRawPath, checkedRawPath, prepareRaw, saveRaw, logSaving, readText, slashed, sweep } from './store.mjs';

export const self = () => `node "${slashed(path.join(APP, 'thrift.mjs'))}"`;

// What Claude Code would have shown by itself (measured on 2.1.357): failures cut to about 10,000 characters,
// successes over 30,000 reduced to a 2 KB preview. Savings are counted against that, not against the raw output.
const claudeShows = (chars, ok) => (ok ? (chars > 30000 ? 2235 : chars) : Math.min(chars, 10039));
/** A build that passed needs far less space than one that failed. */
const capFor = (cfg, chars, ok) => (ok ? { ...cfg, buildCap: Math.min(cfg.buildCap, chars > 30000 ? 1800 : 5000) } : cfg);

const sizeIn = (cwd) => (f) => { try { return fs.statSync(path.resolve(cwd || '.', f.replace(/^["']|["']$/g, ''))).size; } catch { return 0; } };

/** Trims, stores the full text, logs the saving. Returns the replacement text or null. */
function shorten(tool, command, text, cfg, cwd) {
  const r = trim(command, text, { ...cfg, sizeOf: sizeIn(cwd) });
  if (!r) return null;
  sweep(cfg.keepRawHours);
  const file = saveRaw(text);
  const out = `${r.text}\n${footer(r, file && slashed(file))}`;
  if (out.length >= text.length) return null;
  logSaving(tool, command, text.length, out.length);
  return out;
}

// ---------- Claude Code ----------

export function claude(i, cfg = config(), env = process.env) {
  switch (i.hook_event_name) {
    case 'PreToolUse':
      if (i.tool_name === 'Read') return guardRead(i);
      if (i.tool_name === 'Bash' && cfg.wrap) return wrapNoisy(i, cfg);
      return null;
    case 'PostToolUse': return trimClaudeOutput(i, cfg);
    case 'UserPromptSubmit': return guardStale(i, cfg, env);
    default: return null;
  }
}

/** Claude Code reads whole files of any size (a 228 KB lockfile arrived in full), so ask for a slice instead. */
function guardRead(i) {
  const { file_path: f, offset, limit, pages } = i.tool_input || {};
  if (offset || limit || pages) return null;
  const why = isGenerated(f) ? [20000, 'a generated file'] : isBulkyData(f) ? [60000, 'a data file'] : null;
  if (!why) return null;
  let size = 0;
  try { size = fs.statSync(path.resolve(i.cwd || '.', f)).size; } catch { return null; }
  if (size < why[0]) return null;
  const name = path.basename(slashed(f));
  logSaving('claude', `Read ${name}`, size, 200);
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `${name} is ${why[1]} of ${Math.round(size / 1000).toLocaleString('en-GB')} KB. Search it with Grep for the entry you need, or call Read again with offset and limit.` } };
}

/**
 * Claude Code lets a hook shorten successful output but not failed output, and failures are the long ones.
 * So a plain build or test command is sent to a file and shown trimmed, keeping its pass/fail status:
 *   mvn test > "raw" 2>&1 && thrift show "raw" ok || thrift show "raw" fail
 * Claude Code still checks its permission rules against the original command inside.
 */
export function wrapCommand(command, mode, rawFile) {
  const c = plainBuild(command, mode === 'bypassPermissions'); // `cd x && build > file` would otherwise trigger an approval prompt
  if (!c) return null;
  const f = `"${slashed(rawFile)}"`;
  return `${c} > ${f} 2>&1 && ${self()} show ${f} ok || ${self()} show ${f} fail`;
}

/** The command, tidied, if it is one plain build or test command with no pipes, redirects or substitutions. */
function plainBuild(command, allowChain = false) {
  const c = String(command || '').trim().replace(/\s+2>&1$/, '');
  if (/&&/.test(c) && !allowChain) return null;
  if (/[|;<>`$(){}\n\r]|(^|[^&])&([^&]|$)/.test(c)) return null;
  const tail = c.split('&&').pop().trim(); // only this part is captured, so whatever ran before it prints in full
  if (classify(tail) !== 'build') return null;
  const last = tail.match(/"[^"]*"|\S+/g) || [];
  const words = last.filter((w) => !ENV.test(w)).map((w, n) => (n ? w : w.replace(/"/g, '').replace(/\\/g, '/').split('/').pop().replace(/\.(cmd|exe|bat|sh)$/i, '')));
  return isNoisy(words) ? c : null;
}
const ENV = /^[A-Za-z_]\w*=\S*$/;

function wrapNoisy(i, cfg) {
  if (i.tool_input?.run_in_background) return null;
  const command = wrapCommand(i.tool_input?.command, i.permission_mode, newRawPath());
  if (!command) return null;
  sweep(cfg.keepRawHours);
  prepareRaw();
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...i.tool_input, command } } };
}

/** The `show` half of the wrapper. Returns the text to print; the caller sets the exit status. */
export function show(file, ok, cfg = config()) {
  file = checkedRawPath(file);
  let text = '';
  try { text = readText(file); } catch { return ok ? '' : 'The command failed before it produced any output.'; }
  const r = trim('mvn', text, capFor(cfg, text.length, ok)); // the wrapper only ever runs known build tools, so any of them will do as the name
  const out = r && `${r.text}\n${footer(r, slashed(file))}`;
  if (!out || out.length >= text.length) {
    try { fs.unlinkSync(file); } catch { /* harmless */ }
    return text.trimEnd();
  }
  try { fs.chmodSync(file, 0o600); } catch { /* harmless */ } // for a linked raw folder, whose own permissions are left alone
  logSaving('claude', ok ? 'build or test (passed)' : 'build or test (failed)', claudeShows(text.length, ok), out.length);
  return out;
}

const wrappedFile = (command) => { const m = / > "([^"]+\.log)" 2>&1 && node /.exec(command || ''); return m && m[1].startsWith(slashed(RAW)) ? m[1] : null; };

function trimClaudeOutput(i, cfg) {
  const r = i.tool_response;
  if (!r || typeof r !== 'object' || r.isImage || r.interrupted || typeof r.stdout !== 'string') return null;
  const live = r.backgroundTaskId && wrappedFile(i.tool_input?.command);
  if (live) return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `While it runs, this command's live output is in ${live}, not in the file named above.` } };
  if (r.persistedOutputPath || r.backgroundTaskId) return null; // Claude Code has already swapped it for a short preview
  const text = r.stderr ? `${r.stdout}\n${r.stderr}` : r.stdout;
  const out = shorten('claude', i.tool_input?.command, text, capFor(cfg, text.length, true), i.cwd);
  return out && { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...r, stdout: out, stderr: '' } } };
}

/** Size and age of the conversation, read from the end of Claude Code's own transcript. */
export function sessionLoad(transcript) {
  const size = fs.statSync(transcript).size;
  const len = Math.min(size, 2_000_000);
  const fd = fs.openSync(transcript, 'r');
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, size - len);
  fs.closeSync(fd);
  const lines = buf.toString('utf8').split('\n');
  for (let n = lines.length - 1; n >= 0; n--) {
    let e;
    try { e = JSON.parse(lines[n]); } catch { continue; }
    if (e.isSidechain) continue;
    if (e.subtype === 'compact_boundary' || e.isCompactSummary) return null; // just compacted, so it is small again
    const u = e.type === 'assistant' && e.message?.usage;
    if (u) return { tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0), at: Date.parse(e.timestamp), interactive: !/^sdk/.test(e.entrypoint || '') };
  }
  return null;
}

const span = (ms) => { const m = Math.round(ms / 60000); return m < 120 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`; };

/** Pauses once before resending a large conversation whose cache has expired. Sending again goes straight through. */
function guardStale(i, cfg, env, now = Date.now()) {
  if (!cfg.staleMinutes || /^\s*\//.test(i.prompt || '')) return null;
  let load;
  try { load = sessionLoad(i.transcript_path); } catch { return null; }
  if (!load || !(load.interactive || env.THRIFT_TEST_INTERACTIVE)) return null;
  const idle = now - load.at;
  if (!(idle > cfg.staleMinutes * 60000) || load.tokens < cfg.staleTokens) return null;
  const mark = path.join(STATE, `${String(i.session_id).replace(/[^\w-]/g, '')}.txt`);
  try { if (fs.readFileSync(mark, 'utf8') === String(load.at)) return null; } catch { /* first time */ }
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(mark, String(load.at));
  return {
    decision: 'block',
    reason: `thrift: paused, nothing was sent. This session has been idle for ${span(idle)} and holds about ${Math.round(load.tokens / 1000)}k tokens. Its cache has expired, so the next message pays to re-read all of it.\n  New task?  Run /clear, then send your message.\n  Same task? Send the message again and it goes through.`,
  };
}

// ---------- Codex ----------

/**
 * Codex's documented way to replace a result makes GPT-6's script tool report "Script failed" even for a passing build,
 * so a plain build or test command is run through `thrift run` instead, which prints it trimmed and keeps its exit code.
 */
export function codex(i, cfg = config(), win = process.platform === 'win32') {
  if (i.hook_event_name !== 'PreToolUse') return null;
  const command = i.tool_input?.command;
  const allow = (c) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...i.tool_input, command: c } } });
  const sizeOf = sizeIn(i.cwd);
  const [gen, size] = generatedReads(command).map((f) => [f, sizeOf(f)]).find(([, n]) => n >= 20000) || [];
  if (gen) {
    logSaving('codex', command, Math.min(size, CODEX_SHOWS), 200);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `${path.basename(gen)} is a generated file of ${Math.round(size / 1000)} KB. Search it for the entry you need instead of printing it.` } };
  }
  const c = cfg.wrap && plainBuild(command, true);
  if (!c || (win && /['%^!]/.test(c))) return null; // cmd.exe reads these differently
  const [, before, env, rest] = /^(.*&&\s*)?((?:[A-Za-z_]\w*=\S*\s+)*)(.*)$/s.exec(c);
  return allow(`${before || ''}${env}${self()} run ${rest}`);
}
const CODEX_SHOWS = 40000; // its default budget is 10,000 tokens per output

/**
 * Runs a command, prints its output trimmed, and resolves to its exit code. The command writes straight to a file:
 * Codex's Linux sandbox blocks the sockets node would otherwise use as pipes, and npm's output would silently vanish.
 */
export function run(argv, cfg = config(), print = (s) => process.stdout.write(s)) {
  const win = process.platform === 'win32';
  sweep(cfg.keepRawHours);
  const file = saveRaw('');
  const fd = file ? fs.openSync(file, 'a') : 'inherit'; // nowhere to write: run it untrimmed
  const stdio = ['ignore', fd, fd];
  const quote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const child = win
    ? spawn([argv[0].replace(/\//g, '\\'), ...argv.slice(1)].map(quote).join(' '), { shell: true, stdio, windowsHide: true })
    : spawn(argv[0], argv.slice(1), { stdio });
  const slow = file && setTimeout(() => print(`[thrift] still running; live output: ${slashed(file)}\n`), 25000);
  for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => child.kill(s));
  return new Promise((resolve) => {
    const finish = (code, extra = '') => {
      clearTimeout(slow);
      if (!file) { if (extra) print(extra); return resolve(code); }
      fs.closeSync(fd);
      let text = extra;
      try { text = readText(file) + extra; } catch { text += `[thrift] this command's log was deleted while it ran, so its output is lost: ${slashed(file)}\n`; }
      const r = trim('mvn', text, capFor(cfg, 0, code === 0));
      const out = r && `${r.text}\n${footer(r, slashed(file))}`;
      if (out && out.length < text.length) { print(`${out}\n`); logSaving('codex', argv.join(' '), Math.min(text.length, CODEX_SHOWS), out.length); } else {
        print(text);
        try { fs.unlinkSync(file); } catch { /* harmless */ }
      }
      resolve(code);
    };
    child.once('error', (e) => finish(127, `${argv[0]}: ${e.code === 'ENOENT' ? 'command not found' : e.message}\n`));
    child.once('exit', (code, signal) => finish(code ?? (signal ? 143 : 1)));
  });
}

// ---------- Antigravity ----------

export function antigravity(i, cfg = config()) {
  const args = i.toolCall?.args || {};
  const command = args.CommandLine ?? args.commandLine ?? args.command ?? args.Command ?? Object.values(args).find((v) => typeof v === 'string');
  if (typeof i.result !== 'string' || typeof command !== 'string') return {};
  const out = shorten('antigravity', command, i.result, cfg, args.Cwd ?? args.cwd);
  return out ? { overwriteResult: out } : {};
}
