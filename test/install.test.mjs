import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../thrift.mjs', import.meta.url));
const profile = (files) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'thrift home '));
  for (const [f, v] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true }); fs.writeFileSync(path.join(home, f), v); }
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home };
  for (const k of ['THRIFT_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete env[k];
  return { home, run: (...a) => spawnSync(process.execPath, [cli, ...a], { env, encoding: 'utf8' }), read: (f) => fs.readFileSync(path.join(home, f), 'utf8'), env };
};
const S = '.claude/settings.json';
const mine = { model: 'opus', permissions: { allow: ['Bash(git status)'], deny: ['Read(./.env)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-hook' }] }] } };

test('install then uninstall leaves settings exactly as they were', () => {
  const p = profile({ [S]: JSON.stringify(mine), '.codex/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x"}]}]}}', '.gemini/config/hooks.json': '{"lint":{"enabled":false}}' });
  assert.equal(p.run('install').status, 0);
  const s = JSON.parse(p.read(S));
  assert.equal(s.hooks.PreToolUse.length, 2);
  assert.equal(s.autoCompactWindow, 200000);
  assert.ok(s.permissions.allow.includes('Edit(~/.thrift/raw/**)'));
  assert.deepEqual(s.permissions.deny, ['Read(./.env)']);
  assert.ok(JSON.parse(p.read('.codex/hooks.json')).hooks.PreToolUse);
  assert.ok(JSON.parse(p.read('.gemini/config/hooks.json')).thrift);
  p.run('install');
  assert.equal(p.read(S), JSON.stringify(s, null, 2) + '\n', 'installing twice changes nothing');
  assert.equal(p.run('uninstall').status, 0);
  assert.deepEqual(JSON.parse(p.read(S)), mine);
  assert.deepEqual(JSON.parse(p.read('.codex/hooks.json')), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } });
  assert.deepEqual(JSON.parse(p.read('.gemini/config/hooks.json')), { lint: { enabled: false } });
});
test('your own status line and compact size are kept', () => {
  const p = profile({ [S]: JSON.stringify({ statusLine: { type: 'command', command: 'mine' }, autoCompactWindow: 300000 }) });
  p.run('install');
  const s = JSON.parse(p.read(S));
  assert.equal(s.statusLine.command, 'mine');
  assert.equal(s.autoCompactWindow, 300000);
  p.run('uninstall');
  assert.equal(JSON.parse(p.read(S)).autoCompactWindow, 300000);
});
test('a broken settings file stops the install before anything is written', () => {
  const p = profile({ [S]: '{ "model": "opus", }', '.codex/config.toml': '' });
  const r = p.run('install');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(p.read(S), '{ "model": "opus", }');
  assert.ok(!fs.existsSync(path.join(p.home, '.codex/hooks.json')));
});
test('a PowerShell byte-order mark is tolerated; dry run writes nothing; no tools is reported', () => {
  const p = profile({ [S]: '\uFEFF{"model":"opus"}' });
  assert.match(p.run('install', '--dry-run').stdout, /Dry run/);
  assert.equal(p.read(S), '\uFEFF{"model":"opus"}');
  assert.equal(p.run('install').status, 0);
  assert.equal(JSON.parse(p.read(S)).model, 'opus');
  assert.equal(profile({}).run('install').status, 1);
});
test('the installed copy runs on its own, and a hook given nonsense stays silent', () => {
  const p = profile({ [S]: '{}' });
  p.run('install');
  const app = path.join(p.home, '.thrift/app/thrift.mjs');
  assert.equal(execFileSync(process.execPath, [app, 'hook', 'claude'], { env: p.env, input: 'not json', encoding: 'utf8' }), '');
  assert.match(p.read('.thrift/errors.log'), /hook claude/);
});

test('codex: temporary fallback logs expire and purge only removes Thrift outputs', () => {
  const p = profile({});
  const tmp = path.join(p.home, process.getuid ? `thrift-${process.getuid()}` : 'thrift');
  const older = path.join(p.home, 'thrift', '20200101-000000-abc123.log'); // where earlier versions put them
  const blocker = path.join(p.home, '.thrift');
  fs.writeFileSync(blocker, 'block writes to the normal log directory');
  fs.writeFileSync(path.join(p.home, 'noisy.cjs'), 'console.log("PASS sample\\n".repeat(500))');
  const run = () => p.run('run', process.execPath, path.join(p.home, 'noisy.cjs'));
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const old = path.join(tmp, fs.readdirSync(tmp).find((n) => n.endsWith('.log')));
  const unrelated = path.join(tmp, 'other.log');
  fs.writeFileSync(unrelated, 'keep');
  fs.utimesSync(old, 1, 1);
  fs.utimesSync(unrelated, 1, 1);
  fs.mkdirSync(path.dirname(older), { recursive: true });
  fs.writeFileSync(older, 'expired');
  fs.utimesSync(older, 1, 1);
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.ok(!fs.existsSync(old));
  assert.ok(!fs.existsSync(older));
  fs.writeFileSync(path.join(path.dirname(older), 'savings.csv'), 'time,tool,command,chars_before,chars_after\n', { flag: 'a' });
  assert.ok(fs.readdirSync(tmp).some((n) => /^\d.*\.log$/.test(n)));
  fs.unlinkSync(blocker);
  assert.equal(p.run('uninstall', '--purge').status, 0);
  assert.deepEqual(fs.readdirSync(tmp), ['other.log']);
  assert.ok(!fs.existsSync(path.join(path.dirname(older), 'savings.csv')));
});
