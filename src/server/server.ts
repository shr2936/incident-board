import { createServer } from 'node:http';
import { createApp } from './app';
import type { Config } from './config';
import type { Db } from './db';
import { Hub } from './realtime';

export function createBoardServer(db: Db, config: Config) {
  const hub = new Hub(db, config.sessionSecret);
  const http = createServer(createApp(db, hub, config));
  hub.attach(http);
  return {
    http,
    hub,
    async close(): Promise<void> {
      hub.close();
      http.closeAllConnections();
      await new Promise((done) => http.close(done));
    },
  };
}
