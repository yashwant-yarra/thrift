// Runs the exact command lines thrift produces in the shells the tools really use: Git Bash for Claude Code,
// PowerShell for Codex on Windows, bash elsewhere. Paths contain a space on purpose, as Windows user names often do.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const win = process.platform === 'win32';
const cli = fileURLToPath(new URL('../thrift.mjs', import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'Some User '));
const web = path.join(home, 'web');
fs.mkdirSync(path.join(home, '.claude'));
fs.mkdirSync(path.join(home, '.codex'));
fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
fs.mkdirSync(web);
fs.writeFileSync(path.join(web, 'package.json'), JSON.stringify({ name: 'web', version: '1.0.0', scripts: { test: 'node noisy.cjs 1', build: 'node noisy.cjs 0' } }));
fs.writeFileSync(path.join(web, 'noisy.cjs'), `for (let i = 0; i < 900; i++) console.log('checking set ' + i);
if (process.argv[2] === '1') { console.error('AssertionError: expected 2 to be 3'); console.error('    at total (src/cart.ts:12:5)'); }
process.exitCode = Number(process.argv[2]);`);

const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, NO_COLOR: '1' };
for (const k of ['THRIFT_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'NODE_TEST_CONTEXT']) delete env[k];
const go = (cmd, args, input) => spawnSync(cmd, args, { cwd: web, env, input, encoding: 'utf8' });
assert.equal(go(process.execPath, [cli, 'install']).status, 0);

const bash = win ? [path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'), ['-c']] : ['bash', ['-c']];
const codexShell = win ? ['powershell.exe', ['-NoProfile', '-Command']] : bash;
const agShell = win ? ['cmd.exe', ['/d', '/s', '/c']] : bash;
const inShell = ([exe, args], line) => go(exe, [...args, line]);

/** Runs the installed hook through a shell, exactly as its settings entry says, and returns the rewritten command. */
function rewritten(tool, file, command) {
  const s = JSON.parse(fs.readFileSync(path.join(home, file), 'utf8'));
  const line = tool === 'antigravity' ? s.thrift.PreToolUse[0].hooks[0].command : s.hooks.PreToolUse[0].hooks[0].command;
  const [exe, args] = tool === 'claude' ? bash : tool === 'codex' ? codexShell : agShell;
  const payload = tool === 'antigravity'
    ? { hookEventName: 'PreToolUse', cwd: web, toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: web } } }
    : { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: web, permission_mode: 'default', tool_input: { command } };
  const r = go(exe, [...args, line], JSON.stringify(payload));
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  return tool === 'antigravity' ? parsed.overwrite.CommandLine : parsed.hookSpecificOutput.updatedInput.command;
}

for (const [tool, file, shell] of [['claude', '.claude/settings.json', bash], ['codex', '.codex/hooks.json', codexShell], ['antigravity', '.gemini/config/hooks.json', agShell]]) {
  test(`${tool}: a failing run stays failed, keeps its error and is trimmed`, () => {
    const r = inShell(shell, rewritten(tool, file, 'npm test'));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    for (const s of ['AssertionError: expected 2 to be 3', 'src/cart.ts:12:5', '[thrift] shortened']) assert.ok(r.stdout.includes(s), `missing "${s}" in:\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.length < 1500, `${r.stdout.length} characters`);
    const full = /Full output: (.+\.log)/.exec(r.stdout)[1];
    assert.match(fs.readFileSync(full, 'utf8'), /checking set 899/, 'the full output is where the footer says');
  });
  test(`${tool}: a passing run stays passed`, () => {
    const r = inShell(shell, rewritten(tool, file, 'npm run build'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.includes('[thrift] shortened') && !r.stdout.includes('checking set 500'));
  });
}
test('the status line command runs in the shell Claude Code uses', () => {
  const s = JSON.parse(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf8'));
  const [exe, args] = bash;
  const r = go(exe, [...args, s.statusLine.command], JSON.stringify({ rate_limits: { five_hour: { used_percentage: 40, resets_at: Date.now() / 1000 + 900 } } }));
  assert.match(r.stdout, /5h 40%/, r.stderr);
});
