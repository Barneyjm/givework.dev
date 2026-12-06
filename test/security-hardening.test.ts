import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { printable } from '../src/cli/commands.js';
import { awaitToken, readLoginCallback } from '../src/cli/login.js';
import { closePool, pool } from '../src/db.js';
import type { Executor } from '../src/executor.js';
import { type OgCache, serveOgContributor } from '../src/og/serve.js';
import {
  checkoutTask,
  getContributorProfile,
  getDevStats,
  getLeaderboard,
  getTargetProgress,
  getTargetTaskTree,
  listOpenTasks,
  MAX_DECOMPOSITION_DEPTH,
  MAX_MONTHLY_BUDGET_CENTS,
  MAX_TASK_COST_CENTS,
  normalizeDecomposition,
  publicCodeProvenance,
  submitResult,
  validateDecomposition,
} from '../src/operations.js';
import { resultsToCsv } from '../src/results.js';
import { type Backend, runLoop, type SubmitArgs } from '../src/run-loop.js';
import { submitAndVerify } from '../src/verify.js';
import {
  createDev,
  createTarget,
  createTask,
  createVerifiedTarget,
  forceLocked,
  getBudgetRow,
  getTaskRow,
  mintAdminToken,
  mintDevToken,
  resetDb,
  setBudget,
  setVerified,
} from './helpers.js';

// One file for the authorization-hardening pass, a `describe` per finding.
// (Three findings are covered where their neighbours already live instead:
// the OAuth cookie/nonce/token-page/handle-reuse cases in oauth.test.ts, the
// inbound-email DMARC and reply cases in intake-email.test.ts, and the runner
// sandbox cases in workunit.test.ts.)

afterAll(closePool);
beforeEach(resetDb);

const json = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
});
const req = (path: string, init?: RequestInit, env?: unknown) =>
  app.fetch(new Request(`http://test${path}`, init), env as never);

async function conjecture(slug: string): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO targets (name, kind, slug) VALUES ($1, 'conjecture', $2) RETURNING id`,
    [`Conj ${slug}`, slug],
  );
  return rows[0].id;
}

async function fundedDev(handle: string, budget = 5000): Promise<string> {
  const dev = await createDev(handle);
  await setBudget(dev, budget);
  return dev;
}

const subtask = (i: number, extra: Record<string, unknown> = {}) => ({
  title: `slice ${i}`,
  prompt: `sweep slice ${i}`,
  est_cost_cents: 5,
  max_cost_cents: 50,
  ...extra,
});

const PINNED = {
  repo: 'Barneyjm/givework-contrib',
  sha: 'a'.repeat(40),
  entrypoint: 'lean/canary/Canary.lean',
};

/** `proposer` submits a decomposition on a fresh task; returns the minted review task. */
async function propose(proposer: string, target: string, subtasks: unknown[], parentOpts = {}) {
  const parent = await createTask(target, { est: 20, max: 100, title: 'Big task', ...parentOpts });
  await checkoutTask(proposer, parent);
  const res = await submitResult(
    proposer,
    parent,
    { decomposition: { reason: 'too big', subtasks } },
    10,
    null,
    { outcome: 'decomposition', summary: 'split it' },
  );
  return { parent, res, reviewTaskId: res.review_task_id as string };
}

async function mintedFrom(contributionId: number) {
  const { rows } = await pool.query(
    `SELECT id, verify_via::text AS verify_via, spec, decomposition_depth
       FROM tasks WHERE decomposed_from = $1 ORDER BY title`,
    [contributionId],
  );
  return rows;
}

// ---------------------------------------------------------------------------
describe('F1a — nobody reviews their own decomposition proposal', () => {
  it('checkout of the review task is refused to the proposer (403) and allowed to anyone else', async () => {
    const proposer = await fundedDev('proposer');
    const peer = await fundedDev('peer');
    const target = await createTarget();
    const { reviewTaskId } = await propose(proposer, target, [subtask(0)]);

    await expect(checkoutTask(proposer, reviewTaskId)).rejects.toMatchObject({
      status: 403,
      code: 'own_proposal_review',
    });
    // Nothing moved: no reservation, task still open.
    expect((await getTaskRow(reviewTaskId)).status).toBe('open');
    expect(Number((await getBudgetRow(proposer)).reserved_cents)).toBe(0);

    await expect(checkoutTask(peer, reviewTaskId)).resolves.toMatchObject({
      task_id: reviewTaskId,
    });
  });

  it('over HTTP the refusal is a 403 with its own error code', async () => {
    const proposer = await fundedDev('proposer');
    const target = await createTarget();
    const { reviewTaskId } = await propose(proposer, target, [subtask(0)]);
    const res = await req('/checkout', {
      method: 'POST',
      headers: json(await mintDevToken(proposer)),
      body: JSON.stringify({ task_id: reviewTaskId }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('own_proposal_review');
  });

  it("the proposer's own listing never offers it (an honest runner cannot trip on the refusal)", async () => {
    const proposer = await fundedDev('proposer');
    const peer = await fundedDev('peer');
    const target = await createTarget();
    const { reviewTaskId } = await propose(proposer, target, [subtask(0)]);

    const mine = (await listOpenTasks({ devId: proposer })).map((t) => t.id);
    const theirs = (await listOpenTasks({ devId: peer })).map((t) => t.id);
    expect(mine).not.toContain(reviewTaskId);
    expect(theirs).toContain(reviewTaskId);
  });

  it('second guard: an approval submitted by the proposer publishes nothing', async () => {
    const proposer = await fundedDev('proposer');
    const target = await createTarget();
    const { res, reviewTaskId } = await propose(proposer, target, [subtask(0), subtask(1)]);

    // However the review task came to be locked to its proposer (a claim made
    // before the checkout gate existed), the publish step refuses.
    await forceLocked(reviewTaskId, proposer, `${new Date().toISOString().slice(0, 7)}-01`);
    await pool.query(
      `UPDATE dev_budgets SET reserved_cents = reserved_cents + 15 WHERE dev_id = $1`,
      [proposer],
    );
    const approve = await submitResult(
      proposer,
      reviewTaskId,
      { approve: true, reasons: 'looks great to me' },
      5,
      null,
    );
    expect(approve.published_task_ids).toEqual([]);
    expect(await mintedFrom(res.contribution_id)).toEqual([]);
  });

  it('a different contributor approving still publishes (the gate is on WHO, not on approval)', async () => {
    const proposer = await fundedDev('proposer');
    const peer = await fundedDev('peer');
    const target = await createTarget();
    const { res, reviewTaskId } = await propose(proposer, target, [subtask(0), subtask(1)]);
    await checkoutTask(peer, reviewTaskId);
    const approve = await submitResult(
      peer,
      reviewTaskId,
      { approve: true, reasons: 'ok' },
      5,
      null,
    );
    expect(approve.published_task_ids).toHaveLength(2);
    expect(await mintedFrom(res.contribution_id)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
describe('F2 — a proposal cannot mint a client-attested "machine-verified" task', () => {
  const forgedPass = {
    proof_checker: 'lean4',
    proof_checked: true,
    exit_code: 0,
    compiler_output: '',
  };

  it('verify_via proof_checker in a proposal falls back to human_review; server-decided methods survive', () => {
    const p = normalizeDecomposition(
      {
        subtasks: [
          subtask(0, { verify_via: 'proof_checker', kind: 'formalization', code: PINNED }),
          subtask(1, { verify_via: 'proof_checker' }),
          subtask(2, { verify_via: 'auto_rerun' }),
          subtask(3, { verify_via: 'replication' }),
          subtask(4, { verify_via: 'human_review' }),
          subtask(5),
        ],
      },
      100,
    );
    expect(p.subtasks.map((s) => s.verify_via)).toEqual([
      'human_review',
      'human_review',
      'auto_rerun',
      'replication',
      'human_review',
      'human_review',
    ]);
  });

  it('end to end: proposed + approved lean chunk, forged pass -> NOT verified, NOT accepted', async () => {
    const proposer = await fundedDev('proposer');
    const peer = await fundedDev('peer');
    const target = await conjecture('f2-forge');
    const { res, reviewTaskId } = await propose(proposer, target, [
      subtask(0, { verify_via: 'proof_checker', kind: 'formalization', code: PINNED }),
    ]);
    await checkoutTask(peer, reviewTaskId);
    await submitResult(peer, reviewTaskId, { approve: true, reasons: 'ok' }, 5, null);
    const [minted] = await mintedFrom(res.contribution_id);
    expect(minted.verify_via).toBe('human_review');
    expect(minted.spec.code).toMatchObject(PINNED); // still a runnable chunk

    await checkoutTask(proposer, minted.id);
    const forged = await submitAndVerify(proposer, minted.id, forgedPass, 0, { workunit: true });
    expect(forged.status).toBe('submitted'); // waits for a human
    expect(forged.verification).toBeNull();
    const v = await pool.query(`SELECT 1 FROM verifications WHERE task_id = $1`, [minted.id]);
    expect(v.rowCount).toBe(0);
  });

  it('a proposal-minted task that already carries proof_checker (minted before the fix) is held pending', async () => {
    const proposer = await fundedDev('proposer');
    const peer = await fundedDev('peer');
    const target = await conjecture('f2-legacy');
    const { res, reviewTaskId } = await propose(proposer, target, [
      subtask(0, { kind: 'formalization', code: PINNED }),
    ]);
    await checkoutTask(peer, reviewTaskId);
    await submitResult(peer, reviewTaskId, { approve: true, reasons: 'ok' }, 5, null);
    const [minted] = await mintedFrom(res.contribution_id);
    // Simulate the pre-fix row: the proposal chose the verifier.
    await pool.query(`UPDATE tasks SET verify_via = 'proof_checker' WHERE id = $1`, [minted.id]);

    await checkoutTask(proposer, minted.id);
    const forged = await submitAndVerify(proposer, minted.id, forgedPass, 0, { workunit: true });
    expect(forged.status).toBe('submitted');
    expect(forged.verification).toMatchObject({ verdict: 'pending' });
    const v = await pool.query(`SELECT verdict, verifier FROM verifications WHERE task_id = $1`, [
      minted.id,
    ]);
    expect(v.rows).toEqual([{ verdict: 'pending', verifier: 'platform' }]);
  });

  it('a PLATFORM-authored pinned chunk still auto-accepts on the lean4 verdict (the legitimate rail)', async () => {
    const dev = await fundedDev('runner');
    const target = await conjecture('f2-platform');
    const task = await createTask(target, {
      max: 20,
      kind: 'formalization',
      verify_via: 'proof_checker',
      spec: { prompt: 'compile it', code: { ...PINNED, input: {} } },
    });
    await checkoutTask(dev, task);
    const ok = await submitAndVerify(dev, task, forgedPass, 0, { workunit: true });
    expect(ok.status).toBe('accepted');
    expect(ok.verification).toMatchObject({ verdict: 'passed' });
  });
});

// ---------------------------------------------------------------------------
describe('F3 — spend numbers are bounded', () => {
  it('POST /devs/budget refuses more than MAX_MONTHLY_BUDGET_CENTS and accepts exactly it', async () => {
    const dev = await createDev('budgeteer');
    const tok = await mintDevToken(dev);
    const post = (budget_cents: unknown) =>
      req('/devs/budget', {
        method: 'POST',
        headers: json(tok),
        body: JSON.stringify({ budget_cents }),
      });
    const over = await post(MAX_MONTHLY_BUDGET_CENTS + 1);
    expect(over.status).toBe(400);
    expect(((await over.json()) as { error: string }).error).toBe('bad_input');
    expect((await post(9_007_199_254_740_991)).status).toBe(400);
    expect((await post(1e30)).status).toBe(400);
    expect(await getBudgetRow(dev)).toBeUndefined(); // nothing was written

    const max = await post(MAX_MONTHLY_BUDGET_CENTS);
    expect(max.status).toBe(200);
    expect(((await max.json()) as { budget_cents: number }).budget_cents).toBe(
      MAX_MONTHLY_BUDGET_CENTS,
    );
  });

  it('a subtask cap can never exceed the absolute per-task ceiling, whatever the parent allows', () => {
    const parentCap = MAX_TASK_COST_CENTS; // 2x this would be far above the ceiling
    const at = validateDecomposition(
      { subtasks: [subtask(0, { max_cost_cents: MAX_TASK_COST_CENTS })] },
      parentCap,
    );
    expect(at.errors).toEqual([]);
    const over = validateDecomposition(
      { subtasks: [subtask(0, { max_cost_cents: MAX_TASK_COST_CENTS + 1 })] },
      parentCap,
    );
    expect(over.proposal).toBeNull();
    expect(over.errors[0]).toMatch(/per-task ceiling/);
    // Below the ceiling the 2x-the-parent rule is unchanged.
    expect(() =>
      normalizeDecomposition({ subtasks: [subtask(0, { max_cost_cents: 200 })] }, 100),
    ).not.toThrow();
    expect(() =>
      normalizeDecomposition({ subtasks: [subtask(0, { max_cost_cents: 201 })] }, 100),
    ).toThrow(/exceeds 2x the parent/);
  });

  it('a task above the ceiling cannot be claimed, is not listed, and cannot be created by an admin', async () => {
    const dev = await createDev('whale');
    // A budget row written before the cap existed.
    await setBudget(dev, 10 * MAX_TASK_COST_CENTS);
    const target = await createTarget();
    const huge = await createTask(target, { est: 1, max: MAX_TASK_COST_CENTS + 1 });
    const fine = await createTask(target, { est: 1, max: MAX_TASK_COST_CENTS });

    await expect(checkoutTask(dev, huge)).rejects.toMatchObject({
      status: 409,
      code: 'task_cost_over_ceiling',
    });
    const listed = (await listOpenTasks({ devId: dev })).map((t) => t.id);
    expect(listed).toContain(fine);
    expect(listed).not.toContain(huge);
    await expect(checkoutTask(dev, fine)).resolves.toBeDefined();

    const admin = await mintAdminToken();
    const create = (max_cost_cents: number) =>
      req('/admin/tasks', {
        method: 'POST',
        headers: json(admin),
        body: JSON.stringify({
          target_id: target,
          title: 't',
          spec: { prompt: 'p' },
          est_cost_cents: 1,
          max_cost_cents,
          model: 'by-effort',
        }),
      });
    expect((await create(MAX_TASK_COST_CENTS + 1)).status).toBe(400);
    expect((await create(MAX_TASK_COST_CENTS)).status).toBe(200);
  });

  it(`a task ${MAX_DECOMPOSITION_DEPTH} levels deep cannot be split again; one level up still can`, async () => {
    const dev = await fundedDev('splitter');
    const target = await createTarget();

    const deep = await createTask(target, { est: 20, max: 100, title: 'deep' });
    await pool.query(`UPDATE tasks SET decomposition_depth = $2 WHERE id = $1`, [
      deep,
      MAX_DECOMPOSITION_DEPTH,
    ]);
    await checkoutTask(dev, deep);
    const refused = await submitResult(
      dev,
      deep,
      { decomposition: { reason: 'again', subtasks: [subtask(0)] } },
      10,
      null,
      { outcome: 'decomposition' },
    );
    // Salvaged like any other broken rule: booked as progress, no review task.
    expect(refused.outcome).toBe('progress');
    expect(refused.review_task_id).toBeUndefined();
    expect(refused.salvaged_decomposition?.validation_errors[0]).toMatch(/cannot be split again/);
    expect(refused.spent_applied).toBe(10);

    const shallower = await createTask(target, { est: 20, max: 100, title: 'shallower' });
    await pool.query(`UPDATE tasks SET decomposition_depth = $2 WHERE id = $1`, [
      shallower,
      MAX_DECOMPOSITION_DEPTH - 1,
    ]);
    await checkoutTask(dev, shallower);
    const allowed = await submitResult(
      dev,
      shallower,
      { decomposition: { reason: 'once more', subtasks: [subtask(0)] } },
      10,
      null,
      { outcome: 'decomposition' },
    );
    expect(allowed.outcome).toBe('decomposition');
    expect(allowed.review_task_id).toBeDefined();
  });

  it('the publish step re-checks depth (a parent that got deeper after the proposal publishes nothing)', async () => {
    const proposer = await fundedDev('proposer');
    const peer = await fundedDev('peer');
    const target = await createTarget();
    const { parent, res, reviewTaskId } = await propose(proposer, target, [subtask(0)]);
    await pool.query(`UPDATE tasks SET decomposition_depth = $2 WHERE id = $1`, [
      parent,
      MAX_DECOMPOSITION_DEPTH,
    ]);
    await checkoutTask(peer, reviewTaskId);
    const approve = await submitResult(
      peer,
      reviewTaskId,
      { approve: true, reasons: 'ok' },
      5,
      null,
    );
    expect(approve.published_task_ids).toEqual([]);
    expect(await mintedFrom(res.contribution_id)).toEqual([]);
  });

  it('public totals survive rows whose sum does not fit a BIGINT (no 500 on the public pages)', async () => {
    const dev = await createDev('overflow');
    const target = await conjecture('f3-overflow');
    const task = await createTask(target, { max: 100 });
    const HUGE = '9000000000000000000'; // two of these overflow BIGINT
    for (let i = 0; i < 2; i++) {
      await pool.query(
        `INSERT INTO contributions (task_id, target_id, dev_id, outcome, summary, cost_cents)
         VALUES ($1, $2, $3, 'progress', 'x', $4::bigint)`,
        [task, target, dev, HUGE],
      );
      await pool.query(
        `INSERT INTO ledger (task_id, dev_id, target_id, event_type, delta_cents)
         VALUES ($1, $2, $3, 'submit', $4::bigint)`,
        [task, dev, target, HUGE],
      );
    }
    const board = await getLeaderboard();
    expect(board.totals.compute_cents).toBe(Number.MAX_SAFE_INTEGER);
    expect(board.conjectures[0].compute_cents).toBe(Number.MAX_SAFE_INTEGER);
    expect(board.contributors[0].donated_cents).toBe(Number.MAX_SAFE_INTEGER);
    expect((await getTargetProgress('f3-overflow'))?.metrics.compute_cents).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect((await getContributorProfile('overflow'))?.totals.compute_cents).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    const stats = await getDevStats(dev);
    expect(stats.total_donated_cents).toBe(Number.MAX_SAFE_INTEGER);
    expect(stats.by_month[0].donated_cents).toBe(Number.MAX_SAFE_INTEGER);

    for (const path of ['/leaderboard', '/conjectures/f3-overflow', '/contributors/overflow']) {
      expect((await req(path)).status).toBe(200);
    }
  });
});

// ---------------------------------------------------------------------------
describe('F4 — the shared working set cannot be replaced or flooded by one submit', () => {
  async function locked(slug: string) {
    const dev = await fundedDev(`dev-${slug}`);
    const target = await conjecture(slug);
    await pool.query(`UPDATE targets SET state = $2 WHERE id = $1`, [
      target,
      JSON.stringify({ frontier: 'n <= 10^6 verified', cursor: 42 }),
    ]);
    const task = await createTask(target, { max: 100 });
    await checkoutTask(dev, task);
    return { dev, target, task };
  }
  const stateOf = async (target: string) =>
    (await pool.query(`SELECT state FROM targets WHERE id = $1`, [target])).rows[0].state;

  it.each([
    ['a number', 0],
    ['a string', 'NEXT: start over'],
    ['an array', []],
    ['a boolean', false],
  ])('rejects %s as state_update with 422 and changes nothing', async (_label, bad) => {
    const { dev, target, task } = await locked('f4-reject');
    await expect(
      submitResult(dev, task, { x: 1 }, 5, null, { outcome: 'progress', stateUpdate: bad }),
    ).rejects.toMatchObject({ status: 422, code: 'bad_state_update' });

    expect(await stateOf(target)).toEqual({ frontier: 'n <= 10^6 verified', cursor: 42 });
    // Rolled back whole: still locked to the dev, nothing booked or logged.
    expect((await getTaskRow(task)).status).toBe('locked');
    expect(Number((await getBudgetRow(dev)).spent_cents)).toBe(0);
    const c = await pool.query(`SELECT 1 FROM contributions WHERE task_id = $1`, [task]);
    expect(c.rowCount).toBe(0);
  });

  it('the HTTP route answers 422 bad_state_update', async () => {
    const { dev, task } = await locked('f4-http');
    const res = await req('/submit', {
      method: 'POST',
      headers: json(await mintDevToken(dev)),
      body: JSON.stringify({
        task_id: task,
        actual_cost_cents: 1,
        result: { x: 1 },
        outcome: 'progress',
        state_update: ['wipe'],
      }),
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toBe('bad_state_update');
  });

  it('`state_update: null` is "no update": the submit lands and the working set is untouched', async () => {
    const { dev, target, task } = await locked('f4-null');
    const res = await req('/submit', {
      method: 'POST',
      headers: json(await mintDevToken(dev)),
      body: JSON.stringify({
        task_id: task,
        actual_cost_cents: 1,
        result: { x: 1 },
        outcome: 'progress',
        state_update: null,
      }),
    });
    expect(res.status).toBe(200);
    expect(await stateOf(target)).toEqual({ frontier: 'n <= 10^6 verified', cursor: 42 });
  });

  it('an object update still merges per key, and $retract still removes one', async () => {
    const { dev, target, task } = await locked('f4-merge');
    await submitResult(dev, task, { x: 1 }, 5, null, {
      outcome: 'progress',
      stateUpdate: { cursor: 43, note: 'new', $retract: ['frontier'] },
    });
    expect(await stateOf(target)).toEqual({ cursor: 43, note: 'new' });
  });

  // The runner side: a refused submit loses the whole run, so a current CLI
  // never sends the shape the control plane now refuses.
  it('the runner drops a non-object state_update instead of sending a submit that would be refused', async () => {
    const submitted: SubmitArgs[] = [];
    const tasks = ['t-string', 't-array', 't-object'];
    const updates: Record<string, unknown> = {
      't-string': 'NEXT: try the other bound',
      't-array': ['a', 'b'],
      't-object': { cursor: 7 },
    };
    const open = new Set(tasks);
    const backend: Backend = {
      kind: 'fake',
      getBudget: async () => ({
        budget_cents: 100,
        reserved_cents: 0,
        spent_cents: 0,
        available_cents: 100,
      }),
      listOpenTasks: async () =>
        tasks
          .filter((id) => open.has(id))
          .map((id) => ({ id, title: id, max_cost_cents: 1, model: 'stub' })),
      checkout: async (id: string) => {
        open.delete(id);
        return {
          task_id: id,
          spec: { prompt: 'work' },
          title: id,
          model: 'stub',
          max_cost_cents: 1,
        };
      },
      submit: async (args: SubmitArgs) => {
        submitted.push(args);
        return { spent_applied: 0 };
      },
      heartbeat: async () => {},
      release: async () => {},
      close: async () => {},
    } as unknown as Backend;
    const executor = {
      execute: async (t: { task_id: string }) => ({
        result: { ok: true },
        actual_cost_cents: 0,
        raw_usage: {},
        outcome: 'progress',
        state_update: updates[t.task_id],
      }),
    } as unknown as Executor;

    const log = console.log;
    const err = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      await runLoop(backend, executor, {
        maxTasks: Number.POSITIVE_INFINITY,
        watch: false,
        intervalMs: 1,
        stopOnError: false,
      });
    } finally {
      console.log = log;
      console.error = err;
    }
    const sent = Object.fromEntries(submitted.map((a) => [a.task_id, a.state_update]));
    expect(sent).toEqual({
      't-string': undefined,
      't-array': undefined,
      't-object': { cursor: 7 },
    });
    // The work itself was still submitted for all three.
    expect(submitted.map((a) => a.result)).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
  });

  it('one submit stores at most 20 facts, each at most 500 characters', async () => {
    const { dev, target, task } = await locked('f4-facts');
    const facts = [
      'F'.repeat(5000),
      ...Array.from({ length: 200 }, (_, i) => `distinct fact number ${i}`),
    ];
    await submitResult(dev, task, { x: 1 }, 5, null, {
      outcome: 'progress',
      stateUpdate: { facts },
    });
    const { rows } = await pool.query(
      `SELECT claim FROM target_facts WHERE target_id = $1 ORDER BY id`,
      [target],
    );
    expect(rows).toHaveLength(20);
    expect(rows[0].claim).toHaveLength(500);
    expect(Math.max(...rows.map((r) => r.claim.length))).toBe(500);
  });
});

// ---------------------------------------------------------------------------
describe('F5 — stored submit fields are bounded', () => {
  const LIMIT = 64 * 1024;
  const big = (bytes: number) => ({ blob: 'x'.repeat(bytes) });
  const sizeOf = async (sql: string, id: unknown) =>
    Number((await pool.query(sql, [id])).rows[0].n);

  it('a terminal result over 64 KB is clipped with an explicit marker; the submit still books', async () => {
    const dev = await fundedDev('big-result');
    const target = await createTarget();
    const task = await createTask(target, { max: 100 });
    await checkoutTask(dev, task);
    const res = await submitResult(dev, task, big(5 * 1024 * 1024), 7, null);
    expect(res.status).toBe('submitted');
    expect(res.spent_applied).toBe(7);
    expect(res.fields_clipped).toEqual(['result']);

    const row = await getTaskRow(task);
    expect(row.result).toMatchObject({ truncated: true });
    expect(row.result.note).toMatch(/result JSON exceeded 65536 bytes/);
    expect(row.result.prefix.startsWith('{"blob":"xxx')).toBe(true);
    expect(
      await sizeOf(`SELECT octet_length(result::text) AS n FROM tasks WHERE id = $1`, task),
    ).toBeLessThan(LIMIT + 1024);
  });

  it('artifact and raw_usage are clipped the same way (contribution AND ledger rows)', async () => {
    const dev = await fundedDev('big-fields');
    const target = await createTarget();
    const task = await createTask(target, { max: 100 });
    await checkoutTask(dev, task);
    const res = await submitResult(dev, task, { ok: true }, 3, big(300_000), {
      outcome: 'progress',
      artifact: big(300_000),
    });
    expect(res.fields_clipped?.sort()).toEqual(['artifact', 'raw_usage']);
    const c = `FROM contributions WHERE id = $1`;
    expect(
      await sizeOf(`SELECT octet_length(artifact::text) AS n ${c}`, res.contribution_id),
    ).toBeLessThan(LIMIT + 1024);
    expect(
      await sizeOf(`SELECT octet_length(raw_usage::text) AS n ${c}`, res.contribution_id),
    ).toBeLessThan(LIMIT + 1024);
    expect(
      await sizeOf(
        `SELECT max(octet_length(raw_usage::text)) AS n FROM ledger WHERE task_id = $1`,
        task,
      ),
    ).toBeLessThan(LIMIT + 1024);
  });

  it('a non-terminal submit whose result becomes the inline artifact is bounded too', async () => {
    const dev = await fundedDev('big-progress');
    const target = await createTarget();
    const task = await createTask(target, { max: 100 });
    await checkoutTask(dev, task);
    const res = await submitResult(dev, task, big(300_000), 3, null, { outcome: 'progress' });
    expect(res.fields_clipped).toEqual(['result']);
    expect(
      await sizeOf(
        `SELECT octet_length(artifact::text) AS n FROM contributions WHERE id = $1`,
        res.contribution_id,
      ),
    ).toBeLessThan(LIMIT + 1024);
  });

  it('values within the bound are stored exactly as sent, with no flag', async () => {
    const dev = await fundedDev('small');
    const target = await createTarget();
    const task = await createTask(target, { max: 100 });
    await checkoutTask(dev, task);
    const result = { answer: 42, notes: ['a', 'b'], unicode: 'π ≈ 3.14159' };
    const res = await submitResult(
      dev,
      task,
      result,
      3,
      { input_tokens: 10 },
      {
        artifact: { lemma: 'x' },
        artifactUri: 'https://github.com/Barneyjm/givework-contrib/pull/7',
      },
    );
    expect(res.fields_clipped).toBeUndefined();
    expect((await getTaskRow(task)).result).toEqual(result);
    const { rows } = await pool.query(
      `SELECT artifact, artifact_uri, raw_usage FROM contributions WHERE id = $1`,
      [res.contribution_id],
    );
    expect(rows[0]).toEqual({
      artifact: { lemma: 'x' },
      artifact_uri: 'https://github.com/Barneyjm/givework-contrib/pull/7',
      raw_usage: { input_tokens: 10 },
    });
  });

  it.each([
    ['a javascript: URL', 'javascript:alert(document.cookie)'],
    ['plain http', 'http://example.com/artifact'],
    ['a data: URL', 'data:text/html,<script>1</script>'],
    ['not a URL', 'see attached'],
    ['an https URL over 2,048 characters', `https://example.com/${'a'.repeat(2100)}`],
  ])('artifact_uri: %s is dropped, not stored, and the submit still lands', async (_l, uri) => {
    const dev = await fundedDev('uri');
    const target = await createTarget();
    const task = await createTask(target, { max: 100 });
    await checkoutTask(dev, task);
    const res = await submitResult(dev, task, { ok: 1 }, 3, null, {
      outcome: 'progress',
      artifactUri: uri,
    });
    expect(res.fields_clipped).toEqual(['artifact_uri']);
    const { rows } = await pool.query(`SELECT artifact_uri FROM contributions WHERE id = $1`, [
      res.contribution_id,
    ]);
    expect(rows[0].artifact_uri).toBeNull();
  });

  it("a chunk's code.input is bounded where a proposal is validated", () => {
    const v = validateDecomposition(
      { subtasks: [subtask(0, { code: { ...PINNED, input: big(17 * 1024) } })] },
      100,
    );
    expect(v.proposal).toBeNull();
    expect(v.parseable).toBe(true); // salvageable, like any other broken rule
    expect(v.errors[0]).toMatch(/code\.input must serialize to at most 16384 bytes/);
    expect(
      validateDecomposition(
        { subtasks: [subtask(0, { code: { ...PINNED, input: { n: 8, cursor: 0 } } })] },
        100,
      ).errors,
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('F6 — the public submission form', () => {
  const submit = (body: unknown, env?: unknown, ip = '203.0.113.7') =>
    req(
      '/submissions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify(body),
      },
      env,
    );
  const valid = (from_email = 'someone@example.org') => ({
    from_email,
    subject: 'A problem',
    body: 'Is every even number greater than two the sum of two primes?',
  });

  it("a typed from_email never attaches the submission to a VERIFIED organisation's target", async () => {
    const partner = await createVerifiedTarget('director@helpful.org', 'Helpful Org');
    const res = await submit(valid('director@helpful.org'));
    expect(res.status).toBe(200);
    const { submission_id } = (await res.json()) as { submission_id: string };

    const { rows } = await pool.query(
      `SELECT r.target_id, r.sender_verified, t.verified, t.name
         FROM intake_requests r JOIN targets t ON t.id = r.target_id WHERE r.id = $1`,
      [submission_id],
    );
    expect(rows[0].target_id).not.toBe(partner);
    expect(rows[0]).toMatchObject({
      sender_verified: false,
      verified: false,
      name: 'Pending (director@helpful.org)',
    });
    // The partner's own target has no request filed under it.
    const n = await pool.query(
      `SELECT count(*)::int AS n FROM intake_requests WHERE target_id = $1`,
      [partner],
    );
    expect(n.rows[0].n).toBe(0);
  });

  it('repeat submissions from one typed address share one provisional target', async () => {
    await createVerifiedTarget('director@helpful.org');
    await submit(valid('director@helpful.org'));
    await submit(valid('director@helpful.org'));
    const { rows } = await pool.query(
      `SELECT count(DISTINCT target_id)::int AS targets, count(*)::int AS requests
         FROM intake_requests`,
    );
    expect(rows[0]).toEqual({ targets: 1, requests: 2 });
    const t = await pool.query(`SELECT count(*)::int AS n FROM targets`);
    expect(t.rows[0].n).toBe(2); // the verified partner + ONE pending target
  });

  it('the admin intake views show the submission as sender-unverified (and keep working)', async () => {
    const admin = await mintAdminToken();
    const res = await submit(valid());
    const { submission_id } = (await res.json()) as { submission_id: string };

    const list = (await (
      await req('/admin/intake?status=decomposed', { headers: json(admin) })
    ).json()) as { id: string; sender_verified: boolean; proposed_count: number }[];
    expect(list.find((r) => r.id === submission_id)).toMatchObject({
      sender_verified: false,
      proposed_count: expect.any(Number),
    });
    const one = (await (
      await req(`/admin/intake/${submission_id}`, { headers: json(admin) })
    ).json()) as { sender_verified: boolean; from_email: string };
    expect(one).toMatchObject({ sender_verified: false, from_email: 'someone@example.org' });

    // An admin-entered request is the admin's word for the address: verified,
    // and it still lands on the organisation with that contact address.
    const partner = await createVerifiedTarget('director@helpful.org');
    const manual = (await (
      await req('/admin/intake', {
        method: 'POST',
        headers: json(admin),
        body: JSON.stringify({ from_email: 'director@helpful.org', body: 'Replayed request.' }),
      })
    ).json()) as { intake_id: string; target_id: string };
    expect(manual.target_id).toBe(partner);
    // …even when an unconfirmed form submission created a provisional target
    // under the same address BEFORE the organisation was verified.
    await pool.query(
      `INSERT INTO targets (name, contact_email, verified, created_at)
       VALUES ('Pending (squatter)', 'director@helpful.org', false, now() - interval '30 days')`,
    );
    const again = (await (
      await req('/admin/intake', {
        method: 'POST',
        headers: json(admin),
        body: JSON.stringify({ from_email: 'director@helpful.org', body: 'Second replay.' }),
      })
    ).json()) as { target_id: string };
    expect(again.target_id).toBe(partner);
    const row = await pool.query(`SELECT sender_verified FROM intake_requests WHERE id = $1`, [
      manual.intake_id,
    ]);
    expect(row.rows[0].sender_verified).toBe(true);
  });

  it('is rate-limited per client IP by the SUBMISSIONS_RATE_LIMIT binding (429 + Retry-After)', async () => {
    // A stand-in for the Workers rate-limiting binding: 2 per key.
    const seen = new Map<string, number>();
    const env = {
      SUBMISSIONS_RATE_LIMIT: {
        limit: async ({ key }: { key: string }) => {
          const n = (seen.get(key) ?? 0) + 1;
          seen.set(key, n);
          return { success: n <= 2 };
        },
      },
    };
    expect((await submit(valid(), env)).status).toBe(200);
    expect((await submit(valid(), env)).status).toBe(200);
    const limited = await submit(valid(), env);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(((await limited.json()) as { error: string }).error).toBe('rate_limited');
    // Keyed on the client address: another IP is unaffected…
    expect((await submit(valid(), env, '198.51.100.9')).status).toBe(200);
    // …and a refused request wrote nothing.
    const n = await pool.query(`SELECT count(*)::int AS n FROM intake_requests`);
    expect(n.rows[0].n).toBe(3);
  });

  it('invalid input is rejected before it counts against the limit; a limiter outage fails open', async () => {
    let calls = 0;
    const counting = {
      SUBMISSIONS_RATE_LIMIT: {
        limit: async () => {
          calls++;
          return { success: true };
        },
      },
    };
    expect((await submit({ from_email: 'nope', body: 'too short' }, counting)).status).toBe(400);
    expect(calls).toBe(0);

    const broken = {
      SUBMISSIONS_RATE_LIMIT: {
        limit: async () => {
          throw new Error('limiter unavailable');
        },
      },
    };
    const err = console.error;
    console.error = () => {};
    try {
      expect((await submit(valid(), broken)).status).toBe(200);
    } finally {
      console.error = err;
    }
  });
});

// ---------------------------------------------------------------------------
describe('F7 — CSV cells and the open-task listing', () => {
  it('a text cell that a spreadsheet would run as a formula is made literal', () => {
    const csv = resultsToCsv([
      {
        title: '=HYPERLINK("http://evil.example","click")',
        result: [
          { a: '=1+1', b: '+SUM(A1:A9)', c: '-2+3', d: '@cmd' },
          { a: '\tTAB', b: '\rCR', c: 'plain', d: "'already quoted" },
        ],
      },
    ]);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('task,a,b,c,d');
    // Every dangerous cell now starts with a single quote (inside its RFC 4180
    // quoting where the cell needed quoting anyway).
    expect(lines[1]).toBe(
      `"'=HYPERLINK(""http://evil.example"",""click"")",'=1+1,'+SUM(A1:A9),'-2+3,'@cmd`,
    );
    expect(csv).toContain(",'\tTAB,");
    expect(csv).toContain(`"'\rCR"`);
    expect(csv).toContain(',plain,');
    expect(csv).toContain("'already quoted"); // untouched: starts with a quote already
  });

  it('numbers stay numbers — a negative value is data, not a formula', () => {
    const csv = resultsToCsv([{ title: 'T', result: { delta: -5, ratio: 0.25, ok: true } }]);
    expect(csv.split('\r\n')[1]).toBe('T,-5,0.25,true');
  });

  it('a formula in a HEADER (a result key) is neutralised too', () => {
    const csv = resultsToCsv([{ title: 'T', result: { '=cmd|x': 'v' } }]);
    expect(csv.split('\r\n')[0]).toBe("task,'=cmd|x");
  });

  it('GET /tasks/open lists a non-public task for a verified dev WITHOUT its spec; checkout still delivers it', async () => {
    const dev = await fundedDev('verified-dev');
    await setVerified(dev);
    const tok = await mintDevToken(dev);
    const target = await createTarget('Org', 'org_request');
    const secret = await createTask(target, {
      max: 50,
      sensitivity: 'sensitive',
      title: 'Client intake forms',
      spec: { prompt: 'PII: Jane Doe, 12 Elm St' },
    });
    const open = await createTask(target, { max: 50, spec: { prompt: 'public prompt' } });

    const listed = (await (await req('/tasks/open?limit=100', { headers: json(tok) })).json()) as {
      id: string;
      title: string;
      spec: unknown;
      sensitivity: string;
    }[];
    const s = listed.find((t) => t.id === secret);
    expect(s).toMatchObject({ title: 'Client intake forms', sensitivity: 'sensitive' });
    expect(s?.spec).toBeNull();
    expect(JSON.stringify(listed)).not.toContain('Jane Doe');
    expect(listed.find((t) => t.id === open)?.spec).toEqual({ prompt: 'public prompt' });

    // The payload is what checkout is for.
    const co = await checkoutTask(dev, secret);
    expect(co.spec).toEqual({ prompt: 'PII: Jane Doe, 12 Elm St' });
  });
});

// ---------------------------------------------------------------------------
describe('F8 — the CLI only accepts the callback that carries its own nonce', () => {
  const NONCE = 'the-real-nonce-0123456789abcdefghijklmnop';

  it('readLoginCallback: token + matching nonce is the only thing accepted', () => {
    expect(readLoginCallback(`/callback?token=T&nonce=${NONCE}`, NONCE)).toEqual({
      action: 'accept',
      token: 'T',
    });
    // What a hostile page (or an old server) can send:
    expect(readLoginCallback('/callback?token=ATTACKER', NONCE)).toEqual({ action: 'reject' });
    expect(readLoginCallback('/callback?token=ATTACKER&nonce=', NONCE)).toEqual({
      action: 'reject',
    });
    expect(readLoginCallback('/callback?token=ATTACKER&nonce=guess', NONCE)).toEqual({
      action: 'reject',
    });
    expect(readLoginCallback(`/callback?token=ATTACKER&nonce=${NONCE}x`, NONCE)).toEqual({
      action: 'reject',
    });
    expect(readLoginCallback(`/callback?nonce=${NONCE}`, NONCE)).toEqual({ action: 'reject' });
    expect(readLoginCallback('/favicon.ico', NONCE)).toEqual({ action: 'ignore' });
  });

  it('the loopback server ignores a planted token and keeps waiting for the genuine redirect', async () => {
    let loginUrl = '';
    const log = console.log;
    console.log = () => {};
    let pending: Promise<string>;
    try {
      pending = awaitToken('https://api.example.test', {
        open: (url) => {
          loginUrl = url;
        },
        timeoutMs: 10_000,
      });
      // The server is listening once the browser-open hook has fired.
      for (let i = 0; i < 100 && !loginUrl; i++) await new Promise((r) => setTimeout(r, 10));
    } finally {
      console.log = log;
    }
    const u = new URL(loginUrl);
    const port = u.searchParams.get('cli');
    const nonce = u.searchParams.get('nonce') ?? '';
    expect(u.pathname).toBe('/auth/github/login');
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{16,128}$/); // the shape the server accepts

    let settled = false;
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const cb = (qs: string) => fetch(`http://127.0.0.1:${port}/callback?${qs}`);
    expect((await cb('token=ATTACKER_TOKEN')).status).toBe(400);
    expect((await cb('token=ATTACKER_TOKEN&nonce=wrong')).status).toBe(400);
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false); // the planted token was NOT taken as the sign-in

    expect((await cb(`token=REAL_TOKEN&nonce=${nonce}`)).status).toBe(200);
    await expect(pending).resolves.toBe('REAL_TOKEN');
  });
});

// ---------------------------------------------------------------------------
describe('F11 — smaller items', () => {
  it('/conjectures/:slug/tree publishes no title of a non-public or per-dev onboarding task', async () => {
    const dev = await createDev('newcomer');
    const target = await conjecture('f11-tree');
    await createTask(target, { max: 50, title: 'Public attack task' });
    await createTask(target, {
      max: 50,
      title: 'SECRET sensitive title',
      sensitivity: 'sensitive',
    });
    await createTask(target, { max: 50, title: 'INTERNAL title', sensitivity: 'internal' });
    const onboarding = await createTask(target, { max: 10, title: 'ONBOARDING for newcomer' });
    await pool.query(`UPDATE tasks SET onboarding_dev_id = $2 WHERE id = $1`, [onboarding, dev]);

    const tree = await getTargetTaskTree('f11-tree');
    expect(tree?.nodes.map((n) => n.title)).toEqual(['Public attack task']);

    const body = await (await req('/conjectures/f11-tree/tree')).text();
    expect(body).toContain('Public attack task');
    for (const hidden of ['SECRET', 'INTERNAL', 'ONBOARDING']) expect(body).not.toContain(hidden);
  });

  it('the feed only emits a code-provenance link for a pinned file in the allowed contrib repo', async () => {
    const SHA = 'b'.repeat(40);
    const ok = publicCodeProvenance('Barneyjm/givework-contrib', SHA, 'tsp/gap_harness.py');
    expect(ok).toEqual({
      repo: 'Barneyjm/givework-contrib',
      sha: SHA,
      entrypoint: 'tsp/gap_harness.py',
    });
    // Anything the page would turn into a link somewhere else is withheld.
    expect(publicCodeProvenance('evil/phish', SHA, 'x.py')).toBeNull();
    expect(publicCodeProvenance('Barneyjm/givework-contrib/../../evil', SHA, 'x.py')).toBeNull();
    expect(publicCodeProvenance('Barneyjm/givework-contrib', 'main', 'x.py')).toBeNull();
    expect(publicCodeProvenance('Barneyjm/givework-contrib', `${SHA}/../..`, 'x.py')).toBeNull();
    expect(publicCodeProvenance('Barneyjm/givework-contrib', SHA, '../../../evil')).toBeNull();
    expect(publicCodeProvenance('Barneyjm/givework-contrib', SHA, 'a/b?x=1#frag')).toBeNull();
    expect(publicCodeProvenance('Barneyjm/givework-contrib', SHA, 'a b.py')).toBeNull();
    expect(publicCodeProvenance(null, SHA, 'x.py')).toBeNull();

    // Through the real feed: raw_usage is whatever the submitting client sent.
    const dev = await fundedDev('feeder');
    const target = await conjecture('f11-feed');
    const submitWith = async (raw_usage: unknown) => {
      const task = await createTask(target, { max: 50 });
      await checkoutTask(dev, task);
      await submitResult(dev, task, { ok: 1 }, 0, raw_usage, { outcome: 'progress' });
    };
    await submitWith({ workunit: true, repo: 'evil/phish', sha: SHA, entrypoint: 'login.html' });
    await submitWith({
      workunit: true,
      repo: 'Barneyjm/givework-contrib',
      sha: SHA,
      entrypoint: 'tsp/gap_harness.py',
    });
    const feed = (await getTargetProgress('f11-feed'))?.recent_contributions ?? [];
    expect(feed.map((c) => c.code)).toEqual([ok, null]); // newest first
  });

  describe('/og/contributor/<handle>.png', () => {
    function fakeCache(): OgCache & { keys: string[] } {
      const store = new Map<string, Response>();
      return {
        keys: [],
        async match(key) {
          return store.get(key.url)?.clone();
        },
        async put(key, res) {
          this.keys.push(key.url);
          store.set(key.url, res);
        },
      };
    }
    const card = (path: string) => new Request(`https://givework.dev${path}`);

    it('an unknown handle is a quick 404: one lookup, no render, nothing cached', async () => {
      let renders = 0;
      let lookups = 0;
      const cache = fakeCache();
      const res = await serveOgContributor(card('/og/contributor/nobody-here.png'), {
        cache,
        render: async () => {
          renders++;
          return new Uint8Array([1]);
        },
        lookup: async (h) => {
          lookups++;
          return getContributorProfile(h);
        },
      });
      expect(res?.status).toBe(404);
      expect(renders).toBe(0);
      expect(lookups).toBe(1);
      expect(cache.keys).toEqual([]);
    });

    it('a real contributor is rendered once and then served from the cache', async () => {
      await createDev('RealDev');
      let renders = 0;
      let lookups = 0;
      const cache = fakeCache();
      const deps = {
        cache,
        render: async (handle: string) => {
          renders++;
          expect(handle).toBe('RealDev'); // the canonical stored casing
          return new Uint8Array([137, 80, 78, 71]);
        },
        lookup: async (h: string) => {
          lookups++;
          return getContributorProfile(h);
        },
      };
      const first = await serveOgContributor(card('/og/contributor/realdev.png'), deps);
      expect(first?.status).toBe(200);
      expect(first?.headers.get('content-type')).toBe('image/png');
      expect(new Uint8Array(await (first as Response).arrayBuffer())).toEqual(
        new Uint8Array([137, 80, 78, 71]),
      );
      expect(cache.keys).toEqual(['https://givework.dev/og/contributor/realdev.png']);

      // Different casing, a cache-busting query string: same entry, no work.
      for (const path of ['/og/contributor/REALDEV.png', '/og/contributor/realdev.png?x=1']) {
        const again = await serveOgContributor(card(path), deps);
        expect(again?.status).toBe(200);
      }
      expect(renders).toBe(1);
      expect(lookups).toBe(1);
    });

    it('leaves non-matching paths to the app', async () => {
      const deps = { render: async () => new Uint8Array() };
      expect(await serveOgContributor(card('/og/contributor/a/b.png'), deps)).toBeNull();
      expect(await serveOgContributor(card('/og/contributor/x.svg'), deps)).toBeNull();
    });
  });

  it('printable() turns terminal control sequences into visible text', () => {
    const ESC = '\u001b';
    // Clear screen + cursor home, an OSC title/hyperlink, CR line rewrite, C1 CSI.
    const hostile = `ok${ESC}[2J${ESC}[H${ESC}]0;pwned\u0007\rACCEPTED\u009b31m‮gnp.exe`;
    const out = printable(hostile);
    expect(out).toBe('ok?[2J?[H?]0;pwned??ACCEPTED?31m?gnp.exe');
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting none are left
    expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(printable('line one\nline two\tindented')).toBe('line one?line two?indented');
    // Ordinary text, accents, CJK and emoji pass through untouched.
    expect(printable('Erdős–Straus ≤ 10^6 — 証明 ✓')).toBe('Erdős–Straus ≤ 10^6 — 証明 ✓');
    expect(printable(null)).toBe('null');
    expect(printable(42)).toBe('42');
  });
});
