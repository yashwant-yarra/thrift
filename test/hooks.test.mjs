import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'thrift-test-'));
process.env.THRIFT_HOME = HOME;
process.env.TMPDIR = process.env.TEMP = process.env.TMP = HOME;
const { claude, codex, antigravity, wrapCommand, show, run, sessionLoad } = await import('../lib/hooks.mjs');
const { statusLine, pace, report } = await import('../lib/status.mjs');
const { DEFAULT_CONFIG: cfg, RAW, newRawPath, saveRaw, sweep } = await import('../lib/store.mjs');
const cli = fileURLToPath(new URL('../thrift.mjs', import.meta.url));
const mvn = fs.readFileSync(new URL('./samples/mvn-test-fail.txt', import.meta.url), 'utf8');
const out = (r) => r?.hookSpecificOutput;

test('claude: plain builds are wrapped, with Windows paths turned into forward slashes', () => {
  const w = wrapCommand('mvn test 2>&1', 'default', 'C:\\Users\\Yash W\\.thrift\\raw\\a.log');
  assert.match(w, /^mvn test > "C:\/Users\/Yash W\/\.thrift\/raw\/a\.log" 2>&1 && node ".*thrift\.mjs" show "C:\/.*a\.log" ok \|\| node ".*thrift\.mjs" show "C:\/.*a\.log" fail$/);
});
test('claude: anything not plainly a build is left alone', () => {
  for (const c of ['git status', 'mvn test | tail', 'mvn test; echo hi', 'npm test > a.txt', 'npm test &', 'npm test $(cat x)', 'echo `npm test`', 'cd web && npm test', 'npm ls', 'npm run build\nrm -rf x', 'rtk npm test', ''])
    assert.equal(wrapCommand(c, 'default', '/r/a.log'), null, c);
  assert.ok(wrapCommand('cd web && npm test', 'bypassPermissions', '/r/a.log'));
  assert.match(wrapCommand('git diff && npm test', 'bypassPermissions', '/r/a.log'), /^git diff && \{ npm test > "\/r\/a\.log" 2>&1; node ".*thrift\.mjs" show "\/r\/a\.log" \$\?; \}$/, 'only the build is captured and exit code preserved');
  assert.equal(wrapCommand('npm test && git diff', 'bypassPermissions', '/r/a.log'), null);
  assert.match(wrapCommand('NODE_OPTIONS="--max-old-space-size=4096 --no-warnings" npm test', 'default', '/r/a.log'), /^NODE_OPTIONS="--max-old-space-size=4096 --no-warnings" npm test > "\/r\/a\.log" 2>&1 && /);
  assert.match(wrapCommand('npx jest -t "a && pytest -k foo"', 'bypassPermissions', '/r/a.log'), /^\{ npx jest -t "a && pytest -k foo" > "\/r\/a\.log" 2>&1; node /);
  assert.equal(claude({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test', run_in_background: true } }, cfg), null);
});
test('claude: bypassPermissions preserves exact non-zero exit code and does not call show on pre-build failure', () => {
  const f = newRawPath();
  const rawCmd = wrapCommand('cd /no-such-dir-thrift-xyz && npm test', 'bypassPermissions', f);
  const cmdFail = rawCmd.replace(/node "[^"]*thrift\.mjs"/, `"${process.execPath}" "${cli}"`);
  const preFail = spawnSync('bash', ['-c', cmdFail], { encoding: 'utf8', env: { ...process.env, THRIFT_HOME: HOME } });
  assert.notEqual(preFail.status, 0);
  assert.doesNotMatch(preFail.stdout + preFail.stderr, /failed before it produced any output/);
  const log = saveRaw('line\n');
  const wrapped = wrapCommand('npm test', 'bypassPermissions', log)
    .replace(/node "[^"]*thrift\.mjs"/, `"${process.execPath}" "${cli}"`)
    .replace('npm test', `"${process.execPath}" -e "process.exit(2)"`);
  const res = spawnSync('bash', ['-c', wrapped], { encoding: 'utf8', env: { ...process.env, THRIFT_HOME: HOME } });
  assert.equal(res.status, 2, res.stdout + res.stderr);
});
test('claude: the rest of the tool input is passed through unchanged', () => {
  const r = out(claude({ hook_event_name: 'PreToolUse', tool_name: 'Bash', permission_mode: 'default', tool_input: { command: 'npm test', description: 'd', timeout: 9 } }, cfg));
  assert.equal(r.updatedInput.timeout, 9);
  assert.equal(r.permissionDecision, undefined, 'must not approve the command on the user\'s behalf');
});
test('show: short output is printed whole and its file removed; missing file is explained', () => {
  const f = saveRaw('BUILD SUCCESS\n');
  assert.equal(show(f, true, cfg), 'BUILD SUCCESS');
  assert.ok(!fs.existsSync(f));
  assert.match(show(f, false, cfg), /failed before/);
});
test('show: failed output is trimmed and points at the full file, which stays', () => {
  const f = saveRaw(mvn);
  const t = show(f, false, cfg);
  assert.ok(t.includes('BUILD FAILURE') && t.includes(f.replace(/\\/g, '/')));
  assert.equal(fs.readFileSync(f, 'utf8'), mvn);
});
test('show CLI refuses unrelated paths and files without printing or deleting them', () => {
  fs.mkdirSync(RAW, { recursive: true });
  for (const f of [path.join(HOME, path.basename(newRawPath())), path.join(RAW, 'notes.log')]) {
    fs.writeFileSync(f, 'unrelated content');
    const r = spawnSync(process.execPath, [cli, 'show', f, 'ok'], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout + r.stderr, /unrelated content/);
    assert.equal(fs.readFileSync(f, 'utf8'), 'unrelated content');
  }
});
test('show refuses symlinks and hardlinks even with a valid log name', () => {
  fs.mkdirSync(RAW, { recursive: true });
  if (process.platform !== 'win32') {
    const sym = newRawPath();
    fs.symlinkSync(cli, sym);
    assert.throws(() => show(sym, true, cfg));
    assert.ok(fs.lstatSync(sym).isSymbolicLink());
    fs.unlinkSync(sym);
  }
  const target = path.join(HOME, 'target.txt');
  const hard = newRawPath();
  fs.writeFileSync(target, 'secret data');
  fs.linkSync(target, hard);
  assert.throws(() => show(hard, true, cfg));
  assert.equal(fs.readFileSync(target, 'utf8'), 'secret data');
  fs.unlinkSync(hard);
});
test('show CLI: a raw folder that is a link to another disk works, and its logs still expire', () => {
  const home = fs.mkdtempSync(path.join(HOME, 'linked-'));
  const disk = fs.mkdtempSync(path.join(HOME, 'disk-'));
  fs.symlinkSync(disk, path.join(home, 'raw'), 'junction');
  const f = path.join(home, 'raw', path.basename(newRawPath()));
  const old = path.join(disk, path.basename(newRawPath()));
  const env = { ...process.env, THRIFT_HOME: home };
  fs.writeFileSync(f, 'all tests passed\n');
  const r = spawnSync(process.execPath, [cli, 'show', f, 'ok'], { encoding: 'utf8', env });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'all tests passed\n', '']);
  fs.writeFileSync(old, 'expired');
  fs.utimesSync(old, 1, 1);
  assert.equal(spawnSync(process.execPath, [cli, 'run', process.execPath, '-v'], { env }).status, 0);
  assert.equal(fs.existsSync(old), false);
});
test('show CLI: a fault inside thrift prints a valid raw log as it is and keeps exit status', () => {
  const log = 'checking the set\n'.repeat(400);
  const broken = 'data:text/javascript,String.prototype.matchAll=()=>{throw new Error("fault")}';
  for (const [status, code] of [['ok', 0], ['fail', 1], ['2', 2]]) {
    const r = spawnSync(process.execPath, ['--import', broken, cli, 'show', saveRaw(log), status], { encoding: 'utf8' });
    assert.equal(r.status, code, r.stderr);
    assert.equal(r.stdout.trimEnd(), log.trimEnd());
  }
});
test('sweep: a number in quotes counts, nonsense means the default, floor is 1h, negative keeps forever, unrelated files stay', () => {
  const aged = (hours) => { const f = saveRaw('x'); const t = Date.now() / 1000 - hours * 3600; fs.utimesSync(f, t, t); return f; };
  const survives = (setting, hours) => { const f = aged(hours); sweep(setting); return fs.existsSync(f); };
  assert.deepEqual([survives('2', 3), survives('2', 1.5)], [false, true]);
  for (const nonsense of ['soon', '', null, undefined, {}]) assert.deepEqual([survives(nonsense, 49), survives(nonsense, 47)], [false, true], String(nonsense));
  assert.deepEqual([survives(0, 1.1), survives(0, 0.9)], [false, true]);
  assert.equal(survives(-1, 1000), true);
  const unrelated = path.join(RAW, 'keep.log');
  fs.writeFileSync(unrelated, 'keep');
  fs.utimesSync(unrelated, 1, 1);
  sweep(1);
  assert.ok(fs.existsSync(unrelated));
});
test('claude: successful output is replaced in the shape Claude Code expects', () => {
  const r = out(claude({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cd a && mvn test' }, tool_response: { stdout: mvn, stderr: '', interrupted: false, isImage: false } }, cfg));
  assert.ok(r.updatedToolOutput.stdout.length < 6200);
  assert.deepEqual(Object.keys(r.updatedToolOutput), ['stdout', 'stderr', 'interrupted', 'isImage']);
});
test('claude: output it has already replaced with a preview is left alone', () => {
  assert.equal(claude({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: mvn, stderr: '', persistedOutputPath: '/x' } }, cfg), null);
});
test('claude: whole-file reads of lockfiles and big data are refused, slices and source files are not', () => {
  const big = (n) => { const f = path.join(HOME, n); fs.writeFileSync(f, 'x'.repeat(90000)); return f; };
  const read = (file_path, extra = {}) => out(claude({ hook_event_name: 'PreToolUse', tool_name: 'Read', cwd: HOME, tool_input: { file_path, ...extra } }, cfg))?.permissionDecision;
  assert.equal(read(big('package-lock.json')), 'deny');
  assert.equal(read(big('server.log')), 'deny');
  assert.equal(read(big('server.log'), { offset: 1, limit: 50 }), undefined);
  assert.equal(read(big('OrderService.java')), undefined);
  fs.writeFileSync(path.join(HOME, 'data.json'), '{}');
  assert.equal(read(path.join(HOME, 'data.json')), undefined);
  assert.equal(read('/nope/yarn.lock'), undefined);
});

// ---- stale sessions ----
const transcript = (rows) => { const f = path.join(HOME, 't.jsonl'); fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); return f; };
const turn = (minsAgo, tokens, extra = {}) => ({ type: 'assistant', entrypoint: 'cli', timestamp: new Date(Date.now() - minsAgo * 60000).toISOString(), message: { usage: { input_tokens: 5, cache_read_input_tokens: tokens } }, ...extra });
const send = (file, session_id, prompt = 'carry on') => claude({ hook_event_name: 'UserPromptSubmit', transcript_path: file, session_id, prompt }, cfg, {});
test('stale: a big idle session is paused once, then let through', () => {
  const f = transcript([turn(130, 142000)]);
  assert.equal(send(f, 's1').decision, 'block');
  assert.equal(send(f, 's1'), null);
});
test('stale: small, recent, headless, compacted and slash-command cases are never paused', () => {
  assert.equal(send(transcript([turn(130, 9000)]), 's2'), null);
  assert.equal(send(transcript([turn(20, 142000)]), 's3'), null);
  assert.equal(send(transcript([turn(130, 142000, { entrypoint: 'sdk-cli' })]), 's4'), null);
  assert.equal(send(transcript([turn(130, 142000), { type: 'system', subtype: 'compact_boundary' }]), 's5'), null);
  assert.equal(send(transcript([turn(130, 142000)]), 's6', '/clear'), null);
  assert.equal(send('/nope.jsonl', 's7'), null);
  assert.equal(sessionLoad(transcript([turn(1, 50), turn(1, 90000, { isSidechain: true })])).tokens, 55);
});

// ---- Codex and Antigravity ----
const cx = (command, win = false) => out(codex({ hook_event_name: 'PreToolUse', cwd: HOME, tool_input: { command } }, cfg, win));
test('codex: builds go through the runner, keeping env and cd in front', () => {
  assert.match(cx('mvn -q test').updatedInput.command, /^node ".*thrift\.mjs" run mvn -q test$/);
  assert.match(cx('cd web && CI=1 npm test').updatedInput.command, /^cd web && CI=1 node ".*thrift\.mjs" run npm test$/);
  assert.match(cx('NODE_OPTIONS="--max-old-space-size=4096 --no-warnings" npm test').updatedInput.command, /^NODE_OPTIONS="--max-old-space-size=4096 --no-warnings" node ".*thrift\.mjs" run npm test$/);
  assert.match(cx('npx jest -t "a && pytest -k foo"').updatedInput.command, /^node ".*thrift\.mjs" run npx jest -t "a && pytest -k foo"$/);
  assert.match(cx('git diff && npm test').updatedInput.command, /^git diff && node ".*thrift\.mjs" run npm test$/);
  assert.match(cx('source .venv/bin/activate && pytest').updatedInput.command, /^source \.venv\/bin\/activate && node ".*thrift\.mjs" run pytest$/);
  assert.equal(cx('npm test && git diff'), undefined);
  assert.equal(cx('git diff'), undefined);
  assert.equal(cx("npm test -- 'a b'", true), undefined);
});
test('codex: only whole-file reads of large generated files are refused', () => {
  fs.writeFileSync(path.join(HOME, 'package-lock.json'), 'x'.repeat(25000));
  fs.writeFileSync(path.join(HOME, 'go.sum'), 'x');
  for (const c of ['cat package-lock.json', 'cat "package-lock.json"', 'Get-Content -LiteralPath "package-lock.json" -Raw', 'cat -n package-lock.json', 'cat package.json package-lock.json', 'cat go.sum package-lock.json']) {
    const d = cx(c, true);
    assert.equal(d.permissionDecision, 'deny', c);
    assert.match(d.permissionDecisionReason, /^package-lock\.json is a generated file/);
  }
  for (const c of ['cat go.sum', 'Get-Content package-lock.json -TotalCount 5', 'Get-Content -Tail 10 package-lock.json',
    'gc -First 2 package-lock.json', 'bat --line-range 1:5 package-lock.json', 'cat package-lock.json | head'])
    assert.equal(cx(c, true), undefined, c);
});
test('codex: even short runs expire old raw logs and leave other files intact', async () => {
  const old = saveRaw('expired');
  const fresh = saveRaw('fresh');
  const unrelated = path.join(RAW, 'keep.log');
  fs.writeFileSync(unrelated, 'keep');
  for (const f of [old, unrelated]) fs.utimesSync(f, 1, 1);
  assert.equal(await run([process.execPath, '-v'], cfg, () => {}), 0);
  assert.equal(fs.existsSync(old), false);
  for (const f of [fresh, unrelated]) assert.ok(fs.existsSync(f));
});
test('run: a second run cannot delete the log of one still going, and a lost log does not change the exit code', async () => {
  const start = (js, keepRawHours) => { const before = new Set(fs.readdirSync(RAW)); let t = ''; const done = run([process.execPath, '-e', js], { ...cfg, keepRawHours }, (s) => { t += s; }).then((code) => ({ code, t })); return { done, file: path.join(RAW, fs.readdirSync(RAW).find((n) => !before.has(n))) }; };
  const first = start('console.log("first");setTimeout(Date,600)', 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await start('0', 0).done).code, 0);
  assert.deepEqual(await first.done, { code: 0, t: 'first\n' });
  const lost = start('setTimeout(function(){process.exit(3)},300)', 48);
  fs.unlinkSync(lost.file);
  const r = await lost.done;
  assert.equal(r.code, 3);
  assert.match(r.t, /log was deleted/);
});
test('run: passing output over 30 KB uses the 1800-char cap, listeners are cleaned up, empty argv fails cleanly, and --tool=antigravity logs correctly', async () => {
  let bigOut = '';
  const js = 'for (let i = 0; i < 1200; i++) console.log("step " + i + " " + "x".repeat(30));';
  assert.equal(await run([process.execPath, '-e', js], cfg, (s) => { bigOut += s; }), 0);
  assert.ok(bigOut.includes('[thrift] shortened'));
  const body = bigOut.slice(0, bigOut.indexOf('[thrift] shortened')).trimEnd();
  assert.ok(body.length <= 1800, `expected <= 1800 chars, got ${body.length}`);

  const beforeInt = process.listenerCount('SIGINT');
  const beforeTerm = process.listenerCount('SIGTERM');
  for (let i = 0; i < 15; i++) await run([process.execPath, '-e', '0'], cfg, () => {});
  assert.equal(process.listenerCount('SIGINT'), beforeInt);
  assert.equal(process.listenerCount('SIGTERM'), beforeTerm);

  assert.notEqual(await run([], cfg, () => {}), 0);

  let agOut = '';
  assert.equal(await run(['--tool=antigravity', process.execPath, '-e', 'for (let i = 0; i < 900; i++) console.log("line " + i);'], cfg, (s) => { agOut += s; }), 0);
  assert.ok(agOut.includes('[thrift] shortened'));
  assert.match(fs.readFileSync(path.join(HOME, 'savings.csv'), 'utf8'), /,antigravity,/);
});
test('run: keeps the exit code, trims long output, prints short output as is', async () => {
  const go = async (js) => { let t = ''; const code = await run([process.execPath, '-e', js], cfg, (s) => { t += s; }); return { code, t }; };
  assert.deepEqual(await go('console.log("hi");process.exit(7)'), { code: 7, t: 'hi\n' });
  const r = await go('for(let i=0;i<900;i++)console.log("line "+i);console.error("src/a.ts:3:1 error boom");process.exit(2)');
  assert.equal(r.code, 2);
  assert.ok(r.t.includes('error boom') && r.t.includes('[thrift]') && r.t.length < 600);
  let t = '';
  const missing = await run(['no-such-tool-xyz'], cfg, (s) => { t += s; });
  assert.equal(missing, process.platform === 'win32' ? 1 : 127); // each system's own code for a missing command
  assert.match(t, /command not found|not recognized/);
});
test('antigravity: PreToolUse rewrites noisy run_command, skips IsDaemon, denies huge view_file/cat, and keeps legacy PostToolUse', () => {
  const lock = path.join(HOME, 'package-lock.json');
  const bigLog = path.join(HOME, 'app.log');
  fs.writeFileSync(lock, 'x'.repeat(25000));
  fs.writeFileSync(bigLog, 'x'.repeat(70000));

  const rw = antigravity({ toolCall: { name: 'run_command', args: { CommandLine: 'mvn -q test', Cwd: HOME } } }, cfg, false);
  assert.equal(rw.decision, 'allow');
  assert.match(rw.overwrite.CommandLine, /^node ".*thrift\.mjs" run --tool=antigravity mvn -q test$/);

  const quoted = antigravity({ toolCall: { name: 'run_command', args: { CommandLine: 'NODE_OPTIONS="--no-warnings --max-old-space-size=4096" npm test', Cwd: HOME } } }, cfg, false);
  assert.match(quoted.overwrite.CommandLine, /^NODE_OPTIONS="--no-warnings --max-old-space-size=4096" node ".*thrift\.mjs" run --tool=antigravity npm test$/);

  assert.deepEqual(antigravity({ toolCall: { name: 'run_command', args: { CommandLine: 'npm test', IsDaemon: true, Cwd: HOME } } }, cfg, false), {});
  assert.deepEqual(antigravity({ toolCall: { name: 'run_command', args: { CommandLine: 'git status', Cwd: HOME } } }, cfg, false), {});

  const denyCat = antigravity({ toolCall: { name: 'run_command', args: { CommandLine: 'cat "package-lock.json"', Cwd: HOME } } }, cfg, false);
  assert.equal(denyCat.decision, 'deny');
  assert.match(denyCat.reason, /^package-lock\.json is a generated file/);
  assert.deepEqual(antigravity({ toolCall: { name: 'run_command', args: { CommandLine: 'bat --line-range 1:5 package-lock.json', Cwd: HOME } } }, cfg, false), {});

  const denyView = antigravity({ toolCall: { name: 'view_file', args: { AbsolutePath: lock } } }, cfg, false);
  assert.equal(denyView.decision, 'deny');
  assert.equal(antigravity({ toolCall: { name: 'view_file', args: { AbsolutePath: bigLog } } }, cfg, false).decision, 'deny');
  assert.deepEqual(antigravity({ toolCall: { name: 'view_file', args: { AbsolutePath: bigLog, StartLine: 1, EndLine: 50 } } }, cfg, false), {});

  const r = (result) => antigravity({ toolCall: { name: 'run_command', args: { CommandLine: 'mvn test', Cwd: '/w' } }, result }, cfg);
  assert.ok(r(mvn).overwriteResult.includes('BUILD FAILURE'));
  assert.deepEqual(r('ok'), {});
});

// ---- status line ----
test('pace: 60% used at 3 of 7 days is 1.4; silent early in the week', () => {
  const now = 1_800_000_000;
  assert.equal(pace(60, now + 4 * 86400, now).toFixed(1), '1.4');
  assert.equal(pace(3, now + 6.9 * 86400, now), null);
});
test('status line shows both limits and logs only changes', () => {
  const now = new Date();
  const s = { model: { id: 'm' }, cwd: '/w/app', context_window: { total_input_tokens: 210000 }, rate_limits: { five_hour: { used_percentage: 62, resets_at: now / 1000 + 3600 }, seven_day: { used_percentage: 60, resets_at: now / 1000 + 4 * 86400 } } };
  const line = statusLine(s, now).replace(/\x1b\[\d+m/g, '');
  assert.match(line, /5h 62% resets \d\d:\d\d {2}\| {2}week 60% pace 1\.4 resets \w{3} {2}\| {2}context 210k \/clear or \/compact/);
  statusLine(s, now);
  assert.equal(fs.readFileSync(path.join(HOME, 'limits.csv'), 'utf8').trim().split('\n').length, 2);
  assert.match(statusLine({}, now), /limits appear/);
  assert.match(report(7), /Kept out of context: [\d,]+ of [\d,]+ characters[\s\S]*5-hour {2}62% {3}week {2}60%/);
});
