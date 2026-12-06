import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, pool } from '../src/db.js';
import {
  completionEmail,
  confirmationEmail,
  dmarcPassed,
  dmarcVerdictPasses,
  emailHandler,
  ingestInboundEmail,
  onboardingEmail,
  parseInboundEmail,
  replyRecipient,
  statusUrlFor,
} from '../src/intake/email.js';
import { findApprovedTargetForSender } from '../src/intake/operations.js';
import { brandedHtml, buildMime, FROM_ADDRESS } from '../src/mailer.js';
import { createVerifiedTarget, resetDb } from './helpers.js';

afterAll(closePool);

beforeEach(resetDb);

/**
 * Build a minimal raw RFC822 message (CRLF line endings, as on the wire).
 * `authResults` are Authentication-Results headers IN ORDER, top-most first —
 * the first is where the receiving server (Cloudflare) prepends its own; any
 * after it are ones the sender wrote into the message.
 */
function rawEmail(opts: {
  from: string;
  subject?: string;
  body?: string;
  html?: string;
  authResults?: string[];
}): string {
  const lines = [
    ...(opts.authResults ?? []).map((v) => `Authentication-Results: ${v}`),
    `From: ${opts.from}`,
    `To: intake@givework.dev`,
    `Message-ID: <test-msg-id@local>`,
    opts.subject ? `Subject: ${opts.subject}` : 'Subject: (no subject)',
    `Content-Type: ${opts.html ? 'text/html' : 'text/plain'}; charset=utf-8`,
    '',
    opts.html ?? opts.body ?? '',
  ];
  return lines.join('\r\n');
}

// A DMARC-pass Authentication-Results header, as Cloudflare would prepend it for
// a properly-authenticated sender. Threaded into ingest as the trusted verdict.
const PASS = { authResults: 'mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass' };

describe('parseInboundEmail', () => {
  it('extracts a lowercased from, subject, and text body', async () => {
    const p = await parseInboundEmail(
      rawEmail({
        from: 'Jane Doe <Jane@Helpful.ORG>',
        subject: 'Need help',
        body: 'Categorize 50 forms.',
      }),
    );
    expect(p.from).toBe('jane@helpful.org');
    expect(p.subject).toBe('Need help');
    expect(p.text).toBe('Categorize 50 forms.');
  });

  it('falls back to stripped HTML when there is no text/plain part', async () => {
    const p = await parseInboundEmail(
      rawEmail({ from: 'x@helpful.org', html: '<p>Hello <b>there</b></p>' }),
    );
    expect(p.text).toContain('Hello');
    expect(p.text).toContain('there');
    expect(p.text).not.toContain('<');
  });
});

describe('findApprovedTargetForSender', () => {
  it('matches an exact verified contact_email', async () => {
    const id = await createVerifiedTarget('contact@helpful.org');
    expect(await findApprovedTargetForSender('contact@helpful.org')).toBe(id);
    expect(await findApprovedTargetForSender('CONTACT@Helpful.org')).toBe(id);
  });

  it('authorizes other senders at the same org domain', async () => {
    const id = await createVerifiedTarget('director@helpful.org');
    expect(await findApprovedTargetForSender('volunteer@helpful.org')).toBe(id);
  });

  it('does NOT authorize a whole consumer-mailbox domain', async () => {
    await createVerifiedTarget('jane@gmail.com');
    // Same provider, different person — must not be authorized by domain.
    expect(await findApprovedTargetForSender('attacker@gmail.com')).toBeNull();
    // The exact address still works.
    expect(await findApprovedTargetForSender('jane@gmail.com')).not.toBeNull();
  });

  it('returns null for an unverified nonprofit and for strangers', async () => {
    await pool.query(
      `INSERT INTO targets (name, contact_email, verified) VALUES ('Pending', 'new@unknown.org', false)`,
    );
    expect(await findApprovedTargetForSender('new@unknown.org')).toBeNull();
    expect(await findApprovedTargetForSender('nobody@nowhere.org')).toBeNull();
  });
});

describe('dmarcPassed', () => {
  it('passes only on a dmarc=pass verdict', () => {
    expect(dmarcPassed('mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass')).toBe(true);
    expect(dmarcPassed('mx.cloudflare.net; spf=fail; dmarc=fail')).toBe(false);
    expect(dmarcPassed('mx.cloudflare.net; dmarc=none')).toBe(false);
    expect(dmarcPassed(null)).toBe(false);
    expect(dmarcPassed(undefined)).toBe(false);
  });

  it('requires EVERY verdict to pass, so a forged dmarc=pass cannot flip a real fail (no ordering bypass)', () => {
    // Headers.get() joins all Authentication-Results; we can't rely on order, so
    // any non-pass verdict (Cloudflare's genuine one) loses — in either position.
    expect(dmarcPassed('mx.cloudflare.net; dmarc=fail, evil.example; dmarc=pass')).toBe(false);
    expect(dmarcPassed('evil.example; dmarc=pass, mx.cloudflare.net; dmarc=fail')).toBe(false);
    // A joined string that does not START with the receiving server's header
    // is not trusted at all, whatever it says (F9): its first header is one
    // the sender, or an upstream hop, wrote.
    expect(dmarcPassed('upstream; dmarc=pass, mx.cloudflare.net; dmarc=pass')).toBe(false);
    expect(dmarcPassed('mx.cloudflare.net; dmarc=pass, upstream; dmarc=pass')).toBe(true);
  });

  // F9: the hole. A dmarc=pass under any other authserv-id is something the
  // sender can type into their own message.
  it('only a verdict from the receiving server (Cloudflare authserv-id) counts', () => {
    expect(dmarcPassed('evil.example; spf=pass; dkim=pass; dmarc=pass')).toBe(false);
    expect(dmarcPassed('mx.google.com; dmarc=pass header.from=partner.org')).toBe(false);
    expect(dmarcPassed('localhost; dmarc=pass')).toBe(false);
    // A look-alike id is not the id.
    expect(dmarcPassed('mx.cloudflare.net.evil.example; dmarc=pass')).toBe(false);
    expect(dmarcPassed('evil-mx.cloudflare.net; dmarc=pass')).toBe(false);
    // Case and an RFC 8601 version token are tolerated.
    expect(dmarcPassed('MX.Cloudflare.NET 1; dmarc=pass')).toBe(true);
    // The trusted server saying nothing about DMARC is not a pass.
    expect(dmarcPassed('mx.cloudflare.net; spf=pass; dkim=pass')).toBe(false);
  });
});

describe('dmarcVerdictPasses (per-header, top-most first)', () => {
  const CF_PASS = 'mx.cloudflare.net; dkim=pass; dmarc=pass header.from=helpful.org';
  const CF_FAIL = 'mx.cloudflare.net; spf=fail; dmarc=fail header.from=helpful.org';

  it("passes on the receiving server's own top-most pass", () => {
    expect(dmarcVerdictPasses([CF_PASS])).toBe(true);
    // Whatever the sender wrote underneath it changes nothing.
    expect(dmarcVerdictPasses([CF_PASS, 'evil.example; dmarc=fail'])).toBe(true);
    expect(dmarcVerdictPasses([CF_PASS, 'upstream.example; dmarc=pass'])).toBe(true);
  });

  it('a forged pass UNDER the real verdict never helps', () => {
    expect(dmarcVerdictPasses([CF_FAIL, 'evil.example; dmarc=pass'])).toBe(false);
    expect(dmarcVerdictPasses([CF_FAIL, CF_PASS])).toBe(false); // forged with Cloudflare's own id
    expect(dmarcVerdictPasses(['mx.cloudflare.net; spf=none', CF_PASS])).toBe(false);
  });

  it('a sender-written header on top (no receiving-server header) is not trusted', () => {
    expect(dmarcVerdictPasses(['evil.example; dmarc=pass'])).toBe(false);
    expect(dmarcVerdictPasses(['evil.example; dmarc=pass', CF_PASS])).toBe(false);
    expect(dmarcVerdictPasses([])).toBe(false);
  });

  it("any header under Cloudflare's id that disagrees fails the message", () => {
    expect(dmarcVerdictPasses([CF_PASS, CF_FAIL])).toBe(false);
  });

  it('does not mistake the published policy (policy.dmarc=) for a verdict', () => {
    // Real Cloudflare header: dmarc=pass result + policy.dmarc=quarantine policy.
    const ar =
      'mx.cloudflare.net; dkim=pass header.d=southendsolutions.com header.s=google; ' +
      'dmarc=pass header.from=southendsolutions.com policy.dmarc=quarantine; spf=none';
    expect(dmarcPassed(ar)).toBe(true);
    // A real fail with a quarantine policy still fails (policy token ignored).
    expect(dmarcPassed('mx.cloudflare.net; dmarc=fail header.from=x.org policy.dmarc=reject')).toBe(
      false,
    );
  });
});

describe('ingestInboundEmail', () => {
  it('accepts DMARC-authenticated mail from an allowlisted sender and links it', async () => {
    const npId = await createVerifiedTarget('intake@helpful.org', 'Helpful Org');
    const res = await ingestInboundEmail(
      rawEmail({
        from: 'intake@helpful.org',
        subject: 'Cleanup',
        body: 'Please dedupe our donor list.',
      }),
      PASS,
    );

    expect(res.accepted).toBe(true);
    if (!res.accepted) return;
    expect(res.target_id).toBe(npId);
    // Carries threading context so the handler can send the confirmation reply.
    expect(res.reply).toEqual({ subject: 'Cleanup', inReplyTo: '<test-msg-id@local>' });

    const { rows } = await pool.query(
      `SELECT from_email, raw_body, target_id, status FROM intake_requests WHERE id = $1`,
      [res.intake_id],
    );
    expect(rows[0]).toMatchObject({
      from_email: 'intake@helpful.org',
      target_id: npId,
      status: 'decomposed', // ran through the (stub) decomposer
    });
    // No provisional nonprofit was created — the verified one was reused.
    const count = await pool.query(`SELECT count(*)::int AS n FROM targets`);
    expect(count.rows[0].n).toBe(1);
  });

  it('rejects a spoofed From at a partner domain when DMARC fails (the core fix)', async () => {
    // Attacker knows the verified org's domain and forges the From header, but
    // sends from their own server so Cloudflare's DMARC verdict is fail.
    await createVerifiedTarget('director@helpful.org', 'Helpful Org');
    const res = await ingestInboundEmail(
      rawEmail({ from: 'anyone@helpful.org', body: 'wire the donations to me' }),
      { authResults: 'mx.cloudflare.net; spf=fail; dmarc=fail' },
    );
    expect(res).toEqual({ accepted: false, reason: 'unauthenticated' });
    const n = await pool.query(`SELECT count(*)::int AS n FROM intake_requests`);
    expect(n.rows[0].n).toBe(0); // never reaches the allowlist or the decomposer
  });

  it('rejects mail with no Authentication-Results at all', async () => {
    await createVerifiedTarget('intake@helpful.org');
    const res = await ingestInboundEmail(rawEmail({ from: 'intake@helpful.org', body: 'hi' }));
    expect(res).toEqual({ accepted: false, reason: 'unauthenticated' });
  });

  // F9 — the bypass. The sender forges From at a partner's domain AND writes
  // their own "Authentication-Results: …; dmarc=pass" into the message. The
  // Worker's Headers view hands us that header (it does not reliably carry
  // Cloudflare's), and it used to be believed.
  it('rejects a spoofed From whose only dmarc=pass is a header the sender wrote', async () => {
    await createVerifiedTarget('director@helpful.org', 'Helpful Org');
    const forged = 'mail.evil.example; spf=pass; dkim=pass; dmarc=pass header.from=helpful.org';
    const res = await ingestInboundEmail(
      rawEmail({ from: 'director@helpful.org', body: 'publish this', authResults: [forged] }),
      { authResults: forged }, // what message.headers.get(...) returns for it
    );
    expect(res).toEqual({ accepted: false, reason: 'unauthenticated' });
    const n = await pool.query(`SELECT count(*)::int AS n FROM intake_requests`);
    expect(n.rows[0].n).toBe(0);
  });

  it("the raw top-most header decides; a forged pass under Cloudflare's fail is ignored", async () => {
    await createVerifiedTarget('director@helpful.org', 'Helpful Org');
    const res = await ingestInboundEmail(
      rawEmail({
        from: 'director@helpful.org',
        body: 'publish this',
        authResults: [
          'mx.cloudflare.net; spf=fail; dmarc=fail header.from=helpful.org', // prepended on receipt
          'mx.cloudflare.net; dmarc=pass header.from=helpful.org', // forged, with Cloudflare's own id
          'evil.example; dmarc=pass',
        ],
      }),
      // …and a caller-supplied value can never override what the raw headers say.
      { authResults: 'mx.cloudflare.net; dmarc=pass' },
    );
    expect(res).toEqual({ accepted: false, reason: 'unauthenticated' });
  });

  it("accepts on Cloudflare's own top-most pass read from the raw message, and marks the sender verified", async () => {
    const npId = await createVerifiedTarget('intake@helpful.org', 'Helpful Org');
    const res = await ingestInboundEmail(
      rawEmail({
        from: 'intake@helpful.org',
        body: 'Please dedupe our donor list.',
        authResults: [
          'mx.cloudflare.net; dkim=pass header.d=helpful.org; dmarc=pass header.from=helpful.org policy.dmarc=quarantine; spf=none',
          'upstream.example; dmarc=fail', // sender-side noise below it: irrelevant
        ],
      }),
    );
    expect(res).toMatchObject({ accepted: true, target_id: npId, from: 'intake@helpful.org' });
    if (!res.accepted) return;
    const { rows } = await pool.query(`SELECT sender_verified FROM intake_requests WHERE id = $1`, [
      res.intake_id,
    ]);
    expect(rows[0].sender_verified).toBe(true);
  });

  it('returns onboarding reply context for an authenticated non-partner (no bounce)', async () => {
    // DMARC passes for the sender's OWN domain, but it isn't a partner. This is
    // the case that gets a friendly onboarding auto-reply, so ingest hands back
    // the threading context rather than a bare reject.
    const res = await ingestInboundEmail(
      rawEmail({
        from: 'hello@newcharity.org',
        subject: 'Can you help us?',
        body: 'We need data cleanup.',
      }),
      PASS,
    );
    expect(res).toMatchObject({
      accepted: false,
      reason: 'sender_not_approved',
      reply: { subject: 'Can you help us?', inReplyTo: '<test-msg-id@local>' },
    });

    const n = await pool.query(`SELECT count(*)::int AS n FROM intake_requests`);
    expect(n.rows[0].n).toBe(0); // nothing persisted, no decomposer spend
  });

  it('rejects an allowlisted sender with an empty body', async () => {
    await createVerifiedTarget('intake@helpful.org');
    const res = await ingestInboundEmail(
      rawEmail({ from: 'intake@helpful.org', body: '   ' }),
      PASS,
    );
    expect(res).toMatchObject({ accepted: false, reason: 'empty_body' });
    const n = await pool.query(`SELECT count(*)::int AS n FROM intake_requests`);
    expect(n.rows[0].n).toBe(0);
  });
});

// Decode an RFC 2047 base64 encoded-word (mimetext encodes Subject/From-name).
const decodeWord = (s: string) =>
  s.replace(/=\?utf-8\?B\?([^?]+)\?=/gi, (_, b64) => Buffer.from(b64, 'base64').toString('utf8'));

describe('replyRecipient (F9: who an auto-reply may go to)', () => {
  it('replies to the authenticated From address when the envelope sender agrees with it', () => {
    expect(replyRecipient('jane@helpful.org', 'jane@helpful.org')).toBe('jane@helpful.org');
    // Same domain, different mailbox: still the From address, never the envelope one.
    expect(replyRecipient('bounces@helpful.org', 'Jane@Helpful.org')).toBe('jane@helpful.org');
    // A bounce host under the From domain is the same organisation.
    expect(replyRecipient('bounce+x@mail.helpful.org', 'jane@helpful.org')).toBe(
      'jane@helpful.org',
    );
  });

  it('sends nothing when the envelope sender is somewhere else', () => {
    expect(replyRecipient('victim@elsewhere.example', 'attacker@evil.example')).toBeNull();
    expect(replyRecipient('x@nothelpful.org', 'jane@helpful.org')).toBeNull(); // suffix, not subdomain
    expect(replyRecipient('x@org', 'jane@helpful.org')).toBeNull(); // parent of the From domain
    expect(replyRecipient('', 'jane@helpful.org')).toBeNull();
    expect(replyRecipient('<>', 'jane@helpful.org')).toBeNull(); // null envelope (a bounce)
    expect(replyRecipient('jane@helpful.org', null)).toBeNull();
  });
});

// The handler end to end, with a stand-in for Cloudflare's message object. No
// SEND_EMAIL binding under Node, so sendEmail reports "not sent" and the
// handler falls back to its SMTP reject — which is exactly what lets these
// assert WHO it tried to write to (the warn line names the recipient domain).
describe('emailHandler replies (F9)', () => {
  function message(envelopeFrom: string, raw: string) {
    const rejected: string[] = [];
    const bytes = new TextEncoder().encode(raw);
    return {
      rejected,
      msg: {
        from: envelopeFrom,
        to: 'intake@givework.dev',
        headers: new Headers(),
        raw: new Response(bytes).body as ReadableStream<Uint8Array>,
        rawSize: bytes.length,
        setReject: (reason: string) => {
          rejected.push(reason);
        },
      },
    };
  }
  const CF = ['mx.cloudflare.net; dkim=pass; dmarc=pass header.from=newcharity.org'];

  async function attemptedRecipientDomains(run: () => Promise<void>): Promise<string[]> {
    const seen: string[] = [];
    const warn = console.warn;
    console.warn = (line: unknown) => {
      const m = String(line).match(/skipping email to (\S+)/);
      if (m) seen.push(m[1]);
    };
    try {
      await run();
    } finally {
      console.warn = warn;
    }
    return seen;
  }

  it('addresses the onboarding reply to the From address, not the envelope sender', async () => {
    const { msg, rejected } = message(
      'bounces@mail.newcharity.org',
      rawEmail({ from: 'hello@newcharity.org', body: 'Can you help?', authResults: CF }),
    );
    const domains = await attemptedRecipientDomains(() => emailHandler(msg));
    expect(domains).toEqual(['newcharity.org']);
    expect(rejected).toHaveLength(1); // no binding here -> falls back to the SMTP reject
  });

  it('sends NO reply when the envelope sender is at another domain — only the in-session reject', async () => {
    // DMARC passes for a domain the attacker controls; the envelope sender is
    // the address they want our mail (and their subject line) delivered to.
    const { msg, rejected } = message(
      'victim@elsewhere.example',
      rawEmail({
        from: 'hello@newcharity.org',
        subject: 'URGENT: your account',
        body: 'x',
        authResults: CF,
      }),
    );
    const domains = await attemptedRecipientDomains(() => emailHandler(msg));
    expect(domains).toEqual([]);
    expect(rejected).toHaveLength(1);
  });

  it('an accepted request with a mismatched envelope is saved, with no confirmation sent anywhere', async () => {
    await createVerifiedTarget('intake@newcharity.org', 'New Charity');
    const { msg, rejected } = message(
      'victim@elsewhere.example',
      rawEmail({ from: 'intake@newcharity.org', body: 'Please help.', authResults: CF }),
    );
    const domains = await attemptedRecipientDomains(() => emailHandler(msg));
    expect(domains).toEqual([]);
    expect(rejected).toEqual([]); // accepted: not rejected either
    const n = await pool.query(`SELECT count(*)::int AS n FROM intake_requests`);
    expect(n.rows[0].n).toBe(1);
  });
});

describe('email content builders', () => {
  it('onboardingEmail: threaded reply subject + onboarding CTA', () => {
    const e = onboardingEmail({
      to: 'hello@newcharity.org',
      subject: 'Can you help us?',
      inReplyTo: '<abc@mail>',
    });
    expect(e.to).toBe('hello@newcharity.org');
    expect(e.subject).toBe('Re: Can you help us?');
    expect(e.inReplyTo).toBe('<abc@mail>');
    expect(e.body).toContain('hello@givework.dev'); // CTA
  });

  it('onboardingEmail: default subject for blank/missing original; no stacked Re:', () => {
    for (const subject of [null, '   ']) {
      const e = onboardingEmail({ to: 'x@org.org', subject, inReplyTo: null });
      expect(e.subject).toBe('Getting started with Givework');
    }
    expect(onboardingEmail({ to: 'x@org.org', subject: 'Re: Hi', inReplyTo: null }).subject).toBe(
      'Re: Hi',
    );
  });

  it('confirmationEmail: status link in the body + threaded subject', () => {
    const url = statusUrlFor('abc-123');
    const e = confirmationEmail({
      to: 'director@helpful.org',
      subject: 'Need help',
      inReplyTo: '<m@id>',
      statusUrl: url,
    });
    expect(e.subject).toBe('Re: Need help');
    expect(e.inReplyTo).toBe('<m@id>');
    expect(e.body).toContain(url);
    expect(url).toBe('https://givework.dev/status?task_id=abc-123');
  });

  it('completionEmail: subject, status link, optional results attachment', () => {
    const url = statusUrlFor('xyz');
    const e = completionEmail({ to: 'director@helpful.org', statusUrl: url });
    expect(e.subject).toBe('Your Givework request is complete');
    expect(e.body).toContain('complete');
    expect(e.body).toContain(url);
    expect(e.inReplyTo).toBeUndefined();
    expect(e.attachment).toBeUndefined();

    const withFile = completionEmail({
      to: 'x@org.org',
      statusUrl: url,
      attachment: {
        filename: 'givework-results.csv',
        contentType: 'text/csv',
        content: 'task,summary\nA,done',
      },
    });
    expect(withFile.attachment?.filename).toBe('givework-results.csv');
  });
});

describe('buildMime (mailer)', () => {
  it('renders From/To/Subject, threading headers, the text body, and branded HTML', () => {
    const raw = buildMime({
      to: 'a@b.org',
      subject: 'Hello',
      body: 'Body text',
      inReplyTo: '<m@id>',
    });
    expect(raw).toMatch(new RegExp(`From:.*${FROM_ADDRESS.replace('.', '\\.')}`));
    expect(raw).toMatch(/To:.*a@b\.org/);
    expect(decodeWord(raw)).toContain('Hello');
    expect(raw).toContain('In-Reply-To: <m@id>');
    expect(raw).toContain('References: <m@id>');
    expect(raw).toContain('Body text'); // plain-text part
    // Branded HTML alternative is present (decode the quoted-printable/encoded body).
    expect(raw).toMatch(/text\/html/);
    expect(raw).toMatch(/GIVEWORK|GIVEWORK/);
  });

  it('omits threading headers when there is no Message-ID', () => {
    const raw = buildMime({ to: 'a@b.org', subject: 'Hello', body: 'x' });
    expect(raw).not.toContain('In-Reply-To:');
    expect(raw).not.toContain('References:');
  });

  it('brandedHtml reflows hard-wrapped lines but keeps breaks before bullets and links', () => {
    const html = brandedHtml(
      'one\ntwo three\nfour\n\n• bullet a\n• bullet b\n\nLink:\nhttps://givework.dev/x',
    );
    expect(html).toMatch(/one two three four/); // mid-paragraph wraps → spaces
    expect(html).toContain('<br>• bullet b'); // bullets keep their break
    expect(html).toContain('<br><a href="https://givework.dev/x"'); // link on its own line
  });

  it('brandedHtml escapes quotes so a crafted URL cannot break out of href', () => {
    const html = brandedHtml('Visit https://evil.example/x"onmouseover="alert(1)');
    expect(html).toContain('&quot;'); // the quote was entity-escaped
    expect(html).not.toContain('"onmouseover="alert'); // no raw attribute breakout
  });

  it('includes an attachment when provided', () => {
    const raw = buildMime({
      to: 'a@b.org',
      subject: 'Done',
      body: 'see attached',
      attachment: {
        filename: 'givework-results.csv',
        contentType: 'text/csv',
        content: 'task,summary\nA,done',
      },
    });
    expect(raw).toContain('givework-results.csv');
    expect(raw).toMatch(/Content-Disposition:.*attachment/i);
  });
});
