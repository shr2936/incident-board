import { defineConfig } from '@playwright/test';

const port = 8141;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  use: { baseURL: `http://localhost:${port}`, trace: 'retain-on-failure' },
  // Builds the client and starts the app the same way `npm start` does, on a throwaway database.
  webServer: {
    command: 'npm run build && npm start',
    url: `http://localhost:${port}/api/config`,
    env: { PORT: String(port), DB_PATH: ':memory:', SEED_DEMO: 'true', NODE_ENV: 'development' },
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
