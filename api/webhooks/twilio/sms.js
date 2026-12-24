// POST /api/webhooks/twilio/sms - inbound SMS from Twilio.
//
// THE single inbound webhook to configure in Twilio ("A message comes in").
// It does BOTH jobs that used to be split across two endpoints (so you no
// longer have to choose between reply-threading and STOP compliance):
//   1. Compliance keywords: STOP/UNSUBSCRIBE/… blocks texts to the sender
//      from every business; START/YES/UNSTOP undoes a STOP and nothing
//      more (api/_lib/sms.js). A "Yes" from someone who never opted out is
//      an ordinary reply and goes to the conversation like any other.
//   2. Any other text is routed by the sender's phone (last 10 digits) into
//      that client's message thread + notifies the owner.
//
// Configure IVY_TWILIO_AUTH_TOKEN so we can verify the signature.
import crypto from 'node:crypto';
import { sql } from '../../_lib/db.js';
import { readRawBody } from '../../_lib/body.js';
import { verifyTwilioSignature } from '../../_lib/twilio.js';
import { recordWebhookFailure, SIGNATURE_FAILURE } from '../../_lib/webhookFailures.js';
import { normalizePhone, recordSmsStop, recordSmsStart } from '../../_lib/sms.js';
import { notifyOwnerSafe } from '../../_lib/push.js';
import { markProcessed, releaseProcessed, withEventClaims } from '../../_lib/webhookDedup.js';

export const config = { api: { bodyParser: false } };

// Exact-keyword consent words (Twilio matches the same way). A reply like
// "STOP doing that" is NOT an opt-out - only a bare keyword counts.
const STOP_WORDS  = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const START_WORDS = new Set(['START', 'YES', 'UNSTOP']);

function twiml(res, body = '') {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/xml');
  res.end(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
}

// Wrapped so the event claim is stamped complete only once this returns
// (api/_lib/webhookDedup.js).
export default withEventClaims(handler);
async function handler(req, res) {
  if (req.method !== 'POST') { res.statusCode = 405; return res.end('Method Not Allowed'); }
  // Tracked across the try so the catch can release the dedup claim and let
  // Twilio's retry re-process the message instead of getting silently
  // deduped on a transient error. Same pattern as api/webhooks/billing.js.
  let claimedSid = null;
  try {
    const raw = await readRawBody(req);
    const params = Object.fromEntries(new URLSearchParams(raw));

    // Verify the request really came from Twilio (HMAC over URL + params).
    // Reconstruct the EXACT public URL Twilio signed against from the request
    // headers — matching the proven legacy api/sms/inbound.js handler. appUrl()
    // can diverge from the configured webhook URL (host/proto/path/query) and
    // would then 403 every inbound message.
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const url = `${proto}://${req.headers.host}${req.url || '/api/webhooks/twilio/sms'}`;
    if (!verifyTwilioSignature({ url, params, signature: req.headers['x-twilio-signature'] })) {
      await recordWebhookFailure({ source: 'twilio', eventType: SIGNATURE_FAILURE, message: 'Invalid signature' });
      res.statusCode = 403;
      return res.end('Invalid signature');
    }

    // Idempotency. Twilio redelivers on any non-2xx response or timeout;
    // without this a redelivered inbound SMS would double-insert into the
    // client's thread (and re-flip consent). Claim by MessageSid BEFORE
    // acting, mirroring the other provider webhooks.
    const messageSid = params.MessageSid || params.SmsSid || null;
    if (messageSid && !(await markProcessed('twilio', messageSid))) {
      return twiml(res); // already handled - ack so Twilio stops retrying
    }
    claimedSid = messageSid;

    const from = params.From || '';
    const text = (params.Body || '').toString().slice(0, 4000);
    const normalized = normalizePhone(from) || from;
    const last10 = (normalized.match(/\d/g) || []).join('').slice(-10);
    if (!last10 || last10.length < 10) return twiml(res); // can't route - ack + drop

    // ── Compliance keywords first (STOP / START) ──────────────────────
    // STOP blocks texts to this number from every business (one number =
    // one platform-level opt-out). START undoes that, for the records that
    // had agreed to texts before. Twilio auto-replies to STOP/START, so we
    // just record + ack.
    const keyword = (params.Body || '').trim().toUpperCase();
    if (STOP_WORDS.has(keyword)) {
      await recordSmsStop(last10);
      return twiml(res);
    }
    if (START_WORDS.has(keyword)) {
      const undone = await recordSmsStart(last10);
      // START and UNSTOP are only ever opt-in words. "Yes" is also what
      // people answer to "Can you do 3pm?": when there was no STOP to undo
      // it is a reply, and the owner should see it.
      if (undone > 0 || keyword !== 'YES') return twiml(res);
    }
    if (keyword === 'HELP' || keyword === 'INFO') {
      return twiml(res); // no state change - carrier/Twilio sends the HELP reply
    }

    // Find whose conversation this reply belongs to.
    //
    // Every business texts from the same shared numbers, and the same
    // person can be a client of more than one business. A reply is an
    // answer to the last text that person received, so it goes to the
    // business that texted this number most recently (sms_outbound_log,
    // written by sendClientSms). It used to go to whichever business had
    // the most recent conversation of any kind, including email and in-app
    // messages, so a client answering the salon's reminder could land in
    // the trainer's inbox.
    //
    // When no business has a recorded text to this number (texts sent
    // before this record existed), the old rule still applies, so no reply
    // is dropped.
    const { rows } = await sql`
      SELECT c.id AS client_id, c.workspace_id, t.id AS thread_id
        FROM clients c
        LEFT JOIN message_threads t ON t.client_id = c.id AND t.workspace_id = c.workspace_id
        LEFT JOIN sms_outbound_log o ON o.workspace_id = c.workspace_id AND o.phone_last10 = ${last10}
       WHERE c.phone IS NOT NULL
         AND right(regexp_replace(c.phone, '\\D', '', 'g'), 10) = ${last10}
       ORDER BY o.last_sent_at DESC NULLS LAST, t.last_message_at DESC NULLS LAST, c.created_at ASC, c.id ASC
       LIMIT 1
    `;
    const match = rows[0];
    if (!match) return twiml(res); // unknown sender - ack so Twilio doesn't retry

    // Ensure a thread exists.
    let threadId = match.thread_id;
    if (!threadId) {
      const tIns = await sql`
        INSERT INTO message_threads (workspace_id, client_id)
        VALUES (${match.workspace_id}, ${match.client_id})
        ON CONFLICT (workspace_id, client_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id
        RETURNING id
      `;
      threadId = tIns.rows[0].id;
    }

    await sql`
      INSERT INTO messages (thread_id, sender, text, meta)
      VALUES (${threadId}, 'client', ${text}, ${JSON.stringify({ channel: 'sms' })}::jsonb)
    `;
    const preview = (text || 'SMS').slice(0, 200);
    await sql`
      UPDATE message_threads SET
        last_message_at = NOW(), last_message_preview = ${preview}, unread_biz = unread_biz + 1
      WHERE id = ${threadId}
    `;

    await notifyOwnerSafe({
      workspaceId: match.workspace_id, type: 'messages',
      payload: { title: 'New text message', body: preview, url: `/messages?threadId=${threadId}`, tag: `thread-${threadId}` },
    });

    return twiml(res);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[twilio/sms] inbound failed:', err.message);
    // Processing threw after we claimed the MessageSid - release the claim
    // so Twilio's retry re-runs the handler rather than getting deduped.
    if (claimedSid) await releaseProcessed('twilio', claimedSid);
    // 500 (plain, not TwiML) so the failure is visible in Twilio's debugger
    // and the message is retried instead of silently dropped with a 200.
    await recordWebhookFailure({ source: 'twilio', eventType: 'inbound_sms', message: err.message });
    res.statusCode = 500;
    return res.end('Internal error');
  }
}
