# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-13

### Added
- `agentlanes sync [name]`: copy `.env` changes from the main checkout into a lane. Ports and databases stay the same, new ports get a free slot, new SQLite / `copy` files are copied, and a lane `.env` you edited is saved as `.bak` first. `--dry-run`, `--json`.
- `agentlanes open [name]`: open the lane's app in the browser (`--path`, `--port <name|original port>`, `--print`).
- `agentlanes ls` shows ● for lanes whose port is in use, so you see which dev servers are running; `--json` has `running`.
- `agentlanes rm a b c`: remove several lanes at once. All names are checked before anything is removed.
- `agentlanes env --json` and `--fish`.
- Config checks: unknown keys are reported with a suggestion (`"portbase"` → did you mean `"portBase"`?), wrong types are rejected with a clear message. `doctor` shows both.

### Fixed
- A failed `agentlanes new` (for example Postgres not running) no longer leaves a half-made worktree, branch, database and `[error]` lane behind; everything it created is undone.
- Two lanes could get the same Postgres database (same source database and lane name in two repos, or `feat/a` and `feat-a`), and removing one dropped the other's data. The second lane now gets a unique name.
- A registry lock left by a crashed or killed agentlanes is taken over at once instead of blocking every command for 15 seconds.
- `agentlanes run` used the wrong folder when one lane's path was a prefix of another's (`foo` and `foo-bar`), reported every signal as exit code 130, and now says "command not found" for a missing command.
- `rm` and `prune` also clean up git's worktree list when the folder was deleted by hand, and a database that cannot be dropped no longer stops the rest of the cleanup.
- A lane name that exists in several repos is no longer resolved to a random one outside a repo.
- `--base`, `--branch` and `--run` without a value now give an error instead of being ignored.

## [0.1.0] - 2026-12-11

First public release.

### Added
- `agentlanes new`: git worktree + branch + free port block + copied and rewritten `.env` files + per-lane database in one command, with `--dry-run`, `--base`, `--branch`, `--run`.
- Port rewriting that keeps cross-references working (`API_URL`, `CORS_ORIGIN`, ...) across all `.env` files of a monorepo.
- Postgres cloning (`CREATE DATABASE ... TEMPLATE`, falling back to `pg_dump | psql`), Redis logical databases, SQLite file copies.
- `adopt` for worktrees made by other tools (Cursor, Codex, Conductor, ...).
- Claude Code `WorktreeCreate` / `WorktreeRemove` hooks (`agentlanes hook claude-create|claude-remove`).
- `ls`, `info`, `env`, `run`, `path`, `rm`, `prune`, `init`.
- `demo` (try it in 30 seconds), `doctor`, per-command `--help` with examples, typo suggestions, shell completion for bash, zsh and fish.
- Machine-wide lane registry with locking, so parallel agents and several repos never get the same ports.

[0.2.0]: https://github.com/Momik-jpg/agentlanes/releases/tag/v0.2.0
[0.1.0]: https://github.com/Momik-jpg/agentlanes/releases/tag/v0.1.0
