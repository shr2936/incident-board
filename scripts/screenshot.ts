// Regenerates docs/images from the built app with the seeded demo data. Run `npm run build` first.
import type { AddressInfo } from 'node:net';
import { chromium, expect, type Browser } from '@playwright/test';
import { openDb } from '../src/server/db';
import { seedDemoIncidents, seedDemoUsers } from '../src/server/seed';
import { createBoardServer } from '../src/server/server';

const db = openDb(':memory:');
await seedDemoUsers(db);
seedDemoIncidents(db);
const server = createBoardServer(db, {
  port: 8144,
  dbPath: ':memory:',
  sessionSecret: 'screenshot-only-secret-0123456789abcdef',
  production: false,
  seedDemo: true,
});
await new Promise<void>((done) => server.http.listen(8144, done));
const baseURL = `http://localhost:${(server.http.address() as AddressInfo).port}`;

async function signIn(browser: Browser, username: string) {
  const context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill('demo-only-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('status')).toHaveText('Live');
  return page;
}

const browser = await chromium.launch();
try {
  const commander = await signIn(browser, 'demo-commander');
  const responder = await signIn(browser, 'demo-responder');
  const title = /Checkout API/;
  await commander.getByRole('button', { name: title }).click();
  await responder.getByRole('button', { name: title }).click();
  await expect(commander.getByRole('button', { name: title })).toContainText('Viewing: Robin');
  await expect(commander.getByRole('complementary')).toContainText('Rolling back');
  await commander.screenshot({ path: 'docs/images/board.png' });

  // Force a real conflict: the responder's update is held back while the commander changes the same incident.
  const held: (() => void)[] = [];
  const late = await (await browser.newContext({ baseURL, viewport: { width: 1280, height: 520 } })).newPage();
  await late.routeWebSocket(/\/ws$/, (socket) => {
    const upstream = socket.connectToServer();
    socket.onMessage((message) => {
      if (String(message).includes('"kind":"op"')) held.push(() => upstream.send(message));
      else upstream.send(message);
    });
  });
  await late.goto('/');
  await late.getByLabel('Username').fill('demo-responder');
  await late.getByLabel('Password').fill('demo-only-password');
  await late.getByRole('button', { name: 'Sign in' }).click();
  await late.getByRole('button', { name: title }).click();
  await late.getByRole('complementary').getByLabel('Status').selectOption('mitigated');
  await commander.getByRole('complementary').getByLabel('Severity').selectOption('sev2');
  await expect(late.getByRole('button', { name: title })).toContainText('sev2');
  held.forEach((send) => send());
  await expect(late.getByText('was changed by someone else first')).toBeVisible();
  await late.screenshot({ path: 'docs/images/conflict.png' });
} finally {
  await browser.close();
  await server.close();
  db.close();
}
