// Decides whether a command's output is worth trimming, and trims it.
// Rule of thumb: never cut something the agent explicitly asked to read, and never drop a failure.

// ---------- which commands are noisy ----------

const NPM_SUB = /^(test|t|tst|run|run-script|install|i|ci|add|update|start|exec|x|build|rebuild|lint)$/;
const NOISY = [
  { re: /^(mvn|mvnw|mvnd)$/, ok: (a) => !a.some((x) => /^(-v|--version|dependency:|help:|versions:|exec:)/.test(x)) },
  { re: /^gradlew?$/, ok: (a) => !a.some((x) => /^(-v|--version)$|(^|:)(tasks|dependencies|dependencyInsight|properties|projects|help)$/.test(x)) },
  { re: /^(npm|pnpm|yarn|bun)$/, ok: (a) => { const s = a.find((x) => !x.startsWith('-')); return s ? NPM_SUB.test(s) : true; } },
  { re: /^(npx|bunx)$/, ok: (a) => { const i = a.findIndex((x) => !x.startsWith('-')); return i >= 0 && isNoisy([base(a[i]), ...a.slice(i + 1)]); } },
  { re: /^(ng|nx|turbo|vite|webpack|rollup|next|nuxt|astro)$/, ok: (a) => !/^(-v|--version|version|config|graph)$/.test(a[0] || '') },
  { re: /^(jest|vitest|mocha|ava|karma|playwright|cypress|tsc|eslint|stylelint|prettier|biome)$/, ok: (a) => !a.some((x) => /^(-v|--version|--print-config|--showConfig|--listFiles)$/.test(x)) },
  { re: /^(pytest|py\.test|tox|nox|mypy|ruff|flake8|pylint)$/, ok: () => true },
  { re: /^(python|python3|py)$/, ok: (a) => a[0] === '-m' && isNoisy(a.slice(1)) },
  { re: /^(pip|pip3|uv|poetry|pipenv|conda)$/, ok: (a) => a.some((x) => /^(install|sync|add|update|download|lock)$/.test(x)) },
  { re: /^unittest$/, ok: () => true },
  { re: /^go$/, ok: (a) => /^(build|test|vet|install|get|mod)$/.test(a[0] || '') },
  { re: /^cargo$/, ok: (a) => /^(build|test|check|clippy|install|bench|nextest)$/.test(a[0] || '') },
  { re: /^dotnet$/, ok: (a) => /^(build|test|restore|publish)$/.test(a[0] || '') },
  { re: /^(flutter|dart)$/, ok: (a) => /^(build|test|pub|analyze)$/.test(a[0] || '') },
  { re: /^docker(-compose)?$/, ok: (a) => a.some((x) => /^(build|pull|push)$/.test(x)) },
  { re: /^(make|cmake|ninja)$/, ok: () => true },
];

const base = (p) => p.replace(/^["']|["']$/g, '').replace(/\\/g, '/').split('/').pop().replace(/\.(cmd|exe|bat|ps1|sh)$/i, '');

export function isNoisy(words) {
  const [prog, ...args] = words;
  const rule = NOISY.find((r) => r.re.test(prog || ''));
  return Boolean(rule && rule.ok(args));
}

const words = (seg) => (seg.trim().match(/"[^"]*"|'[^']*'|\S+/g) || []).filter((w, i, all) => !(/^[A-Za-z_]\w*=/.test(w) && all.slice(0, i).every((x) => /^[A-Za-z_]\w*=/.test(x))));
const toWords = (seg) => { const w = words(seg); return w.length ? [base(w[0]), ...w.slice(1)] : []; };

/** 'build' = known noisy tool, 'asked' = leave alone, 'other' = light touch only. */
export function classify(command) {
  const cmd = String(command || '').replace(/\s*2>&1\s*/g, ' ');
  if (/\|/.test(cmd.replace(/\|\|/g, ''))) return 'asked'; // the agent already asked for a slice (| tail, | grep ...)
  if (/(^|[^0-9&])>{1,2}(?!&)/.test(cmd)) return 'asked';
  const segs = cmd.split(/&&?|\|\||;|\n/).map(toWords).filter((w) => w.length);
  // A post-hook cannot separate a build's output from another command's diff or file read.
  if (segs.some(isNoisy)) return segs.every((w) => w[0] === 'cd' || isNoisy(w)) ? 'build' : 'asked';
  if (segs.some((w) => NOISY.some((r) => r.re.test(w[0])))) return 'asked'; // a query, such as mvn dependency:tree or npm ls
  const reads = /^(cat|bat|type|gc|get-content|head|tail|less|more|sed|awk|grep|egrep|rg|ag|findstr|select-string|find|fd|ls|dir|tree|git|gh|jq|yq|curl|wget|iwr|invoke-webrequest|echo|printf|diff|wc|sqlite3|psql|mysql|which|where|env|set|node|python|python3|py|kubectl|docker|aws|gcloud|rtk)$/i;
  if (segs.some((w) => reads.test(w[0]))) return 'asked';
  return 'other';
}

// Files nobody should read whole: lockfiles, minified bundles, source maps.
const GENERATED = /(^|[\\/])(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock|composer\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|Gemfile\.lock|go\.sum|gradle\.lockfile|pubspec\.lock)$|\.min\.(js|css)$|\.(js|css|mjs)\.map$|\.bundle\.js$/i;
const BULKY = /\.(log|out|csv|tsv|jsonl|ndjson|sql|dump|har|svg|geojson|lcov|xml|json|txt)$/i;
export const isBulkyData = (p) => BULKY.test(String(p || ''));
export const isGenerated = (p) => GENERATED.test(String(p || '').replace(/^["']|["']$/g, ''));

/** The generated file a plain `cat file` / `Get-Content file` command dumps, if any. */
export function dumpsGenerated(command) {
  const w = words(String(command || ''));
  if (!/^(cat|bat|type|gc|get-content)$/i.test(w[0] || '') || /[|<>;&\r\n]/.test(command)) return null;
  // Only veto unambiguous whole-file reads. Unknown options may request a slice.
  const args = w.slice(1).filter((a) => !/^(--|-Path|-LiteralPath|-Raw)$/i.test(a));
  return args.length === 1 && isGenerated(args[0]) ? args[0] : null;
}

// ---------- cleaning ----------

const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g;
export function clean(text) {
  return text
    .replace(ANSI, '')
    .replace(/\r+\n/g, '\n')
    .split('\n')
    .map((l) => (l.includes('\r') ? l.slice(l.lastIndexOf('\r') + 1) : l).replace(/\s+$/, ''));
}

// Anything that looks like a problem is protected from every filter below. URLs are ignored, so "assertj.jar" is not an assertion.
const SIGNAL = /\b(errors?|fail(s|ed|ures?)?|fatal|panic(ked)?|exceptions?|traceback|assert(ion)?|caused by|expected|received|undefined reference|cannot|can't|could not|unable|not found|no such|denied|refused|timed? ?out|timeout|unresolved|unhandled|rejected|abort(ed|ing)?|segfault|segmentation|killed|vulnerabilit(y|ies)|conflicts?)\b|^\s*>\s+\d+\s*\||^E\s{2,}|npm err!/i;
const SIGNAL_CS = /(Error|Exception|Failure)\b|[✗✕×✖❌✘]|<<<|\bFAIL\b|^BUILD\b|\bBUILD (FAIL|SUCC)/;
const WARN = /\bwarn(ing)?s?\b|⚠/i;
const SUMMARY = /\b\d+\s+(passed|failed|skipped|errors?|warnings?|tests?|problems?|packages?|vulnerabilit\w+)\b|^\s*(Tests?|Test Files|Test Suites|Snapshots|Duration|Time|Ran all|Total time|Finished in)\b|Tests run:|BUILD (SUCCESS|SUCCESSFUL|FAILED|FAILURE)|\bsuccessfully\b/i;
const HEADING = /^\s*(●(?! Console)|❯|FAIL\b)/;
const NEAR = /[\w)\]]\.\w{1,5}[:(]\d+|^\s*[+-]\s/; // file:line locations and expected/received diffs, kept when just below a problem
const noUrl = (l) => l.replace(/https?:\/\/\S+/g, '');
const isSignal = (l) => { const x = noUrl(l); return SIGNAL.test(x) || SIGNAL_CS.test(x); };

/** For each line: true if a filter may not touch it. */
function guard(lines) {
  let last = -99;
  return lines.map((l, i) => {
    const sig = isSignal(l) || HEADING.test(l);
    const kept = sig || SUMMARY.test(l) || (i - last <= 14 && NEAR.test(l));
    if (sig) last = i;
    return kept;
  });
}

const DROPS = [
  ['download/progress', /^\s*(\[INFO\]\s+)?(Downloading|Downloaded|Uploading|Uploaded|Progress|Collecting|Using cached|Requirement already satisfied|Preparing metadata|Resolving|Fetching|Unpacking|Extracting|Pulling|Waiting|Verifying Checksum|Download complete|Pull complete)\b.*|^\s*[━█▉▊▋▌▍▎▏░▒▓=\->#.\s]{6,}.*\b\d+(\.\d+)?\s*(%|[kKMG]i?B)\b.*|^#\d+ (sha256:|\.\.\.|extracting|resolve|CACHED|transferring).*|^\s*(Compiling|Checking|Downloaded|Fresh|Locking) \S+ v\d.*/],
  ['passing test', /^\s*(\[INFO\]\s+)?(✓|✔|√|PASS\b|ok \d+|--- PASS:|=== (RUN|PAUSE|CONT)\b).*|^\S+::\S.*\bPASSED\b.*|^\[INFO\] Tests run: \d+, Failures: 0, Errors: 0.*Time elapsed.*|^\[INFO\] Running \S+$|^test \S+ \.\.\. ok$/],
  ['build banner', /^\[INFO\]\s*$|^\[INFO\]\s*-{3,}.*|^\[INFO\] ---.*---?$|^\[INFO\]\s+--- .*|^\[INFO\] +(Scanning for projects|from pom\.xml|skip non existing|Nothing to compile|Using auto detected provider|T E S T S|Copying \d+ resources?|Recompiling the module|Results:|Finished at|Building \S+ \S+).*|^\[INFO\]\s+from \S+$|^Picked up _?JAVA\w*OPTIONS.*|^> Task \S+( (UP-TO-DATE|NO-SOURCE|FROM-CACHE|SKIPPED))?$|^\[ERROR\]\s*$|^\[ERROR\] (To see the full stack trace|Re-run Maven using|For more information about the errors|\[Help \d+\]|-> \[Help \d+\]|See dump files).*|^npm (notice|http|timing|verb|sill).*|^\s*(Starting a Gradle Daemon|Daemon will be stopped|Welcome to Gradle|You can use '--warning-mode).*/],
  ['framework log', /^(\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d\S*\s+.*?\b(INFO|DEBUG|TRACE)\b.*?\s(o\.s\.|o\.h\.|o\.a\.|\.s\.[a-z]\.|\.[aobw]\.[a-z]\.\S*\.[A-Z]|o\.(hibernate|apache|springframework)\b|org\.(springframework|hibernate|apache|testcontainers)|com\.zaxxer|c\.z\.h|j\.LocalContainer|SQL dialect).*/],
];
const DEPRECATED = /^npm warn deprecated /i;

const OWN_SKIP = /^\s*at (java\.|javax\.|jdk\.|sun\.|com\.sun\.|jakarta\.|java\.base\/|kotlin\.|kotlinx\.|scala\.|groovy\.|android\.|androidx\.|dalvik\.|com\.android\.|org\.(springframework|junit|opentest4j|apache|hibernate|mockito|assertj|hamcrest|gradle|eclipse|jboss|thymeleaf|flywaydb|postgresql|h2)\b|com\.(fasterxml|zaxxer|google\.common|intellij|mysql)\b|oracle\.|io\.(netty|undertow|micrometer|restassured)\b|reactor\.|net\.bytebuddy\b|ch\.qos\.)|node_modules[\\/]|\(node:|\(internal\/|at node:|at <anonymous>$|site-packages[\\/]/;
const FRAME = /^\s*at \S|^\s*\.\.\. \d+ (more|common frames omitted)/;

function foldStacks(lines, tally) {
  const out = [];
  let run = 0;
  const flush = () => { if (run) { out.push(`\t... ${run} framework frames`); tally('framework stack frame', run); run = 0; } };
  let first = true;
  for (const l of lines) {
    if (FRAME.test(l)) {
      if (first || !(OWN_SKIP.test(l) || /^\s*\.\.\. /.test(l))) { flush(); out.push(l); } else run++;
      first = false;
    } else { flush(); first = true; out.push(l); }
  }
  flush();
  return out;
}

function dropBannerArt(lines, tally) {
  const end = lines.findIndex((l) => /^\s*:: Spring Boot ::/.test(l));
  if (end < 0) return lines;
  let start = end;
  while (start > 0 && end - start < 9 && !/^\s*\.\s+____/.test(lines[start])) start--;
  if (!/^\s*\.\s+____/.test(lines[start])) return lines;
  tally('build banner', end - start + 1);
  return dropBannerArt([...lines.slice(0, start), ...lines.slice(end + 1)], tally);
}

const shape = (l) => l.replace(/0x[0-9a-f]+|[0-9a-f]{8,}|\d+/gi, '#').trim();

/** Show the first few lines of each repeated shape, then count the rest. Signals are never folded. */
function foldRepeats(lines, tally, { keep, consecutiveOnly }) {
  const seen = new Map();
  const out = [];
  const safe = guard(lines);
  let prev = null;
  for (const [i, l] of lines.entries()) {
    const s = shape(l);
    if (!s || /framework frames$/.test(l)) { out.push(l); continue; }
    if (consecutiveOnly && s !== prev) seen.delete(s);
    prev = s;
    const n = (seen.get(s) || 0) + 1;
    seen.set(s, n);
    if (n > keep && !safe[i]) tally('repeated line', 1);
    else out.push(l);
  }
  return out;
}

const squeezeBlank = (lines) => lines.filter((l, i) => l.trim() || (lines[i - 1] || '').trim());

const size = (a) => a.reduce((n, l) => n + l.length + 1, 0);

/** Reserve space for problems before filling the remaining budget with surrounding output. */
function capLines(lines, maxChars, tally) {
  if (size(lines) <= maxChars) return lines;
  let budget = maxChars;
  for (;;) { // the "lines cut" markers take room too, so shrink until the whole thing fits
    const [out, cut] = pick(lines, budget);
    if (size(out) <= maxChars || budget < 500) { tally('line over the size cap', cut); return out; }
    budget -= size(out) - maxChars + 50;
  }
}
function pick(lines, budget) {
  const safe = guard(lines);
  const keep = new Set();
  const add = (i) => { if (i < 0 || i >= lines.length || keep.has(i)) return true; const c = Math.min(lines[i].length, 400) + 1; if (c > budget) return false; budget -= c; keep.add(i); return true; };
  // Test runners often print each failure twice, so first sightings go first: names, then locations, then messages.
  const seen = new Set();
  const first = lines.map((l) => { const t = l.trim(); const f = !seen.has(t); seen.add(t); return f; });
  const at = (test) => lines.forEach((l, i) => { if (safe[i] && test(l, i)) add(i); });
  at((l, i) => first[i] && HEADING.test(l));
  at((l, i) => first[i] && NEAR.test(l));
  at((l, i) => first[i] && isSignal(l));
  at((l, i) => first[i]);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) add(i);
  for (let i = 0; i < 10; i++) add(i);
  at(() => true);
  lines.forEach((l, i) => { if (safe[i]) { add(i - 1); add(i + 1); add(i + 2); } });
  lines.forEach((l, i) => { if (WARN.test(l)) add(i); });
  const out = [];
  let gap = 0;
  lines.forEach((l, i) => {
    if (keep.has(i)) { if (gap) out.push(`... ${gap} lines cut ...`); gap = 0; out.push(l.length > 400 ? l.slice(0, 400) + ' ...' : l); } else gap++;
  });
  if (gap) out.push(`... ${gap} lines cut ...`);
  return [out, lines.length - keep.size];
}

export const DEFAULTS = { minChars: 3000, buildCap: 9500, otherCap: 16000 };

/**
 * @returns {{text:string, removed:Record<string,number>, before:number, after:number}|null} null = leave the output alone
 */
export function trim(command, raw, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (typeof raw !== 'string' || raw.length < o.minChars) return null;
  const kind = classify(command);
  const removed = {};
  const tally = (k, n) => { if (n > 0) removed[k] = (removed[k] || 0) + n; };

  const gen = dumpsGenerated(command);
  if (gen) {
    const lines = raw.split('\n');
    return finish([`${gen} is a generated file (${lines.length} lines). Search it for the entry you need instead of printing it.`, ...lines.slice(0, 15)], { 'generated-file line': Math.max(0, lines.length - 15) });
  }
  if (kind === 'asked') return null;

  let lines = clean(raw);
  if (kind === 'build') {
    lines = dropBannerArt(lines, tally);
    lines = foldStacks(lines, tally);
    let deprecated = 0;
    lines = lines.filter((l) => {
      if (DEPRECATED.test(l) && ++deprecated > 2) { tally('deprecation notice', 1); return false; }
      for (const [name, re] of DROPS) {
        // passing-test and banner patterns are exact enough to win; progress and log lines yield to problem words
        if (re.test(l) && (name === 'passing test' || name === 'build banner' || !isSignal(l))) { tally(name, l.trim() ? 1 : 0); return false; }
      }
      return true;
    });
    lines = foldRepeats(lines, tally, { keep: 3, consecutiveOnly: false });
  } else {
    lines = foldRepeats(lines, tally, { keep: 5, consecutiveOnly: true });
  }
  lines = capLines(squeezeBlank(lines), kind === 'build' ? o.buildCap : o.otherCap, tally);
  return finish(lines, removed);

  function finish(ls, rem) {
    const text = ls.join('\n').trim();
    if (text.length > raw.length * 0.85) return null; // not worth disturbing
    return { text, removed: rem, before: raw.length, after: text.length };
  }
}

export function footer(result, rawPath) {
  const parts = Object.entries(result.removed).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`);
  return `[thrift] shortened from ${result.before.toLocaleString('en-GB')} to ${result.after.toLocaleString('en-GB')} characters${parts.length ? ` (removed ${parts.join(', ')})` : ''}. ${rawPath ? `Full output: ${rawPath}` : 'The full output could not be saved in this sandbox.'}`;
}
