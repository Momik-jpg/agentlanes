<p align="center"><img src="docs/logo.svg" width="88" alt=""></p>
<h1 align="center">agentlanes</h1>

<p align="center">
  <b>Run several coding agents on one repo without them stepping on each other.</b><br>
  Git worktrees isolate your files. agentlanes isolates everything else:<br>
  ports, <code>.env</code> files and databases, one lane per worktree.
</p>

<p align="center">
  <a href="https://github.com/Momik-jpg/agentlanes/actions/workflows/ci.yml"><img src="https://github.com/Momik-jpg/agentlanes/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/github/package-json/v/Momik-jpg/agentlanes?label=version" alt="version">
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="zero dependencies">
  <img src="https://img.shields.io/badge/node-%E2%89%A518-blue" alt="node 18+">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Project-lightgrey" alt="Project license"></a>
</p>

<p align="center">
  <img src="docs/demo.gif" alt="Demo: two lanes run the same app side by side on different ports with separate databases" width="880">
</p>

<p align="center">
  <a href="#try-it-in-30-seconds">Try it</a> ·
  <a href="#use-it-in-your-project">Use it</a> ·
  <a href="#use-it-with-your-agent">Agents</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#configuration-optional">Config</a> ·
  <a href="#faq">FAQ</a>
</p>

---

## Why

You start three coding agents (Claude Code, Codex, Cursor, ...) in three git worktrees. Then:

| Problem | What you see |
|---|---|
| 💥 Port collision | the second `npm run dev` dies with `EADDRINUSE :3000` |
| 🕳️ Missing secrets | the new worktree has no `.env`, nothing boots |
| 🧨 Shared database | agent A runs a migration, agent B's tests start failing |
| 🔀 Crossed wires | `API_URL=http://localhost:3001` points at *another agent's* API |

**agentlanes fixes all four with one command and no config.**

## Try it in 30 seconds

```sh
npm install -g agentlanes
agentlanes demo               # creates ./agentlanes-demo, a tiny web + api + SQLite app
cd agentlanes-demo
agentlanes new feat-a         # a lane: own worktree, ports, .env and database
agentlanes run feat-a '--' npm start
```

Keep the quotes around `--` in PowerShell so agentlanes receives the command separator.

Open http://localhost:4100. Run `npm start` in the main folder too, and both copies run side by side on :3000 and :4100, each with its own data. (The demo app needs Node 22.5+; agentlanes itself works on Node 18+.)

## Install

```sh
npm install -g agentlanes
```

Check your setup any time with `agentlanes doctor`.

## Use it in your project

**1. Create a lane** for each task or agent. See what would happen first with `--dry-run`:

```sh
cd ~/code/shop
agentlanes new feat-login --dry-run
agentlanes new feat-login
```

**2. Work in it.** Start your dev server through `agentlanes run`, or start an agent right away:

```sh
agentlanes run feat-login -- npm run dev     # PORT=4100, API on 4101, own database
agentlanes new fix-cart --run "claude"       # new lane + agent in one go
```

**3. Clean up** when the work is merged:

```sh
agentlanes rm fix-cart --delete-branch       # worktree, lane database and ports are gone
```

Typing `agentlanes` on its own shows the lanes of the repo you are in.

## What a lane gets

| | What happens |
|---|---|
| 🌳 **Worktree** | `git worktree add ../shop.lanes/<name>` on a new branch |
| 🔌 **Ports** | a block of 10 free ports (lane 1: 4100-4109, lane 2: 4110-4119, ...), checked against all lanes on the machine *and* the OS |
| 📄 **.env files** | every untracked `.env*` file in the repo is copied, also in monorepo subfolders (`.env.example` and friends are skipped) |
| ✏️ **Port rewriting** | `PORT=3000`, `API_PORT=3001`, `http://localhost:3001/api`, `127.0.0.1:5173` ... all move into the lane's block, **consistently across files**, so the web app still finds *its own* API |
| 🐘 **Postgres** | `DATABASE_URL=.../shop` becomes `.../shop_lane_fix_cart`, a full copy of your dev data |
| 🟥 **Redis** | `redis://localhost:6379/0` becomes `/1`, `/2`, ... |
| 🗃️ **SQLite** | untracked `*.db` / `*.sqlite` files are copied |
| 🏷️ **Variables** | `LANE_NAME`, `LANE_INDEX`, `LANE_PORT`, `LANE_PORTS`, `PORT` inside `agentlanes run` |
| 🛠️ **Setup** | your `setup` commands (`npm ci`, `prisma migrate deploy`, ...) run inside the new lane |

Your main checkout is never touched. Shared servers (Postgres 5432, Redis 6379, MySQL, Mongo, Kafka, ...) keep their port: the lane gets its own *database* on the same server instead of a second server.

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

### Cursor, Codex, Conductor and other tools that make their own worktrees

Run `agentlanes adopt` inside the worktree. It sets up ports, env files and database for the worktree you are in and is safe to run twice. For Cursor's parallel agents, put it in `.cursor/worktrees.json`:

```json
{ "setup-worktree": ["agentlanes adopt"] }
```

### Tell the agent about it

Add one line to `AGENTS.md` (or your agent's instructions file):

```md
Start servers with `agentlanes run -- <command>`. `agentlanes info` shows this worktree's ports and database.
```

## Commands

| Command | What it does |
|---|---|
| `agentlanes new <name>` | create a lane. Options: `--base <ref>`, `--branch <b>`, `--run <cmd>`, `--dry-run`, `--no-setup` |
| `agentlanes adopt [name]` | turn the worktree you are in into a lane |
| `agentlanes ls` | list lanes of this repo; ● marks lanes whose dev server is running (`--all` for every repo, `--json`) |
| `agentlanes info [name]` | ports, databases and path of a lane (`--json`) |
| `agentlanes run [name] -- <cmd>` | run a command with the lane's variables |
| `agentlanes open [name]` | open the lane's app in the browser (`--path /admin`, `--port vite`, `--print`) |
| `agentlanes sync [name]` | you changed `.env` in the main checkout? Copy the change into the lane, keeping its ports and database (`--dry-run`) |
| `agentlanes env [name]` | print the lane's variables as `export` lines (`--fish`, `--json`) |
| `agentlanes path <name>` | print the lane's folder: `cd "$(agentlanes path fix-cart)"` |
| `agentlanes rm [names...]` | remove one or more lanes. Options: `--force`, `--delete-branch`, `--keep-db` |
| `agentlanes prune` | forget lanes whose folder was deleted by hand (`--drop-db`) |
| `agentlanes init` | write an `agentlanes.json` with the defaults |
| `agentlanes demo [dir]` | create the demo app to play with |
| `agentlanes doctor` | check git, node, psql, your config (typos in keys are flagged) and the lane registry |
| `agentlanes completion <shell>` | tab completion for bash, zsh or fish |

`[name]` defaults to the lane you are standing in. `lanes` works as a short alias. Every command has examples: `agentlanes new --help`.

**Tab completion:** `agentlanes completion bash >> ~/.bashrc` (or `zsh >> ~/.zshrc`, `fish > ~/.config/fish/completions/agentlanes.fish`). Lane names complete too.

## Configuration (optional)

Everything works without config. To change defaults, run `agentlanes init` or add `agentlanes.json` to the repo root (or an `"agentlanes"` key in `package.json`):

```jsonc
{
  "portBase": 4100,            // first port of lane 1
  "portsPerLane": 10,
  "worktreeDir": "../{repo}.lanes",
  "database": "clone",         // clone | empty | none
  "redis": true,               // per-lane redis database number
  "ports": { "vite": 5173 },   // app ports that appear in no .env file -> LANE_PORT_VITE
  "keepPorts": [8080],         // never remap these
  "remapPorts": [],            // remap these even though they look like shared servers
  "copy": ["config/master.key", "certs/*.pem"],
  "env": { "APP_NAME": "shop ({name})" },
  "setup": ["npm ci", "npx prisma migrate deploy"],
  "teardown": []
}
```

## FAQ

<details>
<summary><b>Does it change anything in my main checkout?</b></summary>

No. It only reads your `.env` files and writes rewritten copies into the new worktree.
</details>

<details>
<summary><b>Can I lose work with <code>agentlanes rm</code>?</b></summary>

`rm` refuses to delete a worktree with uncommitted changes unless you pass `--force`, and it keeps the branch unless you pass `--delete-branch`. Worktrees made by other tools (`adopt`) are never deleted, only their lane data.
</details>

<details>
<summary><b>I added a variable to my main <code>.env</code>. Do I need a new lane?</b></summary>

No. Run `agentlanes sync` inside the lane (or `agentlanes sync <name>`). The lane's `.env` files are copied again and rewritten with the same ports and databases; new ports get a free slot in the lane's block. If you edited the lane's `.env` yourself, your version is saved as `.env.bak` first. `--dry-run` shows the changes.
</details>

<details>
<summary><b>What if creating a lane fails half-way?</b></summary>

agentlanes undoes what it did: the worktree, the new branch, any database it created and the port reservation are removed, so you can fix the problem (say, Postgres was not running) and run the same command again. A failing `setup` command keeps the lane, marked `setup-failed`. Ordinary `adopt` now reports the failure instead of claiming success. After fixing the problem, enter the worktree and run `agentlanes adopt --retry-setup` (also for lanes created with `new`). This explicitly reruns **all** current setup commands from the main checkout, including any that already succeeded. Check that they are safe to repeat. AgentLanes keeps the original ports, files and databases; the commands themselves can modify data. The lane is `setting-up` during the run and `ready` only after success. A fresh `--no-setup` creation still skips hooks.

If the parent process is forcibly interrupted, the status can stay `setting-up`. Do not start duplicate hooks: first check for remaining processes and back up local changes and databases. Normal removal is blocked while setup is in progress; forced removal may discard work.
</details>

<details>
<summary><b>My app port is not in any .env file (e.g. Vite's 5173).</b></summary>

Add it under `"ports"` in `agentlanes.json`. The lane's port is then available as `LANE_PORT_VITE`, e.g. `vite --port $LANE_PORT_VITE`. If your app reads `PORT`, nothing is needed: `agentlanes run` sets it.
</details>

<details>
<summary><b>How is the Postgres database copied?</b></summary>

First with `CREATE DATABASE ... TEMPLATE` (an instant file-level copy). Postgres refuses that while your dev server is connected to the source, so agentlanes falls back to `pg_dump | psql`. ORM-only URL parameters like Prisma's `?schema=public` are kept. `psql` and `pg_dump` must be installed; set `"database": "none"` to skip this.
</details>

<details>
<summary><b>Do I need Docker?</b></summary>

No. agentlanes works with whatever you already run locally. Docker Compose support (per-lane project names) is on the roadmap.
</details>

<details>
<summary><b>Where is the lane list stored?</b></summary>

In `~/.agentlanes/registry.json` (change with `AGENTLANES_HOME`). It is shared by every repo on your machine, so two projects never get the same ports.
</details>

<details>
<summary><b>Something is off. How do I debug it?</b></summary>

Run `agentlanes doctor`, then `agentlanes new <name> --dry-run` to see exactly which files, ports and databases a lane would get. Please open an issue with that output.
</details>

## Alternatives

This space is young and moving fast. Other good tools:
[workz](https://github.com/rohansx/workz),
[worktree-compose](https://github.com/mostafasudo/worktree-compose) (Docker Compose focused),
[portmux](https://github.com/YTakahashii/portmux).
agentlanes aims to be the smallest one: no Docker, no daemon, no dependencies, and it edits the `.env` files your app already reads instead of asking you to change how you start it.

## Roadmap

- [ ] MySQL / MariaDB cloning
- [ ] Docker Compose: per-lane project name and published ports
- [ ] `agentlanes up`: start the lane's dev processes from a Procfile
- [ ] Local `https://<lane>.localhost` proxy
- [ ] Windows CI

Ideas and PRs welcome, see [CONTRIBUTING.md](CONTRIBUTING.md) and the [changelog](CHANGELOG.md). If agentlanes saves you a port collision, a ⭐ helps others find it.

## License

The [project license](LICENSE) covers the original project material. You may use, modify, redistribute and sell the software, including commercially. The first CHF 10,000 of revenue from the software per provider, project and calendar year is royalty-free. A 5% royalty is due on the portion above that amount. CHF 12,000 in revenue therefore results in a CHF 100 royalty. When redistributing, retain credit to Andrin Maag (Momik-jpg), other copyright notices and the license text. Use must comply with applicable law. The material is provided without warranty or liability to the extent permitted by law.
