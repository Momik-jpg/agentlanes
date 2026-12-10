# Contributing

Thanks for helping! agentlanes is intentionally small: plain Node.js (18+), ES modules, **no runtime dependencies**.

```sh
git clone https://github.com/Momik-jpg/agentlanes && cd agentlanes
npm test                                   # unit + end-to-end tests (real git worktrees)
AGENTLANES_TEST_PG=postgres://postgres:postgres@localhost:5432 npm test   # also test Postgres cloning
node bin/agentlanes.js new demo --dry-run  # try it inside any repo
```

Layout:

| File | What it does |
|---|---|
| `src/envfile.js` | parse and rewrite `.env` files without losing comments or quotes |
| `src/ports.js` | port blocks and free-port checks |
| `src/files.js` | find untracked `.env`, SQLite and extra files to copy |
| `src/db.js` | Postgres clone/drop, Redis db numbers |
| `src/lane.js` | create / remove a lane |
| `src/registry.js` | machine-wide lane registry with a lock |
| `src/cli.js` | commands and output |

Before opening a PR: add a test for the behaviour you changed and run `npm test`.
