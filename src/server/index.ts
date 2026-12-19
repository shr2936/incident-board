import { loadConfig } from './config';
import { openDb } from './db';
import { seedDemoIncidents, seedDemoUsers } from './seed';
import { createBoardServer } from './server';

try {
  process.loadEnvFile();
} catch (err) {
  // No .env file is fine: the real environment and development defaults apply.
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
}

const config = loadConfig();
const db = openDb(config.dbPath);
if (config.seedDemo && (await seedDemoUsers(db))) {
  seedDemoIncidents(db);
  console.log('Seeded DEMO-ONLY accounts (demo-commander, demo-responder, demo-viewer).');
}

const server = createBoardServer(db, config);
server.http.listen(config.port, () => console.log(`Incident board on http://localhost:${config.port}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await server.close();
    db.close();
    process.exit(0);
  });
}
