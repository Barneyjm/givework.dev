import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { apiUrl, saveConfig } from './config.js';

// `givework login` — browser-based OAuth with a loopback callback (no copy-paste).
// We start a one-shot local HTTP server, open the browser to the control plane's
// /auth/github/login?cli=<port>&nonce=<nonce>, and the server-side callback
// redirects the minted dev token straight back to
// http://127.0.0.1:<port>/callback?token=…&nonce=<nonce>
//
// The nonce is what makes the loopback server safe to leave listening. Any web
// page open in the user's browser can make a request to 127.0.0.1:<port> — and
// without the nonce, the first `GET /callback?token=…` to arrive was taken as
// the sign-in, so a page could hand this CLI a token for the PAGE AUTHOR's
// account and have the volunteer's donated work booked to it. The nonce is
// random, made here, sent to the control plane (which keeps it in an HttpOnly
// cookie and returns it on the redirect), and never visible to another page;
// a callback without the right one is refused and the CLI keeps waiting.

/** Best-effort: open a URL in the user's default browser. */
function openBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {}); // swallow — we print the URL as a fallback anyway
    child.unref();
  } catch {
    /* fall back to the printed URL */
  }
}

const SUCCESS_HTML = `<!doctype html><meta charset="utf-8"><title>Givework</title>
<body style="font:16px system-ui,sans-serif;max-width:540px;margin:4rem auto;text-align:center">
<h1>✓ Signed in</h1><p>You can close this tab and return to your terminal.</p></body>`;

const TIMEOUT_MS = 120_000;

/** A fresh login nonce: 32 random bytes, URL-safe. */
export function newLoginNonce(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * What the loopback server should do with one incoming request URL:
 *   - 'ignore'  — not the callback path (404);
 *   - 'reject'  — a callback with no token, or without OUR nonce (400, keep
 *                 listening: it did not come from the sign-in we started);
 *   - a token   — the genuine redirect; finish the login with it.
 * Pure, so the acceptance rule is testable without sockets.
 */
export function readLoginCallback(
  requestUrl: string,
  expectedNonce: string,
): { action: 'ignore' } | { action: 'reject' } | { action: 'accept'; token: string } {
  const reqUrl = new URL(requestUrl, 'http://127.0.0.1');
  if (reqUrl.pathname !== '/callback') return { action: 'ignore' };
  const token = reqUrl.searchParams.get('token');
  const nonce = reqUrl.searchParams.get('nonce') ?? '';
  const got = Buffer.from(nonce);
  const want = Buffer.from(expectedNonce);
  const nonceOk = got.length === want.length && timingSafeEqual(got, want);
  return token && nonceOk ? { action: 'accept', token } : { action: 'reject' };
}

/** Run the loopback server until it captures a token (or times out). */
export function awaitToken(
  base: string,
  hooks: { open?: (url: string) => void; timeoutMs?: number } = {},
): Promise<string> {
  const nonce = newLoginNonce();
  return new Promise<string>((resolve, reject) => {
    let server: Server;
    const timer = setTimeout(() => {
      server.close();
      reject(new Error('login timed out after 2 minutes'));
    }, hooks.timeoutMs ?? TIMEOUT_MS);

    const settle = (fn: () => void) => {
      clearTimeout(timer);
      server.close();
      fn();
    };

    server = createServer((req, res) => {
      const cb = readLoginCallback(req.url ?? '/', nonce);
      if (cb.action === 'ignore') {
        res.writeHead(404).end();
        return;
      }
      const ok = cb.action === 'accept';
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html' });
      res.end(ok ? SUCCESS_HTML : 'Not the sign-in this terminal is waiting for.');
      // Only settle on the genuine redirect. A /callback hit without a token or
      // without our nonce (browser prefetch, an extension, a port scanner, a
      // hostile page) must NOT abort the flow or be believed — keep listening
      // and let the timeout be the only failure path.
      if (cb.action === 'accept') settle(() => resolve(cb.token));
    });

    server.on('error', (err) => settle(() => reject(err)));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const loginUrl = `${base}/auth/github/login?cli=${port}&nonce=${nonce}`;
      console.log(`Opening your browser to sign in…\nIf it doesn't open, visit:\n  ${loginUrl}\n`);
      (hooks.open ?? openBrowser)(loginUrl);
    });
  });
}

export async function login(): Promise<void> {
  const base = apiUrl();
  const token = await awaitToken(base);
  saveConfig({ apiUrl: base, token });
  console.log('✓ Logged in. Token saved to ~/.givework/config.json');
}
