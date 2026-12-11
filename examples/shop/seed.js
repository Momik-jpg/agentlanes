import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

fs.mkdirSync('data', { recursive: true });
const db = new DatabaseSync('data/shop.db');
db.exec('CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT)');
if (db.prepare('SELECT count(*) AS n FROM users').get().n === 0) {
  db.exec("INSERT INTO users (email) VALUES ('ada@shop.test'), ('linus@shop.test')");
}
console.log('seeded data/shop.db');
