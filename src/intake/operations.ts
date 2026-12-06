import { type Client, query, withTransaction } from '../db.js';
import { OpError } from '../operations.js';
import type { TaskResult } from '../results.js';
import { getDecomposer, normalizeTask, type ProposedTask } from './decompose.js';

// Intake pipeline operations, HTTP-free (same convention as src/operations.ts).
// receive -> decompose (auto) -> [admin review] -> publish -> normal tasks.

export interface ReceiveInput {
  from_email: string;
  subject?: string;
  body: string;
  attachments?: { uri: string; filename?: string; content_type?: string }[];
  /**
   * When set, attach the request to this existing nonprofit instead of
   * find-or-creating a provisional one. The inbound-email path passes the
   * pre-approved nonprofit it matched the sender to (see
   * findApprovedTargetForSender), so allowlisted mail lands on the real org.
   */
  target_id?: string;
  /**
   * True only when `from_email` is known to belong to the sender: inbound mail
   * that passed DMARC and the allowlist, or a request an admin entered. The
   * public form leaves it false — its address is whatever the visitor typed —
   * and an unconfirmed address never attaches a request to a VERIFIED
   * organisation (see findOrCreateProvisionalTarget). Stored on the row
   * (intake_requests.sender_verified) so the reviewing admin can see it.
   */
  sender_verified?: boolean;
}

// Consumer mailbox providers: a verified nonprofit whose contact is e.g.
// jane@gmail.com must NOT authorize the entire gmail.com domain. For these we
// fall back to exact-address matching only. Org domains authorize by domain.
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'ymail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'mail.com',
  'zoho.com',
]);

/**
 * The allowlist gate for inbound email. Returns the id of a verified nonprofit
 * that authorizes this sender, else null. A sender is authorized by ANY allow
 * identifier — the legacy contact_email, an admin-added `email`, or a matching
 * `domain` (consumer-mailbox domains match by exact address only) — UNLESS the
 * address or its domain is explicitly denied (`email_deny` / `domain_deny`),
 * which overrides every allow. Intake never trusts an unrecognised sender; the
 * email handler rejects when this returns null, so spam and strangers never
 * reach the decomposer.
 */
export async function findApprovedTargetForSender(email: string): Promise<string | null> {
  const addr = email.trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at === addr.length - 1) return null;
  const domain = addr.slice(at + 1);
  const domainForMatch = FREE_EMAIL_DOMAINS.has(domain) ? null : domain;
  const { rows } = await query<{ id: string }>(
    `SELECT n.id
       FROM targets n
      WHERE n.verified = true
        -- A deny carves out a sender within THIS org's own allowlist (e.g. allow
        -- the domain but block one mailbox). Scope it to n.id: one org's deny must
        -- never suppress a sender that a different org legitimately authorizes.
        AND NOT EXISTS (
          SELECT 1 FROM target_identifiers d
           WHERE d.target_id = n.id
             AND ( (d.kind = 'email_deny' AND lower(d.value) = $1)
                OR (d.kind = 'domain_deny' AND $2::text IS NOT NULL AND lower(d.value) = $2) )
        )
        AND (
          -- legacy single contact_email (exact, or its org domain)
          lower(n.contact_email) = $1
          OR ($2::text IS NOT NULL AND lower(split_part(n.contact_email, '@', 2)) = $2)
          -- admin-added identifiers for this org
          OR EXISTS (
            SELECT 1 FROM target_identifiers i
             WHERE i.target_id = n.id
               AND ( (i.kind = 'email' AND lower(i.value) = $1)
                  OR (i.kind = 'domain' AND $2::text IS NOT NULL AND lower(i.value) = $2) )
          )
        )
      -- Prefer an exact-address match over a domain match for determinism.
      ORDER BY (
          lower(n.contact_email) = $1
          OR EXISTS (SELECT 1 FROM target_identifiers i
                      WHERE i.target_id = n.id AND i.kind = 'email' AND lower(i.value) = $1)
        ) DESC, n.created_at ASC
      LIMIT 1`,
    [addr, domainForMatch],
  );
  return rows[0]?.id ?? null;
}

/**
 * Find-or-create a provisional (unverified) nonprofit for an inbound sender, so
 * repeated emails from one address map to one org. Promotion to verified +
 * EIN check is later (intake never trusts the sender's identity).
 *
 * An UNCONFIRMED address (the public form: `senderVerified` false) may only be
 * matched to an existing UNVERIFIED provisional target. It must never land on
 * a verified organisation just because someone typed that organisation's
 * contact address into a web form: the request would sit in the admin queue
 * under the partner's name, and publishing it would file tasks (and deliver
 * results) as that partner. Such a submission gets its own "Pending (…)"
 * target instead, which reads as exactly what it is.
 */
async function findOrCreateProvisionalTarget(
  client: Client,
  fromEmail: string,
  senderVerified: boolean,
): Promise<string> {
  const existing = await client.query<{ id: string }>(
    // A confirmed sender prefers the verified organisation over a provisional
    // row that an unconfirmed submission may have created under the same address.
    `SELECT id FROM targets
      WHERE contact_email = $1 AND ($2::boolean OR verified = false)
      ORDER BY verified DESC, created_at ASC LIMIT 1`,
    [fromEmail, senderVerified],
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const created = await client.query<{ id: string }>(
    `INSERT INTO targets (name, contact_email, verified)
     VALUES ($1, $2, false) RETURNING id`,
    [`Pending (${fromEmail})`, fromEmail],
  );
  return created.rows[0].id;
}

export async function receiveIntake(input: ReceiveInput) {
  if (!input.from_email || !input.body) {
    throw new OpError(400, 'bad_input', 'from_email and body are required');
  }

  // Txn 1: persist the inbound request (status 'received'). Kept short — no model
  // call inside an open transaction. A caller-supplied target_id (the admin
  // manual path) that isn't a real UUID / known org would trip a foreign-key
  // (23503) or invalid-text (22P02) error on INSERT; map those to a clean 400
  // rather than a 500, the same way setOwnBudget maps its CHECK violation.
  let intakeId: string;
  let targetId: string;
  try {
    ({ intakeId, targetId } = await withTransaction(async (client) => {
      const senderVerified = input.sender_verified === true;
      const targetId =
        input.target_id ??
        (await findOrCreateProvisionalTarget(client, input.from_email, senderVerified));
      const ins = await client.query<{ id: string }>(
        `INSERT INTO intake_requests (from_email, subject, raw_body, target_id, status, sender_verified)
         VALUES ($1, $2, $3, $4, 'received', $5) RETURNING id`,
        [input.from_email, input.subject ?? null, input.body, targetId, senderVerified],
      );
      const intakeId = ins.rows[0].id;
      for (const a of input.attachments ?? []) {
        await client.query(
          `INSERT INTO intake_attachments (intake_request_id, uri, filename, content_type)
           VALUES ($1, $2, $3, $4)`,
          [intakeId, a.uri, a.filename ?? null, a.content_type ?? null],
        );
      }
      return { intakeId, targetId };
    }));
  } catch (err: any) {
    if (err?.code === '23503' || err?.code === '22P02') {
      throw new OpError(400, 'bad_target_id', 'target_id does not reference a known target');
    }
    throw err;
  }

  // Decompose OUTSIDE any transaction — a real local model can take seconds, and
  // we must not hold DB locks/connection while it runs.
  const { triagedBy, tasks: proposed } = await getDecomposer().decompose({
    from_email: input.from_email,
    subject: input.subject,
    body: input.body,
    attachment_count: input.attachments?.length ?? 0,
  });

  // Record the engine that actually produced the draft ('stub' | 'local'), not a
  // blanket 'ai' — a local-model failure falls back to the stub and says so.
  await query(
    `UPDATE intake_requests
        SET proposed = $2, status = 'decomposed', triaged_by = $3, updated_at = now()
      WHERE id = $1 AND status = 'received'`,
    [intakeId, JSON.stringify(proposed), triagedBy],
  );

  return { intake_id: intakeId, target_id: targetId, status: 'decomposed', proposed };
}

// ---------------------------------------------------------------------------
// public request status (the shareable status page)
// ---------------------------------------------------------------------------

export interface RequestStatus {
  org: string;
  submitted_at: string;
  stage: 'received' | 'in_progress' | 'complete' | 'closed';
  label: string;
  note: string;
  progress: { done: number; total: number };
}

/** Match a v4-style UUID, so a junk token is a clean 404 rather than a 22P02 → 500. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A nonprofit-facing status for one intake request, keyed by the request id —
 * an unguessable gen_random_uuid() that doubles as the share-link capability
 * (knowing it grants nothing: every admin route is token-gated regardless).
 * Plain language only — no task content, models, costs, prompts. Returns null
 * for an unknown/invalid id. Drives GET /requests/:id and the status page.
 */
export async function getRequestStatus(token: string): Promise<RequestStatus | null> {
  if (!UUID_RE.test(token)) return null;
  const { rows } = await query<{
    status: string;
    created_at: string | Date; // pg parses timestamptz to a Date at runtime
    org: string;
    total: number;
    done: number;
  }>(
    `SELECT r.status, r.created_at, n.name AS org,
            (SELECT count(*)::int FROM tasks t WHERE t.intake_request_id = r.id) AS total,
            (SELECT count(*)::int FROM tasks t WHERE t.intake_request_id = r.id AND t.status = 'accepted') AS done
       FROM intake_requests r
       JOIN targets n ON n.id = r.target_id
      WHERE r.id = $1`,
    [token],
  );
  const r = rows[0];
  if (!r) return null;

  // Map internal status → a friendly, non-technical stage.
  let stage: RequestStatus['stage'];
  let label: string;
  let note: string;
  if (r.status === 'rejected' || r.status === 'closed') {
    stage = 'closed';
    label = 'Closed';
    note =
      'This request was closed. Reply to your confirmation email or write hello@givework.dev with any questions.';
  } else if (r.status === 'published' && r.total > 0 && r.done >= r.total) {
    stage = 'complete';
    label = 'Complete';
    note = 'The work is finished — your results are on the way back to you.';
  } else if (r.status === 'published') {
    stage = 'in_progress';
    label = 'In progress';
    note =
      r.total > 0
        ? `Volunteers are working on it — ${r.done} of ${r.total} pieces done so far.`
        : 'Volunteers are picking this up now.';
  } else {
    // received | decomposed → still being scoped on our side.
    stage = 'received';
    label = 'Received';
    note = "We've got your request and are scoping the work. You'll see this move soon.";
  }

  return {
    org: r.org,
    // Normalize to an ISO string so the type is honest regardless of the driver.
    submitted_at: new Date(r.created_at).toISOString(),
    stage,
    label,
    note,
    progress: { done: r.done, total: r.total },
  };
}

/**
 * A completed request's task outputs, for the results download + email
 * attachment. Returns the per-task results in order. Caller is responsible for
 * the access check (token + completeness); see getRequestResultsForToken.
 */
export async function getRequestResults(requestId: string): Promise<TaskResult[]> {
  const { rows } = await query<{ title: string; result: unknown }>(
    `SELECT title, result FROM tasks
      WHERE intake_request_id = $1 AND result IS NOT NULL
      ORDER BY created_at ASC`,
    [requestId],
  );
  return rows.map((r) => ({ title: r.title, result: r.result }));
}

/**
 * Token-gated results for the public page/download: returns the task outputs
 * only when the request exists and is fully accepted (complete); null otherwise
 * (unknown/invalid id, or work still in progress — we don't leak partial output).
 */
export async function getRequestResultsForToken(token: string): Promise<TaskResult[] | null> {
  const status = await getRequestStatus(token);
  if (status?.stage !== 'complete') return null;
  // getRequestStatus already validated the token is a real, complete request,
  // and the token IS the request id — fetch directly, no extra lookup.
  return getRequestResults(token);
}

export interface CompletionTarget {
  request_id: string;
  from_email: string;
  org: string;
}

/**
 * Atomically claim the completion notification for the task's intake request:
 * if every task is now accepted AND it hasn't been claimed yet, flip
 * completed_notified_at and return who to notify; otherwise null. The flip is a
 * single UPDATE, so two concurrent accepts of the final tasks can't both win —
 * only the first to commit returns a row, the rest get null (no double-send).
 * Tasks with no intake_request_id (admin-created) return null.
 */
export async function completedRequestForTask(taskId: string): Promise<CompletionTarget | null> {
  const { rows } = await query<{ request_id: string; from_email: string; org: string }>(
    `WITH claimed AS (
       UPDATE intake_requests r
          SET completed_notified_at = now()
        WHERE r.id = (SELECT intake_request_id FROM tasks WHERE id = $1)
          AND r.completed_notified_at IS NULL
          AND EXISTS (SELECT 1 FROM tasks t WHERE t.intake_request_id = r.id)
          AND NOT EXISTS (
            SELECT 1 FROM tasks t WHERE t.intake_request_id = r.id AND t.status <> 'accepted'
          )
        RETURNING r.id, r.from_email, r.target_id
     )
     SELECT c.id AS request_id, c.from_email, n.name AS org
       FROM claimed c JOIN targets n ON n.id = c.target_id`,
    [taskId],
  );
  return rows[0] ?? null;
}

/** Re-run the decomposer on a request, replacing the draft. */
export async function redecompose(intakeId: string) {
  const r = await query<{
    from_email: string;
    subject: string | null;
    raw_body: string;
    status: string;
  }>(`SELECT from_email, subject, raw_body, status FROM intake_requests WHERE id = $1`, [intakeId]);
  const row = r.rows[0];
  if (!row) throw new OpError(404, 'intake_not_found', 'Unknown intake request');
  if (row.status === 'published') {
    throw new OpError(409, 'already_published', 'Cannot re-decompose a published request');
  }
  const att = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM intake_attachments WHERE intake_request_id = $1`,
    [intakeId],
  );

  // Model call outside any transaction.
  const { triagedBy, tasks: proposed } = await getDecomposer().decompose({
    from_email: row.from_email,
    subject: row.subject ?? undefined,
    body: row.raw_body,
    attachment_count: Number(att.rows[0].n),
  });

  // Guard on status so we don't clobber a request that got published mid-call.
  const upd = await query(
    `UPDATE intake_requests SET proposed = $2, status = 'decomposed', triaged_by = $3, updated_at = now()
      WHERE id = $1 AND status <> 'published' RETURNING id`,
    [intakeId, JSON.stringify(proposed), triagedBy],
  );
  if (upd.rowCount === 0) {
    throw new OpError(409, 'already_published', 'Request was published during decomposition');
  }
  return { intake_id: intakeId, status: 'decomposed', proposed };
}

/**
 * Publish a request: insert the proposed (or reviewer-edited) tasks as real,
 * open tasks linked back to the intake request. The reviewer is `authoredBy`.
 */
export async function publishIntake(
  intakeId: string,
  tasksOverride: ProposedTask[] | undefined,
  authoredBy: string,
) {
  // tasksOverride comes from the admin /publish body; a non-array (object or
  // string) would make the `for (const t of tasks)` below throw a 500 or iterate
  // string characters. Reject it cleanly.
  if (tasksOverride !== undefined && !Array.isArray(tasksOverride)) {
    throw new OpError(400, 'bad_input', 'tasks must be an array');
  }
  return withTransaction(async (client) => {
    const r = await client.query<{
      status: string;
      target_id: string;
      proposed: ProposedTask[] | null;
    }>(`SELECT status, target_id, proposed FROM intake_requests WHERE id = $1 FOR UPDATE`, [
      intakeId,
    ]);
    const row = r.rows[0];
    if (!row) throw new OpError(404, 'intake_not_found', 'Unknown intake request');
    if (row.status === 'published') {
      throw new OpError(409, 'already_published', 'Request already published');
    }

    // Normalize every task through the same path the decomposer uses, so an
    // admin-supplied override with missing/invalid fields can't reach the INSERT
    // and trip a NOT NULL / CHECK violation (500). normalizeTask clamps cents,
    // whitelists model/sensitivity, and guarantees max >= est > 0.
    const tasks = (tasksOverride ?? row.proposed ?? []).map(normalizeTask);
    if (tasks.length === 0) {
      throw new OpError(400, 'nothing_to_publish', 'No proposed tasks to publish');
    }

    const created: string[] = [];
    for (const t of tasks) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO tasks
           (target_id, title, spec, est_cost_cents, max_cost_cents, model, sensitivity,
            kind, verify_via, intake_request_id, authored_by)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::data_sensitivity,'public'),
                 $8::task_kind, $9::verification_method, $10, $11)
         RETURNING id`,
        [
          row.target_id,
          t.title,
          JSON.stringify(t.spec),
          t.est_cost_cents,
          t.max_cost_cents,
          t.model,
          t.sensitivity ?? null,
          t.kind,
          t.verify_via,
          intakeId,
          authoredBy,
        ],
      );
      created.push(ins.rows[0].id);
    }

    await client.query(
      `UPDATE intake_requests SET status = 'published', updated_at = now() WHERE id = $1`,
      [intakeId],
    );

    return { intake_id: intakeId, status: 'published', task_ids: created };
  });
}

export async function rejectIntake(intakeId: string) {
  return withTransaction(async (client) => {
    const upd = await client.query(
      `UPDATE intake_requests SET status = 'rejected', updated_at = now()
        WHERE id = $1 AND status <> 'published' RETURNING id`,
      [intakeId],
    );
    if (upd.rowCount === 0) {
      throw new OpError(409, 'cannot_reject', 'Unknown request, or already published');
    }
    return { intake_id: intakeId, status: 'rejected' };
  });
}

export async function listIntake(status?: string) {
  const params: unknown[] = [];
  let where = '';
  if (status) {
    params.push(status);
    where = `WHERE status = $1`;
  }
  const { rows } = await query(
    // sender_verified: false means from_email is an unconfirmed, typed address
    // (the public form) — see migration 017.
    `SELECT id, from_email, subject, status, target_id, triaged_by, created_at, sender_verified,
            jsonb_array_length(COALESCE(proposed, '[]'::jsonb)) AS proposed_count
       FROM intake_requests ${where}
      ORDER BY created_at DESC LIMIT 50`,
    params,
  );
  return rows;
}

/**
 * Store a draft decomposed *off-Worker* — the `admin decompose` watcher running a
 * real local model (Ollama/CLI) posts its proposed tasks here. Normalizes every
 * task (so a bad model draft can't reach publish) and records the engine in
 * triaged_by. Guarded on status so it can't clobber an already-published request.
 */
export async function uploadDraft(intakeId: string, proposed: unknown, triagedBy: string) {
  if (!Array.isArray(proposed)) {
    throw new OpError(400, 'bad_input', 'proposed must be an array');
  }
  const tasks = (proposed as ProposedTask[])
    .map(normalizeTask)
    .filter((t) => t.spec.prompt.length > 0);
  if (tasks.length === 0) {
    throw new OpError(400, 'nothing_to_draft', 'No usable proposed tasks');
  }
  const tb = ['stub', 'local', 'cli'].includes(triagedBy) ? triagedBy : 'local';
  const upd = await query(
    `UPDATE intake_requests
        SET proposed = $2, triaged_by = $3, status = 'decomposed', updated_at = now()
      WHERE id = $1 AND status <> 'published'
      RETURNING id`,
    [intakeId, JSON.stringify(tasks), tb],
  );
  if (upd.rowCount === 0) {
    throw new OpError(409, 'not_draftable', 'Unknown request, or already published');
  }
  return { intake_id: intakeId, status: 'decomposed', triaged_by: tb, count: tasks.length };
}

export async function getIntake(intakeId: string) {
  const { rows } = await query(`SELECT * FROM intake_requests WHERE id = $1`, [intakeId]);
  if (!rows[0]) throw new OpError(404, 'intake_not_found', 'Unknown intake request');
  const { rows: attachments } = await query(
    `SELECT id, uri, filename, content_type FROM intake_attachments WHERE intake_request_id = $1`,
    [intakeId],
  );
  return { ...rows[0], attachments };
}
