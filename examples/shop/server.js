// A tiny two-service "shop" used by `agentlanes demo`.
// web  (PORT)      -> asks the api for the user list and shows where it runs
// api  (API_PORT)  -> reads and writes a SQLite database (DATABASE_FILE)
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const { PORT = 3000, API_PORT = 3001, API_URL = 'http://localhost:3001', DATABASE_FILE = 'data/shop.db' } = process.env;
const lane = process.env.LANE_NAME || 'main checkout';
const db = new DatabaseSync(DATABASE_FILE);

http
  .createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/users') {
      const n = db.prepare('SELECT count(*) AS n FROM users').get().n;
      db.prepare('INSERT INTO users (email) VALUES (?)').run(`user${n + 1}@shop.test`);
    }
    const users = db.prepare('SELECT email FROM users ORDER BY id').all().map((u) => u.email);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ users }));
  })
  .listen(API_PORT);

http
  .createServer(async (req, res) => {
    try {
      const { users } = await (await fetch(`${API_URL}/users`, { method: req.method === 'POST' ? 'POST' : 'GET' })).json();
      res.end(`shop on :${PORT} | lane: ${lane} | api: ${API_URL} | ${users.length} users in ${DATABASE_FILE}\n`);
    } catch (e) {
      res.statusCode = 502;
      res.end(`shop on :${PORT} cannot reach its api at ${API_URL}: ${e.message}\n`);
    }
  })
  .listen(PORT, () => console.log(`shop web on http://localhost:${PORT}, api on :${API_PORT} (${lane})`));
