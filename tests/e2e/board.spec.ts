import { expect, test, type Browser, type Page } from '@playwright/test';

/** Sits between a page and the server's socket so a test can stall or cut that one connection. */
async function controllableNetwork(page: Page) {
  const network = {
    offline: false,
    holdOps: false,
    held: [] as (() => void)[],
    cut: () => {},
    release() {
      this.holdOps = false;
      this.held.splice(0).forEach((send) => send());
    },
  };
  await page.routeWebSocket(/\/ws$/, (socket) => {
    if (network.offline) return void socket.close();
    const server = socket.connectToServer();
    network.cut = () => {
      network.offline = true;
      void socket.close();
      void server.close();
    };
    socket.onMessage((message) => {
      if (network.holdOps && String(message).includes('"kind":"op"')) network.held.push(() => server.send(message));
      else server.send(message);
    });
  });
  return network;
}

async function signIn(browser: Browser, username: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const network = await controllableNetwork(page);
  await page.goto('/');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill('demo-only-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('status')).toHaveText('Live');
  return { context, page, network };
}

const card = (page: Page, column: string, title: string) =>
  page.getByRole('region', { name: column }).getByRole('button', { name: title });
const panel = (page: Page) => page.getByRole('complementary', { name: 'Incident details' });

async function createIncident(page: Page, title: string) {
  await page.getByLabel('Title').fill(title);
  await page.getByRole('button', { name: 'Open incident' }).click();
}

test('two people work the same board: sync, presence, permissions, conflict and reconnect', async ({ browser }) => {
  const commander = await signIn(browser, 'demo-commander');
  const responder = await signIn(browser, 'demo-responder');
  const title = `Queue backlog ${Date.now()}`;

  await test.step('presence and live creation', async () => {
    await expect(commander.page.getByRole('list', { name: 'People online' })).toContainText('Robin');
    await createIncident(commander.page, title);
    await expect(card(responder.page, 'open', title)).toBeVisible();
    await card(responder.page, 'open', title).click();
    await expect(card(commander.page, 'open', title)).toContainText('Viewing: Robin');
  });

  await test.step('notes reach an open timeline and controls follow the role', async () => {
    await card(commander.page, 'open', title).click();
    await panel(responder.page).getByLabel('Note').fill('Consumers are stuck on one partition');
    await panel(responder.page).getByRole('button', { name: 'Add note' }).click();
    await expect(panel(commander.page)).toContainText('Consumers are stuck on one partition');
    await expect(panel(responder.page).getByLabel('Severity')).toBeDisabled();
    await expect(panel(commander.page).getByLabel('Severity')).toBeEnabled();
  });

  await test.step('a stale edit is shown optimistically, then rolled back with a notice', async () => {
    responder.network.holdOps = true;
    await panel(responder.page).getByLabel('Status').selectOption('mitigated');
    await expect(card(responder.page, 'mitigated', title)).toContainText('Saving');
    await panel(commander.page).getByLabel('Status').selectOption('investigating');
    await expect(card(responder.page, 'investigating', title)).toBeVisible();
    responder.network.release();

    await expect(responder.page.getByText('was changed by someone else first')).toBeVisible();
    await expect(card(commander.page, 'investigating', title)).toBeVisible();
    await responder.page.getByRole('button', { name: 'Apply my change anyway' }).click();
    await expect(card(commander.page, 'mitigated', title)).toBeVisible();
  });

  await test.step('after a dropped connection the client catches up and sends queued work once', async () => {
    responder.network.cut();
    await expect(responder.page.getByRole('status')).not.toHaveText('Live');
    await panel(responder.page).getByLabel('Note').fill('Written while offline');
    await panel(responder.page).getByRole('button', { name: 'Add note' }).click();
    await expect(panel(responder.page)).toContainText('Sending note');
    const missed = `${title} follow-up`;
    await createIncident(commander.page, missed);
    await expect(card(commander.page, 'open', missed)).toBeVisible();
    await expect(card(responder.page, 'open', missed)).toHaveCount(0);

    responder.network.offline = false;
    await expect(responder.page.getByRole('status')).toHaveText('Live');
    await expect(card(responder.page, 'open', missed)).toBeVisible();
    await expect(panel(commander.page).getByText('Written while offline')).toHaveCount(1);
    await expect(panel(responder.page)).not.toContainText('Sending note');
  });

  await test.step('signing out ends the session', async () => {
    await responder.page.getByRole('button', { name: 'Sign out' }).click();
    await expect(responder.page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(commander.page.getByRole('list', { name: 'People online' })).not.toContainText('Robin');
    await responder.page.reload();
    await expect(responder.page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  });

  await commander.context.close();
  await responder.context.close();
});
