# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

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

[0.1.0]: https://github.com/Momik-jpg/agentlanes/releases/tag/v0.1.0
