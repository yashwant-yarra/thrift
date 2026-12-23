# thrift

Spend less of your Claude Code, Codex and Antigravity limits. It runs on your machine, needs only Node 20 or later, has no dependencies and makes no network calls.

## Install

```
git clone https://github.com/yashwant-yarra/thrift.git
cd thrift
node thrift.mjs install --dry-run    # see the changes first
node thrift.mjs install
```

To update later, run `git pull` and then `node thrift.mjs install` again.

It sets up every tool it finds. Restart open sessions afterwards. In Codex, type `/hooks` and trust the thrift entry, or Codex will ignore it.

To check it works, ask Claude Code to run a build or your tests. Long output should end with a line starting `[thrift]`.

## What it does

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Trims build and test output: keeps failures, messages, line numbers and your own stack frames; drops passes, downloads, banners and framework frames | Yes | Yes | Yes |
| Refuses whole-file reads of lockfiles, minified files and large logs or data files; slices and searches still work | Yes | Lockfiles only | No |
| Pauses once before you resume a large session idle for over an hour | Yes | No | No |
| Shows both limits, weekly pace and context size under the prompt, and logs them | Yes | No | No |
| Compacts long conversations at 200,000 tokens rather than about 400,000 | Yes | No | No |

Mixed commands such as `npm test && git diff` pass through unchanged so the diff stays intact. A build chained with commands that print next to nothing, such as `source .venv/bin/activate && pytest` or `rm -rf dist && npm run build`, is still trimmed. Targeted reads such as `Get-Content package-lock.json -Tail 10` and `bat --line-range 1:5 package-lock.json` also pass through. When output exceeds the size cap, the last lines are kept first, in up to a quarter of the space, so the final result survives. Diagnostic lines come next, then routine output. The footer points to the full log when available.

## Measured

Characters reaching the model, with and without thrift, using the real tools against a mock server:

| | Claude Code 2.1.357 | Codex 0.180.0 |
|---|---|---|
| Reading a 228 KB `package-lock.json` | 259,038 to 162 | 46,581 to 267 |
| Failing Maven test, Spring Boot | 10,039 to 5,729 | 15,547 to 6,199 |
| Failing Vitest run | 10,039 to 5,942 | 21,336 to 6,689 |
| Failing Jest run | 10,040 to 9,529 | 26,986 to 10,160 |
| Failing pytest run | 6,208 to 1,647 | 6,643 to 1,965 |

Claude Code already cuts failed output at about 10,000 characters by removing the middle. In the Vitest run that lost the location of 9 of 16 failures. thrift kept all 16.

These are savings on individual outputs. Your overall saving depends on how much of your usage is build output and file reads. Run `node thrift.mjs report` to see yours.

## Not yet tested

- **The live apps on Windows.** The tests pass there, including every generated command in Git Bash and PowerShell, but Claude Code and Codex themselves have only been run on Linux. If Claude Code starts asking permission for every build, set `"wrap": false` (below).
- **Antigravity.** Follows Google's hook documentation, but has not been run against the real app. Some users have reported hooks not firing in the IDE on Windows.

## What it changes

- `~/.claude/settings.json`: three hooks, a status line, `autoCompactWindow`, and permission for its own `show` command and its output folder. An existing status line or compact size is kept.
- `~/.codex/hooks.json`: one hook.
- `~/.gemini/config/hooks.json`: one hook.

Each file is backed up to `~/.thrift/backup` first. Your own permission rules still decide which commands may run in Claude Code.

Full output can contain secrets your builds print. It stays in `~/.thrift/raw`, or in a `thrift-<user id>` folder in the system temp folder (`thrift` on Windows) when Codex's sandbox allows nothing else. On Linux and macOS both are closed to other users, and Thrift saves nothing in a temp folder that someone else could have prepared. If you make `~/.thrift/raw` a link, restrict the folder it leads to yourself. Thrift checks for expired logs in both places before capturing new output, including on Codex runs. The default retention is 48 hours. There is no background cleanup while Thrift is idle.

## Settings

Optional. Create `~/.thrift/config.json` with any of these:

```json
{
  "minChars": 3000,
  "buildCap": 9500,
  "wrap": true,
  "staleMinutes": 60,
  "staleTokens": 60000,
  "keepRawHours": 48
}
```

`"wrap": false` stops trimming failed builds in Claude Code and all builds in Codex. `"staleMinutes": 0` turns off the pause. Logs are kept for at least an hour whatever `keepRawHours` says, so that one build cannot delete the log of another that is still running. A negative number keeps them for good.

For a second Claude Code profile, set `CLAUDE_CONFIG_DIR` to its folder and run `install claude` again.

## Remove

```
node thrift.mjs uninstall
```

Add `--purge` to remove the Thrift home directory (including settings, backups and logs) and Thrift's fallback logs and savings file in the current system temp folder.

## Develop

`node --test` runs the tests. GitHub runs them on Windows and Linux at every push. Trimming rules are in `lib/trim.mjs`, and each tool's adapter is in `lib/hooks.mjs`.
