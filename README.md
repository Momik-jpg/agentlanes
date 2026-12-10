<h1 align="center">agentlanes</h1>

<p align="center">
  <b>Git worktrees isolate your files. agentlanes isolates everything else.</b><br>
  One command gives each worktree, and each AI coding agent working in it, its own ports, <code>.env</code> files and database.
</p>

<p align="center">
  <a href="https://github.com/Momik-jpg/agentlanes/actions/workflows/ci.yml"><img src="https://github.com/Momik-jpg/agentlanes/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/agentlanes"><img src="https://img.shields.io/npm/v/agentlanes.svg" alt="npm"></a>
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="zero dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT"></a>
</p>

<p align="center"><img src="docs/demo.svg" alt="agentlanes demo" width="860"></p>

## The problem

You start three coding agents (Claude Code, Codex, Cursor, ...) in three git worktrees. Then:

- the second `npm run dev` dies with `EADDRINUSE :3000`
- the new worktree has no `.env`, so nothing boots at all
- agent A runs a migration, agent B's tests start failing, because they share one database
- `NEXT_PUBLIC_API_URL=http://localhost:3001` still points at *another* agent's API

`agentlanes` fixes all four with one command and no config.

## Quick start

```sh
npm i -g agentlanes        # or: npx agentlanes ...   (Node 18+, no dependencies)

cd ~/code/shop
agentlanes new feat/login  # worktree + ports + .env + database, ready to run
cd ../shop.lanes/feat-login
agentlanes run -- npm run dev     # PORT=4100, API on 4101, own database
```

Start an agent directly in a fresh lane:

```sh
agentlanes new fix-cart --run "claude"
agentlanes new refactor-db --run "codex"
```

When the work is merged:

```sh
agentlanes rm fix-cart --delete-branch   # removes worktree, drops the lane database, frees ports
```

## What a lane gets

| | What happens | How |
|---|---|---|
| **Worktree** | `git worktree add ../shop.lanes/<name>` on a new branch | plain git |
| **Ports** | a block of 10 free ports (lane 1: 4100-4109, lane 2: 4110-4119, ...) | checked against a machine-wide registry *and* the OS |
| **.env files** | every untracked `.env*` file in the repo (monorepos too) is copied | `.env.example` and friends are skipped |
| **Port rewriting** | `PORT=3000`, `API_PORT=3001`, `http://localhost:3001/api`, `127.0.0.1:5173` ... are all moved into the lane's block, **consistently across files** | so the web app still finds *its own* API |
| **Postgres** | `DATABASE_URL=.../shop` becomes `.../shop_lane_fix_cart`, a full clone | `CREATE DATABASE ... TEMPLATE` (instant), falls back to `pg_dump \| psql` while your dev server holds connections |
| **Redis** | `redis://localhost:6379/0` becomes `/1`, `/2`, ... | logical databases, no extra server |
| **SQLite** | untracked `*.db`, `*.sqlite` files are copied (with `-wal`) | |
| **Env vars** | `LANE_NAME`, `LANE_INDEX`, `LANE_PORT`, `LANE_PORTS`, `PORT` | via `agentlanes run` / `agentlanes env` |
| **Setup** | your `setup` commands (`npm ci`, `prisma migrate deploy`, ...) run inside the lane | |

Shared infrastructure ports (Postgres 5432, Redis 6379, MySQL, Mongo, Kafka, ...) are deliberately **not** remapped: the lane gets its own *database* on the same server instead of a second server.

Nothing in your main checkout is touched.

## Use it with your agent

### Claude Code

Claude Code can call agentlanes every time it creates a worktree (`claude --worktree`, subagents with `isolation: "worktree"`, background sessions). Add this to `.claude/settings.json`:

```json
{
  "hooks": {
    "WorktreeCreate": [{ "hooks": [{ "type": "command", "command": "agentlanes hook claude-create" }] }],
    "WorktreeRemove": [{ "hooks": [{ "type": "command", "command": "agentlanes hook claude-remove" }] }]
  }
}
```

`claude-create` creates the lane and prints its path, which is what Claude Code expects. `claude-remove` drops the lane database and deletes the branch only if it is already merged.

### Cursor, Codex, Conductor, anything else that makes its own worktrees

Run `agentlanes adopt` inside the worktree. It sets up ports, env files and database for the worktree you are in and is safe to run again. For Cursor's parallel agents, put it in `.cursor/worktrees.json`:

```json
{ "setup-worktree": ["agentlanes adopt"] }
```

### Tell the agent where it lives

Agents read `AGENTS.md` / `CLAUDE.md`. One line is enough:

```md
Start servers with `agentlanes run -- <command>`. `agentlanes info` shows this worktree's ports and database.
```

## Commands

```
agentlanes new <name> [--base <ref>] [--branch <b>] [--run <cmd>] [--dry-run] [--no-setup]
agentlanes adopt [name]          set up the worktree you are in
agentlanes ls [--all] [--json]   list lanes (this repo, or all repos)
agentlanes info [name] [--json]  ports, databases and path of a lane
agentlanes env [name]            print the lane's variables as shell exports
agentlanes run [name] -- <cmd>   run a command with the lane's variables
agentlanes path <name>           cd "$(agentlanes path fix-cart)"
agentlanes rm [name] [--force] [--delete-branch] [--keep-db]
agentlanes prune [--drop-db]     forget lanes whose directory was deleted by hand
agentlanes init                  write agentlanes.json with the defaults
```

`[name]` defaults to the lane you are standing in. `lanes` is a short alias for `agentlanes`.

`--dry-run` shows exactly which files, ports and databases a lane would get, without changing anything. Try it first.

## Configuration (optional)

Everything works without config. To change defaults, add `agentlanes.json` to the repo root (or an `"agentlanes"` key in `package.json`):

```jsonc
{
  "portBase": 4100,            // first port of lane 1
  "portsPerLane": 10,
  "worktreeDir": "../{repo}.lanes",
  "database": "clone",         // clone | empty | none
  "redis": true,               // per-lane redis logical db
  "ports": { "vite": 5173 },   // app ports that appear in no .env file -> LANE_PORT_VITE
  "keepPorts": [8080],         // never remap these
  "remapPorts": [],            // remap these even though they look like infrastructure
  "copy": ["config/master.key", "certs/*.pem"],
  "env": { "APP_NAME": "shop ({name})" },
  "setup": ["npm ci", "npx prisma migrate deploy"],
  "teardown": []
}
```

## How it works

- **Registry.** Lanes are recorded in `~/.agentlanes/registry.json` (override with `AGENTLANES_HOME`), shared by every repo on the machine, so two projects never get the same port block. Writes are locked, so parallel agents can create lanes at the same time.
- **Port mapping.** All app ports found in all `.env` files are sorted and mapped to the lane's block in order. The same original port always becomes the same lane port in every file, so cross-references (`CORS_ORIGIN`, `API_URL`, ...) keep working.
- **Postgres cloning.** The fast path is `CREATE DATABASE lane TEMPLATE source`, a file-level copy. Postgres refuses it while other sessions are connected to the source, so agentlanes falls back to `pg_dump | psql`. ORM-only URL parameters like Prisma's `?schema=` are kept in your `.env` but stripped before calling `psql`.
- **Safety.** `rm` refuses to delete a worktree with uncommitted work unless you pass `--force`. Branches are kept unless you pass `--delete-branch`. Adopted worktrees are never deleted by `rm` (only their lane data).

## Alternatives

This space is young and moving fast. Other good tools:
[workz](https://github.com/rohansx/workz),
[worktree-compose](https://github.com/mostafasudo/worktree-compose) (Docker Compose focused),
[portmux](https://github.com/YTakahashii/portmux).
agentlanes aims to be the smallest one: no Docker requirement, no daemon, no dependencies, and it edits the `.env` files your app already reads instead of asking you to change how you start it.

## Roadmap

- [ ] MySQL / MariaDB cloning
- [ ] Docker Compose: per-lane project name and published ports
- [ ] `agentlanes up`: start the lane's dev processes from a Procfile
- [ ] Local `https://<lane>.localhost` proxy
- [ ] Windows CI

Ideas and PRs welcome, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
