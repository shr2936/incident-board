import type { IncomingMessage } from 'node:http';

/**
 * Cross-site defence for cookie-authenticated requests. Browsers always send Origin on
 * WebSocket upgrades and cross-origin writes, and a page cannot forge it. A request with
 * no Origin is not from a browser page, so it carries no ambient cookie to abuse.
 */
export function isSameOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
