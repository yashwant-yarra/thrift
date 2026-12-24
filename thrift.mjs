#!/usr/bin/env node
// thrift: keeps wasteful text out of Claude Code, Codex and Antigravity. No dependencies, no network.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, checkedRawPath, readText } from './lib/store.mjs';

const [cmd, ...args] = process.argv.slice(2);
const stdin = () => JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));

/** A hook must never break the tool it serves: on any fault, stay silent and let the original through. */
function quietly(fn) {
  try { fn(); } catch (e) {
    try { fs.mkdirSync(HOME, { recursive: true }); fs.appendFileSync(path.join(HOME, 'errors.log'), `${new Date().toISOString()} ${cmd} ${args[0] || ''}: ${e.stack}\n`); } catch { /* nothing more to do */ }
  }
}

switch (cmd) {
  case 'hook': {
    const hooks = await import('./lib/hooks.mjs');
    quietly(() => {
      const out = hooks[args[0]](stdin());
      if (out) process.stdout.write(JSON.stringify(out));
    });
    break;
  }
  case 'show': {
    const [file, status] = args;
    const ok = status === 'ok' || status === '0';
    process.exitCode = ok ? 0 : (/^\d+$/.test(status || '') ? Number(status) || 1 : 1);
    let log;
    try { log = checkedRawPath(file); } catch {
      console.error('thrift: unable to show the requested raw log');
      process.exitCode = 1;
      break;
    }
    // From here on it is a verified build log, so a fault in thrift must not hide it or change the exit status.
    try { console.log((await import('./lib/hooks.mjs')).show(log, ok)); } catch { try { console.log(readText(log)); } catch { /* no file, no output */ } }
    break;
  }
  case 'run': process.exitCode = await (await import('./lib/hooks.mjs')).run(args); break;
  case 'status': {
    const { statusLine } = await import('./lib/status.mjs');
    quietly(() => process.stdout.write(statusLine(stdin())));
    break;
  }
  case 'report': console.log((await import('./lib/status.mjs')).report(Number(args[0]) || 7)); break;
  case 'install': {
    try {
      const bad = args.find((a) => a.startsWith('-') && a !== '--dry-run');
      if (bad) throw new Error(`Unknown option: ${bad}`);
      process.exitCode = (await import('./lib/install.mjs')).install({ only: args.filter((a) => !a.startsWith('-')), dryRun: args.includes('--dry-run') });
    } catch (e) { console.error(e.message); process.exitCode = 1; }
    break;
  }
  case 'uninstall': {
    try {
      const bad = args.find((a) => a !== '--purge');
      if (bad) throw new Error(`Unknown option: ${bad}`);
      process.exitCode = (await import('./lib/install.mjs')).uninstall({ purge: args.includes('--purge') });
    } catch (e) { console.error(e.message); process.exitCode = 1; }
    break;
  }
  default:
    console.log(`thrift: spend less of your Claude Code, Codex and Antigravity limits

  node thrift.mjs install [claude] [codex] [antigravity]   set up every tool found, or just the ones named
  node thrift.mjs install --dry-run                        show the changes without making them
  node thrift.mjs report [days]                            what it has saved, and your daily limits
  node thrift.mjs uninstall [--purge]                      take it all out again`);
}
