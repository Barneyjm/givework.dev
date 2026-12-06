import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, pool } from '../src/db.js';
import { shouldAutoVerify } from '../src/oauth.js';
import { app } from '../src/server.js';
import {
  createDev,
  createTarget,
  createTask,
  getBudgetRow,
  mintAdminToken,
  mintDevToken,
  resetDb,
  setBudget,
  setVerified,
} from './helpers.js';

afterAll(closePool);

describe('shouldAutoVerify (GitHub-signal policy)', () => {
  const old = '2015-01-01T00:00:00Z';
  const base = { id: 1, login: 'x', email: null, createdAt: old, publicRepos: 3, followers: 1 };
  it('verifies an established account with a public footprint', () => {
    expect(shouldAutoVerify(base)).toBe(true);
  });
  it('rejects a brand-new account (under the age bar)', () => {
    const now = new Date('2020-01-15T00:00:00Z').getTime();
    expect(shouldAutoVerify({ ...base, createdAt: '2020-01-01T00:00:00Z' }, { now })).toBe(false);
  });
  it('rejects an old account with zero public footprint', () => {
    expect(shouldAutoVerify({ ...base, publicRepos: 0, followers: 0 })).toBe(false);
  });
  it('rejects when createdAt is missing (incomplete GitHub data → conservative)', () => {
    expect(shouldAutoVerify({ ...base, createdAt: null })).toBe(false);
  });
  it('honors a custom minimum age', () => {
    const now = new Date('2015-02-01T00:00:00Z').getTime(); // ~31 days old
    expect(shouldAutoVerify(base, { now, minAgeDays: 90 })).toBe(false);
    expect(shouldAutoVerify(base, { now, minAgeDays: 7 })).toBe(true);
  });
});

function req(path: string, init?: RequestInit) {
  return app.fetch(new Request(`http://test${path}`, init));
}
const bearer = (t: string) => ({
  authorization: `Bearer ${t}`,
  'content-type': 'application/json',
});

beforeEach(async () => {
  await resetDb();
  process.env.GITHUB_CLIENT_ID = 'test-client-id';
  process.env.GITHUB_CLIENT_SECRET = 'test-client-secret';
});

// ---------------------------------------------------------------------------
// GitHub OAuth sign-in
// ---------------------------------------------------------------------------

/** Drive the login route, then the callback, stubbing GitHub's HTTP calls. */
async function signInWithGitHub(ghUser: {
  id: number;
  login: string;
  email?: string | null;
  created_at?: string;
  public_repos?: number;
  followers?: number;
}) {
  // 1. Login -> 302 with a state param + a matching state cookie.
  const login = await req('/auth/github/login');
  expect(login.status).toBe(302);
  const location = new URL(login.headers.get('location')!);
  const state = location.searchParams.get('state')!;
  const setCookie = login.headers.get('set-cookie') ?? '';
  expect(setCookie).toContain(`gw_oauth_state=${state}`);

  // 2. Stub GitHub: code exchange + user lookup.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('login/oauth/access_token')) {
      return new Response(JSON.stringify({ access_token: 'gho_test' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/user')) {
      return new Response(
        JSON.stringify({
          id: ghUser.id,
          login: ghUser.login,
          email: ghUser.email ?? null,
          created_at: ghUser.created_at, // omitted → not auto-verified
          public_repos: ghUser.public_repos ?? 0,
          followers: ghUser.followers ?? 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/user/emails')) {
      return new Response(
        JSON.stringify([
          { email: `${ghUser.login}@users.noreply.github.com`, primary: true, verified: true },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const cb = await req(`/auth/github/callback?code=abc&state=${state}`, {
      headers: { cookie: `gw_oauth_state=${state}` },
    });
    return cb;
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** Pull the dev token out of the success page's `export GIVEWORK_TOKEN=...` line. */
function tokenFromPage(html: string): string {
  const m = html.match(/GIVEWORK_TOKEN=(?:<span class="tok">)?([A-Za-z0-9._-]+)/);
  if (!m) throw new Error('no token in page');
  return m[1];
}

describe('GitHub OAuth sign-in', () => {
  it('creates a dev and issues a working token on callback', async () => {
    const res = await signInWithGitHub({ id: 4242, login: 'octocat' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('@octocat');

    const { rows } = await pool.query(`SELECT id, github_id, github_handle, verified FROM devs`);
    expect(rows.length).toBe(1);
    expect(rows[0].github_handle).toBe('octocat');
    expect(Number(rows[0].github_id)).toBe(4242);
    expect(rows[0].verified).toBe(false); // no qualifying GitHub signal → not auto-verified

    // The minted token authenticates against a real dev route.
    const token = tokenFromPage(html);
    const me = await req('/devs/me', { headers: bearer(token) });
    expect(me.status).toBe(200);
    expect(((await me.json()) as any).github_handle).toBe('octocat');
  });

  it('auto-verifies an established GitHub account on sign-in', async () => {
    await signInWithGitHub({
      id: 777,
      login: 'veteran',
      created_at: '2014-05-01T00:00:00Z',
      public_repos: 12,
      followers: 30,
    });
    const { rows } = await pool.query(`SELECT verified FROM devs WHERE github_id = 777`);
    expect(rows[0].verified).toBe(true); // GitHub identity is the verification
  });

  it('does not auto-verify a brand-new throwaway account', async () => {
    const recent = new Date(Date.now() - 2 * 86_400_000).toISOString(); // 2 days old
    await signInWithGitHub({
      id: 888,
      login: 'throwaway',
      created_at: recent,
      public_repos: 0,
      followers: 0,
    });
    const { rows } = await pool.query(`SELECT verified FROM devs WHERE github_id = 888`);
    expect(rows[0].verified).toBe(false);
  });

  it('rejects a state mismatch (401) — CSRF guard', async () => {
    const login = await req('/auth/github/login');
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    // Cookie carries a different state than the query param.
    const res = await req(`/auth/github/callback?code=abc&state=${state}`, {
      headers: { cookie: `gw_oauth_state=someone-elses-state` },
    });
    expect(res.status).toBe(401);
  });

  it('reuses the same dev row on a second login (upsert on github_id/handle)', async () => {
    await signInWithGitHub({ id: 99, login: 'repeat' });
    await signInWithGitHub({ id: 99, login: 'repeat' });
    const { rows } = await pool.query(`SELECT id FROM devs`);
    expect(rows.length).toBe(1);
  });

  it('handles a GitHub username rename without a unique-constraint error', async () => {
    await signInWithGitHub({ id: 1234, login: 'oldname' });
    // Same github_id, new handle — must update the existing row, not fail on
    // UNIQUE(github_id).
    const res = await signInWithGitHub({ id: 1234, login: 'newname' });
    expect(res.status).toBe(200);
    const { rows } = await pool.query(`SELECT github_handle FROM devs WHERE github_id = 1234`);
    expect(rows.length).toBe(1);
    expect(rows[0].github_handle).toBe('newname');
  });

  it('adopts a pre-existing admin-seeded dev with the same handle', async () => {
    const seeded = await createDev('seeded-handle'); // github_id NULL
    const res = await signInWithGitHub({ id: 555, login: 'seeded-handle' });
    expect(res.status).toBe(200);
    const { rows } = await pool.query(`SELECT id, github_id FROM devs`);
    expect(rows.length).toBe(1); // adopted, not duplicated
    expect(rows[0].id).toBe(seeded);
    expect(Number(rows[0].github_id)).toBe(555);
  });

  // F11 (handle reuse): the numeric github_id is the identity. A handle that
  // another row still holds from before its owner renamed must not 500 the
  // sign-in of whoever has the handle now.
  it('a new account that took over a released handle signs in; the stale row gives the handle up', async () => {
    expect((await signInWithGitHub({ id: 100, login: 'recycled' })).status).toBe(200);
    // Account 100 renames on GitHub and never signs in here again; account 200
    // registers the freed handle and signs in.
    const res = await signInWithGitHub({ id: 200, login: 'recycled' });
    expect(res.status).toBe(200);
    const { rows } = await pool.query(
      `SELECT github_id::int AS github_id, github_handle FROM devs ORDER BY github_id`,
    );
    expect(rows).toEqual([
      { github_id: 100, github_handle: 'gh_100' }, // placeholder: not a valid GitHub handle
      { github_id: 200, github_handle: 'recycled' },
    ]);
    // The old owner gets a real handle back on their next sign-in.
    expect((await signInWithGitHub({ id: 100, login: 'renamed-away' })).status).toBe(200);
    const again = await pool.query(`SELECT github_handle FROM devs WHERE github_id = 100`);
    expect(again.rows[0].github_handle).toBe('renamed-away');
  });

  it('an existing account that renames INTO a handle another row still holds signs in (case-insensitively)', async () => {
    await signInWithGitHub({ id: 300, login: 'Old-Owner' });
    await signInWithGitHub({ id: 400, login: 'someone' });
    // 300 has renamed away on GitHub; 400 renames to the freed handle.
    const res = await signInWithGitHub({ id: 400, login: 'old-owner' });
    expect(res.status).toBe(200);
    const { rows } = await pool.query(
      `SELECT github_id::int AS github_id, github_handle FROM devs ORDER BY github_id`,
    );
    expect(rows).toEqual([
      { github_id: 300, github_handle: 'gh_300' },
      { github_id: 400, github_handle: 'old-owner' },
    ]);
  });

  it('never hands a row already tied to one GitHub account to another because the handle matches', async () => {
    const first = await signInWithGitHub({ id: 500, login: 'valuable' });
    const firstToken = tokenFromPage(await first.text());
    await pool.query(`UPDATE devs SET verified = true WHERE github_id = 500`);
    const second = await signInWithGitHub({ id: 600, login: 'valuable' });
    const secondToken = tokenFromPage(await second.text());
    // Two different devs: 600 got a NEW, unverified row — not 500's verified one.
    const me1 = (await (await req('/devs/me', { headers: bearer(firstToken) })).json()) as any;
    const me2 = (await (await req('/devs/me', { headers: bearer(secondToken) })).json()) as any;
    expect(me1.id).not.toBe(me2.id);
    expect(me1.verified).toBe(true);
    expect(me2.verified).toBe(false);
  });

  it('a signed-in account renaming onto an admin-seeded handle keeps its own row (no second adoption)', async () => {
    await signInWithGitHub({ id: 700, login: 'before' });
    const seeded = await createDev('after'); // github_id NULL
    const res = await signInWithGitHub({ id: 700, login: 'after' });
    expect(res.status).toBe(200);
    const { rows } = await pool.query(
      `SELECT id, github_id::int AS github_id, github_handle FROM devs ORDER BY github_id NULLS LAST`,
    );
    expect(rows[0]).toMatchObject({ github_id: 700, github_handle: 'after' });
    expect(rows[1].id).toBe(seeded);
    expect(rows[1].github_id).toBeNull(); // still unlinked, just moved off the handle
    expect(rows[1].github_handle).toMatch(/^seeded_[0-9a-f]{16}$/);
  });

  it('returns a configuration error when OAuth env is unset', async () => {
    delete process.env.GITHUB_CLIENT_ID;
    const res = await req('/auth/github/login');
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// Sensitivity trust gate
// ---------------------------------------------------------------------------

describe('sensitivity trust gate', () => {
  let dev: string;
  let tok: string;
  let np: string;
  let publicTask: string;
  let sensitiveTask: string;

  beforeEach(async () => {
    np = await createTarget();
    dev = await createDev('gated'); // unverified by default
    tok = await mintDevToken(dev);
    await setBudget(dev, 5000);
    publicTask = await createTask(np, { max: 500, sensitivity: 'public' });
    sensitiveTask = await createTask(np, { max: 500, sensitivity: 'sensitive' });
  });

  it('hides non-public tasks from an unverified dev in /tasks/open', async () => {
    const res = await req('/tasks/open', { headers: bearer(tok) });
    const tasks = (await res.json()) as any[];
    const ids = tasks.map((t) => t.id);
    expect(ids).toContain(publicTask);
    expect(ids).not.toContain(sensitiveTask);
  });

  it('rejects checkout of a sensitive task by an unverified dev (403)', async () => {
    const res = await req('/checkout', {
      method: 'POST',
      headers: bearer(tok),
      body: JSON.stringify({ task_id: sensitiveTask }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error).toBe('not_verified');
  });

  it('allows a verified dev to see and check out a sensitive task', async () => {
    await setVerified(dev);
    const list = await req('/tasks/open', { headers: bearer(tok) });
    expect(((await list.json()) as any[]).map((t) => t.id)).toContain(sensitiveTask);

    const res = await req('/checkout', {
      method: 'POST',
      headers: bearer(tok),
      body: JSON.stringify({ task_id: sensitiveTask }),
    });
    expect(res.status).toBe(200);
  });

  it('admin verify route flips the flag and unlocks sensitive work', async () => {
    const admin = await mintAdminToken();
    const v = await req(`/admin/devs/${dev}/verify`, { method: 'POST', headers: bearer(admin) });
    expect(v.status).toBe(200);
    expect(((await v.json()) as any).verified).toBe(true);

    const res = await req('/checkout', {
      method: 'POST',
      headers: bearer(tok),
      body: JSON.stringify({ task_id: sensitiveTask }),
    });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Self-serve budget
// ---------------------------------------------------------------------------

describe('self-serve budget', () => {
  let dev: string;
  let tok: string;

  beforeEach(async () => {
    dev = await createDev('budgeteer');
    tok = await mintDevToken(dev);
  });

  it('sets the current-period budget and reflects it in /devs/me', async () => {
    const res = await req('/devs/budget', {
      method: 'POST',
      headers: bearer(tok),
      body: JSON.stringify({ budget_cents: 2500 }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).budget_cents).toBe(2500);

    const me = await req('/devs/me', { headers: bearer(tok) });
    expect(((await me.json()) as any).budget.budget_cents).toBe(2500);
  });

  it('rejects a budget below what is already reserved (409)', async () => {
    const np = await createTarget();
    const task = await createTask(np, { max: 500 });
    await setBudget(dev, 1000);
    // Reserve 500 by checking out.
    await req('/checkout', {
      method: 'POST',
      headers: bearer(tok),
      body: JSON.stringify({ task_id: task }),
    });
    expect((await getBudgetRow(dev)).reserved_cents).toBe(500);

    const res = await req('/devs/budget', {
      method: 'POST',
      headers: bearer(tok),
      body: JSON.stringify({ budget_cents: 400 }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe('budget_below_committed');
  });

  it('rejects a negative budget (400)', async () => {
    const res = await req('/devs/budget', {
      method: 'POST',
      headers: bearer(tok),
      body: JSON.stringify({ budget_cents: -5 }),
    });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// CLI (loopback) OAuth mode — powers `givework login`
// ---------------------------------------------------------------------------

/** Stub GitHub's token-exchange + user lookup; returns a restore fn. */
function stubGitHubFetch(ghUser: { id: number; login: string }) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('login/oauth/access_token')) {
      return new Response(JSON.stringify({ access_token: 'gho_test' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/user')) {
      return new Response(JSON.stringify({ id: ghUser.id, login: ghUser.login, email: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/user/emails')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}

describe('GitHub OAuth — CLI (loopback) mode', () => {
  it('login?cli=<port> sets the cli-port cookie', async () => {
    const login = await req('/auth/github/login?cli=49160');
    expect(login.status).toBe(302);
    expect(login.headers.get('set-cookie') ?? '').toContain('gw_cli_port=49160');
  });

  it('callback 302-redirects the token to http://127.0.0.1:<port>/callback', async () => {
    const login = await req('/auth/github/login?cli=49160');
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const restore = stubGitHubFetch({ id: 7, login: 'cliuser' });
    try {
      const cb = await req(`/auth/github/callback?code=abc&state=${state}`, {
        headers: { cookie: `gw_oauth_state=${state}; gw_cli_port=49160` },
      });
      expect(cb.status).toBe(302);
      expect(cb.headers.get('location') ?? '').toMatch(
        /^http:\/\/127\.0\.0\.1:49160\/callback\?token=.+/,
      );
    } finally {
      restore();
    }
  });

  it('ignores an out-of-range cli port (no cookie set)', async () => {
    const login = await req('/auth/github/login?cli=80'); // privileged port -> rejected
    const cookies = login.headers.get('set-cookie') ?? '';
    expect(cookies).not.toContain('gw_cli_port=80');
    // Not just "not set": a login that is not CLI mode CLEARS any leftover.
    expect(cookies).toMatch(/gw_cli_port=;[^,]*Max-Age=0/);
  });

  // F8: the loopback redirect must carry the CLI's own nonce, or the CLI has
  // no way to tell it from a request some other page made to its port.
  it('login?cli=<port>&nonce=<n> stores the nonce and the callback returns it to the CLI', async () => {
    const nonce = 'n0nce-ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789';
    const login = await req(`/auth/github/login?cli=49160&nonce=${nonce}`);
    const cookies = login.headers.get('set-cookie') ?? '';
    expect(cookies).toContain('gw_cli_port=49160');
    expect(cookies).toContain(`gw_cli_nonce=${nonce}`);
    expect(cookies).toMatch(/gw_cli_nonce=[^;]+;[^,]*HttpOnly/);

    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const restore = stubGitHubFetch({ id: 71, login: 'noncecli' });
    try {
      const cb = await req(`/auth/github/callback?code=abc&state=${state}`, {
        headers: {
          cookie: `gw_oauth_state=${state}; gw_cli_port=49160; gw_cli_nonce=${nonce}`,
        },
      });
      expect(cb.status).toBe(302);
      const loc = new URL(cb.headers.get('location')!);
      expect(loc.origin).toBe('http://127.0.0.1:49160');
      expect(loc.searchParams.get('nonce')).toBe(nonce);
      expect(loc.searchParams.get('token')).toBeTruthy();
      // The redirect carries the bearer token: never cacheable, and the
      // one-shot cookies are cleared.
      expect(cb.headers.get('cache-control')).toBe('no-store');
      const cleared = cb.headers.get('set-cookie') ?? '';
      expect(cleared).toMatch(/gw_cli_port=;[^,]*Max-Age=0/);
      expect(cleared).toMatch(/gw_cli_nonce=;[^,]*Max-Age=0/);
    } finally {
      restore();
    }
  });

  it('a malformed nonce is never echoed into the loopback redirect', async () => {
    for (const bad of ['short', 'has%20space-aaaaaaaaaaaaaaaaaaaa', `${'a'.repeat(20)}%26x%3D1`]) {
      const login = await req(`/auth/github/login?cli=49160&nonce=${bad}`);
      const cookies = login.headers.get('set-cookie') ?? '';
      expect(cookies).not.toMatch(/gw_cli_nonce=[^;]/); // only ever the clearing form
    }
    // …and a hand-planted cookie with a bad value is ignored by the callback.
    const login = await req('/auth/github/login?cli=49160');
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const restore = stubGitHubFetch({ id: 72, login: 'badnonce' });
    try {
      const cb = await req(`/auth/github/callback?code=abc&state=${state}`, {
        headers: { cookie: `gw_oauth_state=${state}; gw_cli_port=49160; gw_cli_nonce=x&y=1` },
      });
      const loc = cb.headers.get('location') ?? '';
      expect(loc).toMatch(/^http:\/\/127\.0\.0\.1:49160\/callback\?token=[^&]+$/);
    } finally {
      restore();
    }
  });

  it('an old CLI that sends no nonce still gets its token (tolerated for now)', async () => {
    const login = await req('/auth/github/login?cli=49160');
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const restore = stubGitHubFetch({ id: 73, login: 'oldcli' });
    try {
      const cb = await req(`/auth/github/callback?code=abc&state=${state}`, {
        headers: { cookie: `gw_oauth_state=${state}; gw_cli_port=49160` },
      });
      expect(cb.status).toBe(302);
      expect(cb.headers.get('location') ?? '').toMatch(
        /^http:\/\/127\.0\.0\.1:49160\/callback\?token=[^&]+$/,
      );
    } finally {
      restore();
    }
  });

  it('a browser login (no ?cli=) clears a cli-port cookie left by an abandoned CLI login', async () => {
    const login = await req('/auth/github/login', {
      headers: { cookie: 'gw_cli_port=49160; gw_cli_nonce=leftover-leftover-leftover' },
    });
    const cookies = login.headers.get('set-cookie') ?? '';
    expect(cookies).toMatch(/gw_cli_port=;[^,]*Max-Age=0/);
    expect(cookies).toMatch(/gw_cli_nonce=;[^,]*Max-Age=0/);
  });

  it('every callback clears the cli cookies — a failed one too', async () => {
    const cb = await req('/auth/github/callback?code=abc&state=wrong', {
      headers: {
        cookie: 'gw_oauth_state=right; gw_cli_port=49160; gw_cli_nonce=abcdefghijklmnopqrstu',
      },
    });
    expect(cb.status).toBe(401);
    const cleared = cb.headers.get('set-cookie') ?? '';
    expect(cleared).toMatch(/gw_cli_port=;[^,]*Max-Age=0/);
    expect(cleared).toMatch(/gw_cli_nonce=;[^,]*Max-Age=0/);
    expect(cb.headers.get('cache-control')).toBe('no-store');
  });

  it('without a cli cookie, callback still renders the HTML token page', async () => {
    const login = await req('/auth/github/login');
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const restore = stubGitHubFetch({ id: 8, login: 'webuser' });
    try {
      const cb = await req(`/auth/github/callback?code=abc&state=${state}`, {
        headers: { cookie: `gw_oauth_state=${state}` },
      });
      expect(cb.status).toBe(200);
      expect(cb.headers.get('content-type') ?? '').toContain('text/html');
    } finally {
      restore();
    }
  });

  // F10: the page that prints the bearer token.
  it('the token page is no-store and loads no script at all, analytics configured or not', async () => {
    const prev = process.env.POSTHOG_PROJECT_TOKEN;
    process.env.POSTHOG_PROJECT_TOKEN = 'phc_test_public_ingest_key';
    const login = await req('/auth/github/login');
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const restore = stubGitHubFetch({ id: 9, login: 'pageuser' });
    try {
      const cb = await req(`/auth/github/callback?code=abc&state=${state}`, {
        headers: { cookie: `gw_oauth_state=${state}` },
      });
      expect(cb.status).toBe(200);
      expect(cb.headers.get('cache-control')).toBe('no-store');
      const html = await cb.text();
      expect(html).toContain('GIVEWORK_TOKEN='); // it IS the token page
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toContain('posthog');
      expect(html).not.toContain('analytics-config');
    } finally {
      restore();
      if (prev === undefined) delete process.env.POSTHOG_PROJECT_TOKEN;
      else process.env.POSTHOG_PROJECT_TOKEN = prev;
    }
  });
});
