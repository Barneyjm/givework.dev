import PostalMime from 'postal-mime';
import {
  type EmailAttachment,
  type OutboundEmail,
  type SendEmailBinding,
  sendEmail,
} from '../mailer.js';
import { findApprovedTargetForSender, receiveIntake } from './operations.js';

// Inbound email → intake. This is the production front door for nonprofit
// requests: Cloudflare Email Routing delivers mail for intake@givework.dev to
// the Worker's email() handler (see src/worker.ts), which calls into here.
//
// Why this shape is safe:
//  - The Worker is the only caller; there is no public, unauthenticated HTTP
//    intake endpoint to spoof. Nothing inbound ever touches a volunteer machine.
//  - The `From` header is trivially forgeable, so we do NOT trust it on its own.
//    Email Routing does not drop unauthenticated mail — it *delivers* it and
//    annotates an Authentication-Results header with its SPF/DKIM/DMARC verdict.
//    We require dmarc=pass (which authenticates the From-header domain) before
//    matching the sender against the allowlist of verified nonprofits. Without
//    that gate, anyone could spoof `From: x@<partner-domain>` and impersonate a
//    partnered org. Strangers and unauthenticated mail are rejected before the
//    decomposer (and its token spend) is ever reached.
//  - Authentication-Results is itself just a header: the sender can write as
//    many as they like into their own message. Only the one the RECEIVING
//    server added counts — it is prepended on receipt, so it is the top-most
//    one, and it names Cloudflare's authserv-id. See dmarcVerdictPasses.
//  - Even an allowlisted request only produces a *draft*; a human reviews and
//    publishes before anything runs. Raw email never auto-executes.

export interface ParsedEmail {
  from: string | null;
  subject: string | null;
  text: string | null;
  attachments: { uri: string; filename?: string; content_type?: string }[];
  /**
   * The top-most Authentication-Results header from the raw message. Cloudflare
   * prepends its SPF/DKIM/DMARC verdict here on receipt, so the first occurrence
   * is the trusted one. Read from the raw because message.headers (the Worker's
   * Headers view) does not reliably surface the verdict Cloudflare added.
   */
  authResults: string | null;
  /**
   * EVERY Authentication-Results header in the raw message, top-most first,
   * one entry per header (never joined). Position is what separates the
   * receiving server's verdict from ones the sender wrote into the message.
   */
  authResultsAll: string[];
  /** Original Message-ID, used to thread the onboarding auto-reply (In-Reply-To). */
  messageId: string | null;
}

/** Strip tags from an HTML body as a last resort when there's no text/plain part. */
function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Parse a raw RFC822 message into the fields intake needs. */
export async function parseInboundEmail(
  raw: ArrayBuffer | Uint8Array | string,
): Promise<ParsedEmail> {
  const email = await PostalMime.parse(raw);
  const text = email.text?.trim() || (email.html ? htmlToText(email.html) : '') || null;
  // Store attachment metadata only — never the bytes. Hosting/redaction of
  // attachment content is a later stage; the decomposer only uses the count.
  const attachments = (email.attachments ?? []).map((a) => ({
    uri: `inline:${a.filename ?? a.mimeType ?? 'attachment'}`,
    filename: a.filename ?? undefined,
    content_type: a.mimeType ?? undefined,
  }));
  // First (top-most) Authentication-Results = the one Cloudflare prepended. keys
  // are lowercased by postal-mime, so an exact compare is fine.
  const authResultsAll = (email.headers ?? [])
    .filter((h) => h.key === 'authentication-results')
    .map((h) => h.value);
  const authResults = authResultsAll[0] ?? null;
  return {
    from: email.from?.address?.toLowerCase() ?? null,
    subject: email.subject ?? null,
    text,
    attachments,
    authResults,
    authResultsAll,
    messageId: email.messageId ?? null,
  };
}

export type RejectReason = 'no_sender' | 'unauthenticated' | 'sender_not_approved' | 'empty_body';

/** Threading context for an auto-reply: the original subject + Message-ID. */
export interface ReplyContext {
  subject: string | null;
  inReplyTo: string | null;
}

export type IngestResult =
  | {
      accepted: true;
      intake_id: string;
      target_id: string;
      /** The DMARC-authenticated From address — where a reply goes (see replyRecipient). */
      from: string;
      // Context for the confirmation reply (with the status link). Always safe
      // here: the sender is allowlisted and DMARC-authenticated.
      reply: ReplyContext;
    }
  | {
      accepted: false;
      reason: RejectReason;
      /** The DMARC-authenticated From address; set only alongside `reply`. */
      from?: string;
      /**
       * Threading context for a friendly onboarding reply. Populated only for
       * `sender_not_approved` — the one rejected case where the sender is
       * DMARC-authenticated, so it's safe to email them back (no backscatter).
       */
      reply?: ReplyContext;
    };

/**
 * The authserv-id Cloudflare Email Routing stamps on the Authentication-Results
 * header it adds when it receives a message (RFC 8601: the first token of the
 * header value names the server that did the checking).
 */
export const TRUSTED_AUTHSERV_ID = 'mx.cloudflare.net';

/** The authserv-id of one Authentication-Results header value, lowercased. */
function authservId(header: string): string {
  // "<authserv-id> [version]; method=result ...; ..." — the id is the first
  // whitespace-delimited token before the first ';'.
  return (header.split(';')[0] ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
}

/** The `dmarc=<result>` verdicts in one header value (never `policy.dmarc=`). */
function dmarcVerdicts(header: string): string[] {
  // Match the standalone `dmarc=<result>` method, NOT a property like
  // `policy.dmarc=quarantine` (the published policy, which Cloudflare includes).
  // The negative lookbehind rejects a preceding word char or dot, so
  // `policy.dmarc=` and `arc.dmarc=` don't count as verdicts.
  return [...header.matchAll(/(?<![\w.])dmarc=([a-z]+)/gi)].map((m) => m[1].toLowerCase());
}

/**
 * Whether ONE Authentication-Results header value is the receiving server's
 * and says the From-header domain is DMARC-authenticated: its authserv-id is
 * Cloudflare's, it carries at least one dmarc verdict, and every dmarc verdict
 * in it is `pass`. dmarc=pass means SPF or DKIM passed *and* aligned with the
 * From domain, i.e. From is not spoofed.
 *
 * This looks at a single header on purpose. It used to be handed
 * `Headers.get('authentication-results')` — EVERY such header joined into one
 * string, the sender's own included — and accept when all the dmarc tokens in
 * the lot were `pass`. That holds only while Cloudflare's verdict is certain
 * to be in the string; whenever it is not (the Headers view does not reliably
 * carry it — see ParsedEmail.authResults), a `dmarc=pass` the sender typed
 * into their own message was the only verdict there, and it passed. A joined
 * string still cannot pass here unless its FIRST header is Cloudflare's and
 * nothing in it disagrees.
 */
export function dmarcPassed(authResults: string | null | undefined): boolean {
  if (!authResults) return false;
  if (authservId(authResults) !== TRUSTED_AUTHSERV_ID) return false;
  const verdicts = dmarcVerdicts(authResults);
  return verdicts.length > 0 && verdicts.every((v) => v === 'pass');
}

/**
 * The DMARC decision for a parsed message, from the raw headers.
 *
 * The receiving server prepends its Authentication-Results, so the TOP-MOST
 * one is the only header the sender cannot have written — it must be
 * Cloudflare's and must pass (dmarcPassed). Anything below it is ignored as a
 * source of a pass: a forged `dmarc=pass`, under any authserv-id, sits under
 * the real verdict and counts for nothing. One thing below it still counts
 * AGAINST: another header claiming Cloudflare's authserv-id with a verdict
 * that is not `pass` (it can only make the sender's own mail fail).
 *
 * What this cannot detect: a message Cloudflare delivered WITHOUT adding a
 * header of its own, carrying a forged top-most one that claims its
 * authserv-id. Email Routing annotates every message it delivers; if that
 * ever stopped being true, this gate would have to change with it.
 */
export function dmarcVerdictPasses(authResultsAll: readonly string[]): boolean {
  if (authResultsAll.length === 0) return false;
  if (!dmarcPassed(authResultsAll[0])) return false;
  return authResultsAll
    .filter((h) => authservId(h) === TRUSTED_AUTHSERV_ID)
    .every((h) => dmarcVerdicts(h).every((v) => v === 'pass'));
}

export interface InboundEmailMeta {
  /**
   * An Authentication-Results value supplied by the caller. Used ONLY when the
   * raw message carries no such header at all (then nothing in it was written
   * by the sender); when the raw message has any, the raw headers decide and
   * this is ignored. The Worker's `message.headers.get(...)` view joins every
   * header — the sender's own included — so it is never preferred over them.
   */
  authResults?: string | null;
}

/**
 * Parse, authenticate, allowlist-check, and (if approved) hand an inbound email
 * to the intake pipeline. Returns a structured result rather than throwing for
 * the expected "rejected" cases, so the Worker handler can map them to a clean
 * SMTP reject. Genuine failures (DB down, decomposer crash) still throw.
 *
 * We only ever trust `from` once its domain is DMARC-authenticated, so a spoofed
 * `From: x@<partner-domain>` can't match. The verdict comes from the raw message
 * (Cloudflare's prepended, top-most Authentication-Results — see
 * dmarcVerdictPasses); meta.authResults is consulted only for a message whose
 * raw headers carry none.
 */
export async function ingestInboundEmail(
  raw: ArrayBuffer | Uint8Array | string,
  meta: InboundEmailMeta = {},
): Promise<IngestResult> {
  const parsed = await parseInboundEmail(raw);
  const passed =
    parsed.authResultsAll.length > 0
      ? dmarcVerdictPasses(parsed.authResultsAll)
      : dmarcPassed(meta.authResults);
  // Diagnostic (visible via `wrangler tail`): which source carried the verdict
  // and the decision. Logs auth metadata + sender domain only — never the body.
  console.log(
    'intake-email',
    JSON.stringify({
      from_domain: parsed.from?.split('@')[1] ?? null,
      header_ar: meta.authResults ? meta.authResults.slice(0, 200) : null,
      raw_ar: parsed.authResults ? parsed.authResults.slice(0, 200) : null,
      dmarc_pass: passed,
    }),
  );

  if (!parsed.from) return { accepted: false, reason: 'no_sender' };
  if (!passed) return { accepted: false, reason: 'unauthenticated' };

  const targetId = await findApprovedTargetForSender(parsed.from);
  if (!targetId) {
    return {
      accepted: false,
      reason: 'sender_not_approved',
      from: parsed.from,
      reply: { subject: parsed.subject, inReplyTo: parsed.messageId },
    };
  }

  if (!parsed.text) return { accepted: false, reason: 'empty_body' };

  const r = await receiveIntake({
    from_email: parsed.from,
    subject: parsed.subject ?? undefined,
    body: parsed.text,
    attachments: parsed.attachments,
    target_id: targetId,
    // DMARC-authenticated and allowlisted: this address is confirmed.
    sender_verified: true,
  });
  return {
    accepted: true,
    intake_id: r.intake_id,
    target_id: targetId,
    from: parsed.from,
    reply: { subject: parsed.subject, inReplyTo: parsed.messageId },
  };
}

// Minimal shape of Cloudflare's ForwardableEmailMessage — typed locally to avoid
// pulling in @cloudflare/workers-types just for this one handler. `headers` is
// Cloudflare's view of the received headers (incl. Authentication-Results);
// `from` is the ENVELOPE sender (SMTP MAIL FROM). DMARC says nothing about
// that address on its own — see replyRecipient for when a reply may be sent.
interface ForwardableEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

const ONBOARDING_TEXT = `Hi there,

Thanks for reaching out to Givework!

Givework points volunteers' AI agents at open mathematics — chipping at open
conjectures with computational searches, counterexample hunts, formalizations,
and case analysis. Contributions are machine-verified where possible and every
result is public.

The easiest way to propose an open problem is the submission form at
https://givework.dev — describe it in plain language and we'll break it into
right-sized attack tasks after a quick review. You can also just reply to
hello@givework.dev with the problem and any references.

— The Givework team
https://givework.dev`;

/** A friendly confirmation body with a link to the request's status page. */
function confirmationText(statusUrl: string): string {
  return `Hi there,

Thanks — we've got your request and we're on it.

Track its status any time here:
${statusUrl}

We'll break your request into the right pieces of work, our volunteers' AI agents
do them, and the results come back to you by email. No cost, nothing to install,
nothing for you to do in the meantime.

Questions? Just reply to this email.

— The Givework team`;
}

/** A friendly completion body, with the status link. */
function completionText(statusUrl: string): string {
  return `Hi there,

Good news — the work on your request is complete.

See the final status here:
${statusUrl}

Your results are on their way back to you. Thank you for working with Givework —
whenever you need a hand again, just email intake@givework.dev.

— The Givework team`;
}

/** The domain part of an address, lowercased; '' if there is none. */
function domainOf(address: string | null | undefined): string {
  const a = (address ?? '').trim().toLowerCase();
  const at = a.lastIndexOf('@');
  return at > 0 && at < a.length - 1 ? a.slice(at + 1) : '';
}

/**
 * Where an auto-reply may go, or null for "do not send one".
 *
 * The only address DMARC vouches for is the From header's, so that is the
 * recipient — never the envelope sender, which the SMTP client chooses freely.
 * And a reply is sent only when the envelope sender's domain agrees with the
 * authenticated From domain (the same domain, or a subdomain of it such as a
 * bounce host). A message whose envelope points somewhere else is not the
 * ordinary person-to-person mail these replies exist for, and answering it
 * would let a sender aim our mail — carrying a subject line of their choosing
 * — at an address that never wrote to us.
 */
export function replyRecipient(
  envelopeFrom: string | null | undefined,
  authenticatedFrom: string | null | undefined,
): string | null {
  const fromDomain = domainOf(authenticatedFrom);
  const envelopeDomain = domainOf(envelopeFrom);
  if (!fromDomain || !envelopeDomain) return null;
  if (envelopeDomain !== fromDomain && !envelopeDomain.endsWith(`.${fromDomain}`)) return null;
  return (authenticatedFrom as string).trim().toLowerCase();
}

/** Prefix "Re:" without stacking it; fall back to a default subject. */
function replySubject(subject: string | null, fallback: string): string {
  const s = subject?.trim();
  if (!s) return fallback;
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

/** The public status-page link for a request id (extensionless path + query). */
export function statusUrlFor(intakeId: string): string {
  return `https://givework.dev/status?task_id=${intakeId}`;
}

/** Onboarding email for an authenticated sender who isn't a partner yet. */
export function onboardingEmail(opts: {
  to: string;
  subject: string | null;
  inReplyTo: string | null;
}): OutboundEmail {
  return {
    to: opts.to,
    subject: replySubject(opts.subject, 'Getting started with Givework'),
    body: ONBOARDING_TEXT,
    inReplyTo: opts.inReplyTo,
  };
}

/** Confirmation email when a request is received, with the status-page link. */
export function confirmationEmail(opts: {
  to: string;
  subject: string | null;
  inReplyTo: string | null;
  statusUrl: string;
}): OutboundEmail {
  return {
    to: opts.to,
    subject: replySubject(opts.subject, 'We got your request'),
    body: confirmationText(opts.statusUrl),
    inReplyTo: opts.inReplyTo,
  };
}

/** Completion email when every piece of a request is accepted, with results attached. */
export function completionEmail(opts: {
  to: string;
  statusUrl: string;
  attachment?: EmailAttachment;
}): OutboundEmail {
  return {
    to: opts.to,
    subject: 'Your Givework request is complete',
    body: completionText(opts.statusUrl),
    attachment: opts.attachment,
  };
}

const REJECT_REASONS: Record<Exclude<IngestResult, { accepted: true }>['reason'], string> = {
  no_sender: 'Could not read a sender address.',
  unauthenticated:
    'Could not verify your sending domain (DMARC). Please email hello@givework.dev to get started.',
  sender_not_approved:
    'To propose an open problem, use the form at https://givework.dev or email hello@givework.dev.',
  empty_body: 'The message had no readable text. Please describe the problem in plain text.',
};

/**
 * Cloudflare Email Worker handler. Bound as `email` on the Worker's default
 * export (invoked as email(message, env)). Reads the raw message + Cloudflare's
 * Authentication-Results, runs ingest, then either sends a confirmation /
 * onboarding email via the SEND_EMAIL binding or SMTP-rejects the message.
 */
export async function emailHandler(
  message: ForwardableEmailMessage,
  env?: { SEND_EMAIL?: SendEmailBinding },
): Promise<void> {
  let result: IngestResult;
  try {
    const raw = await new Response(message.raw).arrayBuffer();
    const authResults = message.headers.get('authentication-results');
    result = await ingestInboundEmail(raw, { authResults });
  } catch (err) {
    console.error('intake email ingest failed', err);
    // Reject so the sender's server retries / surfaces the failure rather than
    // the request being silently dropped.
    message.setReject('Temporary error processing your message — please try again later.');
    return;
  }

  if (result.accepted) {
    // Confirm receipt with a link to the plain-language status page. The intake
    // is already saved, so a send failure is non-fatal — just log it. Sent to
    // the authenticated From address, and only when the envelope agrees with
    // it (replyRecipient); otherwise the request is saved without a reply.
    const to = replyRecipient(message.from, result.from);
    if (!to) {
      console.warn('confirmation email skipped: envelope sender does not match the From domain');
      return;
    }
    try {
      await sendEmail(
        env?.SEND_EMAIL,
        confirmationEmail({
          to,
          subject: result.reply.subject,
          inReplyTo: result.reply.inReplyTo,
          statusUrl: statusUrlFor(result.intake_id),
        }),
      );
    } catch (err) {
      console.error('confirmation email failed', err);
    }
    return;
  }

  // An authenticated sender who just isn't a partner yet gets a friendly
  // onboarding email instead of a bounce. Never for unauthenticated/spoofed mail
  // (backscatter), and never when the envelope sender does not match the
  // authenticated From domain (replyRecipient). If the email isn't sent, fall
  // back to the SMTP reject so the sender still gets *something* — a reject is
  // answered inside the SMTP session, so it cannot be aimed at anyone else.
  const onboardTo =
    result.reason === 'sender_not_approved' ? replyRecipient(message.from, result.from) : null;
  if (onboardTo) {
    try {
      const sent = await sendEmail(
        env?.SEND_EMAIL,
        onboardingEmail({
          to: onboardTo,
          subject: result.reply?.subject ?? null,
          inReplyTo: result.reply?.inReplyTo ?? null,
        }),
      );
      if (sent) return;
    } catch (err) {
      console.error('onboarding email failed', err);
    }
  }
  message.setReject(REJECT_REASONS[result.reason]);
}
