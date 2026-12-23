import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { trim, classify, isGenerated, dumpsGenerated, isNoisy } from '../lib/trim.mjs';

const sample = (n) => fs.readFileSync(new URL(`./samples/${n}.txt`, import.meta.url), 'utf8');
const strip = (t) => t.replace(/\x1b\[[0-9;]*m/g, '');

// ---- no failure may ever be lost ----
test('maven: every failure, message, own-code line and total survives', () => {
  for (const name of ['mvn-test-fail', 'mvn-test-fail-cold']) {
    const r = trim('mvn test', sample(name));
    for (const s of ['PriceServiceTest.multiplies', 'expected: <20> but was: <21>', 'PriceServiceTest.java:5', 'Response content expected:<6> but was:<7>', 'OrderControllerTest.java:12',
      'OrderControllerTest.negative', 'Caused by: java.lang.IllegalArgumentException: qty must be >= 0, was -2', 'PriceService.java:5', 'OrderController.java:7',
      'Tests run: 4, Failures: 2, Errors: 1', 'BUILD FAILURE', 'Body = 7', 'spring.jpa.open-in-view']) assert.ok(r.text.includes(s), `${name} lost: ${s}`);
    assert.ok(!/Downloading from/.test(r.text), 'download lines should go');
  }
});
test('vitest and jest: every failing test keeps its name, message and location', () => {
  for (const [name, ext, line] of [['vitest-fail', 'test', (k) => k + 3], ['jest-fail', 'jest', (k) => k + 2]]) {
    const raw = strip(sample(name));
    const r = trim('npm test', sample(name), { buildCap: 1e9 });
    for (const f of [3, 7]) for (let k = 1; k <= 8; k++) {
      const loc = `cart${f}.${ext}.ts:${line(k)}`;
      assert.ok(raw.includes(loc), `sample check ${loc}`);
      assert.ok(r.text.includes(loc), `${name} lost ${loc}`);
      assert.match(r.text, new RegExp(`cart ${f} [>›] adds line set ${k}\\b`));
      assert.ok(r.text.includes(name === 'jest-fail' ? `Received: ${k * 2 + 1}` : `expected ${k * 2 + 1} to be ${k * 2}`));
    }
    const failedLine = raw.split('\n').find((l) => /^\s*Tests:?\s+.*failed/.test(l)).trim();
    assert.ok(r.text.includes(failedLine), 'summary line kept');
  }
});
test('at the default size cap, every failing test still keeps its name and location', () => {
  for (const [name, ext, off] of [['vitest-fail', 'test', 3], ['jest-fail', 'jest', 2]]) {
    const r = trim('npm test', sample(name));
    for (const f of [3, 7]) for (let k = 1; k <= 8; k++) {
      assert.ok(r.text.includes(`cart${f}.${ext}.ts:${k + off}`), `${name} ${f}.${k} location`);
      assert.match(r.text, new RegExp(`cart ${f} [>›] adds line set ${k}\\b`));
    }
  }
});
test('the size cap is a real ceiling, markers included', () => {
  for (const cap of [9500, 5000, 1800]) assert.ok(trim('npm test', sample('jest-fail'), { buildCap: cap }).text.length <= cap, String(cap));
});
test('pytest: failures kept, passes dropped', () => {
  const r = trim('pytest -v', sample('pytest-fail'));
  for (const s of ['test_add[7] FAILED', 'assert 10 == (7 + 2)', 'test_calc.py:8: AssertionError', "KeyError: 'y'", 'adding 7 2', '2 failed, 59 passed']) assert.ok(r.text.includes(s), s);
  assert.ok(!r.text.includes('test_add[8] PASSED'));
});
test('an error buried in the middle of huge output survives the size cap', () => {
  const lines = Array.from({ length: 20000 }, (_, i) => `step ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + ((i / 26 | 0) % 26))}${String.fromCharCode(97 + ((i / 676 | 0) % 26))} finished ok`);
  lines[9000] = 'src/pay.ts(12,3): error TS2322: Type string is not assignable';
  const r = trim('npm run build', lines.join('\n'));
  assert.ok(r.text.includes('error TS2322'));
  assert.ok(r.text.length < 9000);
});
test('long tail lines cannot spend the budget before the only diagnostic', () => {
  const error = 'src/Inventory.ts(81,3): error TS2322: Type string is not assignable to type number.';
  const tail = Array.from({ length: 40 }, (_, i) => String.fromCharCode(65 + i % 26, 65 + Math.floor(i / 26)).padEnd(313, 'x'));
  for (const buildCap of [1800, 5000, 9500]) {
    const r = trim('npm test', [error, ...tail].join('\n'), { buildCap });
    assert.ok(r.text.includes(error), String(buildCap));
    assert.ok(r.text.length <= buildCap);
  }
});
test('a passing test whose name mentions an error is still a pass; a failing one is kept', () => {
  const pad = Array.from({ length: 200 }, (_, i) => `  ✓ handles case ${'abcdefghij'[i % 10]}${i} without trouble`).join('\n');
  const r = trim('npx vitest run', `  ✓ throws an error on bad input\n  × rejects empty cart\n${pad}`);
  assert.ok(r.text.includes('rejects empty cart'));
  assert.ok(!r.text.includes('throws an error on bad input'));
});

// ---- leave alone ----
test('short output is untouched', () => assert.equal(trim('mvn test', '[INFO] BUILD SUCCESS'), null));
test('things the agent asked to read are untouched', () => {
  const big = 'public class A {}\n'.repeat(2000);
  for (const c of ['cat src/A.java', 'git diff', 'git log -p', 'sed -n 1,400p A.java', 'rg foo', 'curl http://localhost/x', 'mvn test | tail -80', 'npm test 2>&1 | grep -A5 fail', 'npm run gen > out.json', 'node dump.js', 'Get-Content A.java', 'mvn dependency:tree', 'npm ls --all', 'gradle dependencies', 'pip list', 'docker logs api', 'kubectl logs x', 'rtk git status'])
    assert.equal(trim(c, big), null, c);
});
test('builds combined with reads preserve the entire requested output', () => {
  const raw = 'PASS example\n'.repeat(400) + Array.from({ length: 12 }, (_, i) => `+ const material${i} = colours[${i}];`).join('\n');
  for (const c of ['npm test && git diff', 'cat src/file && mvn test', 'npm test || rg failed',
    'npm test; Get-Content index.js', 'npm test\ngit status', 'npm test && npm ls', 'npm test && ./inspect.sh'])
    assert.equal(trim(c, raw), null, c);
  assert.equal(classify('cd web && npm ci && npm test'), 'build');
});
test('noisy commands are recognised through paths, prefixes and wrappers', () => {
  for (const c of ['mvn -q test', './mvnw.cmd clean install', '.\\gradlew.bat build', 'cd web && npm test', 'CI=1 npm ci', 'npx ng test --watch=false', 'python -m pytest -x', 'npm test 2>&1', 'yarn build', 'docker compose build', '"C:/tools/maven/bin/mvn.cmd" verify', 'npx --yes jest'])
    assert.equal(classify(c), 'build', c);
  assert.equal(isNoisy(['npm', 'view', 'react']), false);
});
test('dropped lines are always declared', () => {
  const r = trim('mvn test', sample('mvn-test-fail'));
  assert.ok(Object.values(r.removed).reduce((a, b) => a + b, 0) > 50);
});

// ---- generated files ----
test('generated files are recognised', () => {
  for (const p of ['package-lock.json', 'C:\\w\\web\\package-lock.json', '/a/b/yarn.lock', 'dist/app.min.js', 'main.js.map', 'go.sum']) assert.ok(isGenerated(p), p);
  for (const p of ['package.json', 'src/lock.ts', 'pom.xml', 'min.js', 'application.yml']) assert.ok(!isGenerated(p), p);
  assert.equal(dumpsGenerated('cat web/package-lock.json'), 'web/package-lock.json');
  assert.equal(dumpsGenerated('cat package-lock.json | grep react'), null);
});
test('printing a lockfile is reduced to a stub', () => {
  const r = trim('cat package-lock.json', '{ "name": "x" }\n'.repeat(3000));
  assert.ok(r.text.includes('generated file (3001 lines)'));
  assert.ok(r.text.length < 700);
});
test('unknown commands lose only consecutive repeats', () => {
  const r = trim('./deploy.sh', `start\n${'waiting for pod 1\n'.repeat(900)}pod ready\nvalue a\nwaiting for pod 2`);
  for (const s of ['start', 'pod ready', 'value a', 'waiting for pod 2']) assert.ok(r.text.includes(s), s);
});
test('carriage-return progress bars collapse to their final state', () => {
  const r = trim('docker build .', Array.from({ length: 400 }, (_, i) => `loading ${i}%`).join('\r') + '\nfinished image abc');
  assert.ok(r.text.includes('loading 399%') && !r.text.includes('loading 12%'));
});
