// Adds thrift to each tool's own settings file, and takes out exactly what it added.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP, HOME, RAW, purgeTemp, readText, slashed } from './store.mjs';
import { self } from './hooks.mjs';

const SRC = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MANIFEST = path.join(HOME, 'installed.json');
const AUTO_COMPACT = 200000;

export const places = (env = process.env, home = os.homedir()) => ({
  claude: path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json'),
  codex: path.join(env.CODEX_HOME || path.join(home, '.codex'), 'hooks.json'),
  antigravity: path.join(home, '.gemini', 'config', 'hooks.json'),
});
const present = { claude: (f) => path.dirname(f), codex: (f) => path.dirname(f), antigravity: (f) => path.dirname(path.dirname(f)) };

const readJson = (file) => {
  if (!fs.existsSync(file)) return {};
  const text = readText(file);
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON, so I left it alone (${e.message}). Fix it and run install again.`); }
};
const isOurs = (h) => typeof h?.command === 'string' && h.command.includes('thrift.mjs"');
const hook = (tool) => ({ type: 'command', command: `${self()} hook ${tool}`, timeout: 15 });

export const claudeRules = () => [`Bash(${self()} show *)`, `Edit(${ruleHome()}/**)`, `Read(${ruleHome()}/**)`];
export const ruleHome = (rawPath = RAW, homeDir = os.homedir()) => {
  const raw = slashed(rawPath);
  const home = slashed(homeDir);
  return raw.startsWith(home + '/') ? `~${raw.slice(home.length)}` : `//${raw.replace(/^\//, '')}`;
};

function addGroup(hooks, event, matcher, handler) {
  const groups = (hooks[event] ||= []);
  if (!Array.isArray(groups)) throw new Error(`hooks.${event} has an unexpected shape`);
  if (groups.some((g) => g.hooks?.some(isOurs))) return;
  groups.push(matcher ? { matcher, hooks: [handler] } : { hooks: [handler] });
}
function dropGroups(hooks) {
  for (const [event, groups] of Object.entries(hooks || {})) {
    if (!Array.isArray(groups)) continue;
    const left = groups.map((g) => (g.hooks ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h)) } : g)).filter((g) => !g.hooks || g.hooks.length);
    if (left.length) hooks[event] = left; else delete hooks[event];
  }
}

const add = {
  claude(s, note) {
    s.hooks ||= {};
    addGroup(s.hooks, 'PreToolUse', 'Bash|Read', hook('claude'));
    addGroup(s.hooks, 'PostToolUse', 'Bash|PowerShell', hook('claude'));
    addGroup(s.hooks, 'UserPromptSubmit', '', hook('claude'));
    const allow = ((s.permissions ||= {}).allow ||= []);
    for (const r of claudeRules()) if (!allow.includes(r)) allow.push(r);
    if (!s.statusLine) s.statusLine = { type: 'command', command: `${self()} status` };
    else if (!isOurs(s.statusLine)) note.push('You already have a status line, so I kept yours. Limits will not be logged.');
    if (s.autoCompactWindow === undefined) { s.autoCompactWindow = AUTO_COMPACT; note.autoCompact = true; }
    else if (s.autoCompactWindow !== AUTO_COMPACT) note.push(`autoCompactWindow is already ${s.autoCompactWindow}, so I kept it.`);
  },
  codex(s) { addGroup((s.hooks ||= {}), 'PreToolUse', '^Bash$', hook('codex')); },
  antigravity(s) { s.thrift = { PreToolUse: [{ matcher: 'run_command|view_file', hooks: [hook('antigravity')] }] }; },
};
const remove = {
  claude(s, was) {
    dropGroups(s.hooks);
    if (s.hooks && !Object.keys(s.hooks).length) delete s.hooks;
    if (s.permissions?.allow) {
      const drop = new Set([...claudeRules(), ...(was?.rules || [])]);
      s.permissions.allow = s.permissions.allow.filter((r) => !drop.has(r) && !/^Bash\(node "[^"]*\/thrift\.mjs" show \*\)$/.test(r));
      if (!s.permissions.allow.length) delete s.permissions.allow;
      if (!Object.keys(s.permissions).length) delete s.permissions;
    }
    if (isOurs(s.statusLine)) delete s.statusLine;
    if (was?.autoCompact && s.autoCompactWindow === AUTO_COMPACT) delete s.autoCompactWindow;
  },
  codex(s) { dropGroups(s.hooks); if (s.hooks && !Object.keys(s.hooks).length) delete s.hooks; },
  antigravity(s) { delete s.thrift; },
};

const load = () => { try { return JSON.parse(readText(MANIFEST)); } catch { return {}; } };
const saveJson = (file, value) => {
  const tmp = `${file}.thrift-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
};

export function install({ only = [], dryRun = false } = {}, log = console.log) {
  const where = places();
  const unknown = only.filter((t) => !Object.hasOwn(where, t));
  if (unknown.length) throw new Error(`Unknown tool: ${unknown.join(', ')}. Expected claude, codex or antigravity.`);
  const tools = Object.keys(where).filter((t) => (only.length ? only.includes(t) : fs.existsSync(present[t](where[t]))));
  if (!tools.length) { log('No Claude Code, Codex or Antigravity settings folder found. Name one to force it, e.g. install claude'); return 1; }

  // Work everything out before writing anything, so a broken settings file stops the whole install.
  const plans = tools.map((t) => {
    const file = where[t];
    const before = readJson(file);
    const after = structuredClone(before);
    const note = [];
    add[t](after, note);
    return { t, file, before, after, note, changed: JSON.stringify(before) !== JSON.stringify(after) };
  });
  if (dryRun) {
    for (const p of plans) log(`${p.t}: ${p.file}\n${p.changed ? JSON.stringify(p.after, null, 2) : '  already installed'}\n`);
    log('Dry run: nothing was changed.');
    return 0;
  }

  if (path.resolve(SRC) !== path.resolve(APP)) {
    fs.mkdirSync(APP, { recursive: true });
    for (const n of ['thrift.mjs', 'lib', 'package.json']) fs.cpSync(path.join(SRC, n), path.join(APP, n), { recursive: true, force: true });
    const srcLib = new Set(fs.readdirSync(path.join(SRC, 'lib')));
    for (const n of fs.readdirSync(path.join(APP, 'lib'))) if (!srcLib.has(n)) fs.rmSync(path.join(APP, 'lib', n), { recursive: true, force: true });
  }
  fs.mkdirSync(RAW, { recursive: true });
  const man = load();
  for (const p of plans) {
    fs.mkdirSync(path.dirname(p.file), { recursive: true });
    if (p.changed && fs.existsSync(p.file)) {
      const keep = path.join(HOME, 'backup');
      fs.mkdirSync(keep, { recursive: true });
      fs.copyFileSync(p.file, path.join(keep, `${p.t}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
    }
    if (p.changed) saveJson(p.file, p.after);
    man[p.file] = {
      tool: p.t,
      autoCompact: p.note.autoCompact || man[p.file]?.autoCompact || false,
      ...(p.t === 'claude' ? { rules: claudeRules() } : man[p.file]?.rules ? { rules: man[p.file].rules } : {}),
    };
    log(`${p.t}: ${p.changed ? 'installed' : 'already installed'} (${p.file})`);
    for (const n of p.note) log(`  ${n}`);
  }
  saveJson(MANIFEST, man);
  if (tools.includes('codex')) log('\nCodex only runs hooks you have approved: start codex, type /hooks, and trust the thrift entry.');
  log('\nRestart any open sessions. Undo at any time with: ' + `${self()} uninstall`);
  return 0;
}

export function uninstall({ purge = false } = {}, log = console.log) {
  const man = load();
  for (const [file, was] of Object.entries(man)) {
    if (!fs.existsSync(file)) continue;
    const s = readJson(file);
    remove[was.tool](s, was);
    if (Object.keys(s).length) saveJson(file, s); else fs.rmSync(file);
    log(`${was.tool}: removed (${file})`);
  }
  fs.rmSync(MANIFEST, { force: true });
  if (purge) {
    purgeTemp();
    fs.rmSync(HOME, { recursive: true, force: true });
    log(`Deleted ${HOME}`);
  } else log(`Your logs and backups are still in ${HOME}. Add --purge to delete them too.`);
  return 0;
}
