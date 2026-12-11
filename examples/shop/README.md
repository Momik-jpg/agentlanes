# agentlanes demo shop

A two-service app (web on `PORT`, api on `API_PORT`, SQLite database) that breaks
the moment you run two copies of it. Create it with:

```sh
agentlanes demo        # creates ./agentlanes-demo with this app as a git repo
```

Needs Node 22.5 or newer (for the built-in `node:sqlite`).
