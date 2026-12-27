// Test data for the browser tests: one business that takes bookings and
// card payments, one of its clients (who also has a portal login), and an
// unpaid invoice with its public link.
import crypto from 'node:crypto';
import { sql } from '../../api/_lib/db.js';
import { hashPassword } from '../../api/_lib/auth.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from '../../src/lib/legal.js';

export const PASSWORD = 'correct-horse-battery-9';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
// Open 9 to 5 every day, so a slot exists whichever day the test runs.
const OPEN_DAILY = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [{ start: 540, end: 1020 }]]));

export async function seedBusiness(tag) {
  const passwordHash = await hashPassword(PASSWORD);
  const ownerEmail = `${tag}-owner@example.com`;
  const clientEmail = `${tag}-client@example.com`;
  const slug = `${tag}-studio`;
  const ownerId = (await sql`
    INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at, privacy_version, privacy_accepted_at)
    VALUES (${ownerEmail}, ${passwordHash}, 'Jordan Rivers', NOW(), ${CURRENT_TERMS_VERSION}, NOW(), ${CURRENT_PRIVACY_VERSION}, NOW())
    RETURNING id`).rows[0].id;
  const workspaceId = (await sql`
    INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${ownerId}, 'Rivers Massage', 'active', NOW() + INTERVAL '30 days', NOW())
    RETURNING id`).rows[0].id;
  await sql.query(
    `INSERT INTO calendar_settings (workspace_id, biz_name, slug, slot_minutes, min_notice_hours, availability)
     VALUES ($1, 'Rivers Massage', $2, 30, 0, $3::jsonb)
     ON CONFLICT (workspace_id) DO UPDATE SET biz_name = 'Rivers Massage', slug = $2, slot_minutes = 30, min_notice_hours = 0, availability = $3::jsonb`,
    [workspaceId, slug, JSON.stringify(OPEN_DAILY)],
  );
  const stripeAccount = `acct_${tag.replace(/[^a-z0-9]/gi, '')}`;
  await sql`
    INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status)
    VALUES (${workspaceId}, ${stripeAccount}, 'complete')
    ON CONFLICT (workspace_id) DO UPDATE SET stripe_connect_user_id = ${stripeAccount}, stripe_onboarding_status = 'complete'`;
  const serviceId = (await sql`
    INSERT INTO services (workspace_id, name, duration_minutes, capacity, price)
    VALUES (${workspaceId}, 'Free Consultation', 30, 1, 0) RETURNING id`).rows[0].id;

  const clientUserId = (await sql`
    INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at, privacy_version, privacy_accepted_at, signup_role)
    VALUES (${clientEmail}, ${passwordHash}, 'Sam Okafor', NOW(), ${CURRENT_TERMS_VERSION}, NOW(), ${CURRENT_PRIVACY_VERSION}, NOW(), 'client')
    RETURNING id`).rows[0].id;
  const clientId = (await sql`
    INSERT INTO clients (workspace_id, name, email, stage)
    VALUES (${workspaceId}, 'Sam Okafor', ${clientEmail}, 'active') RETURNING id`).rows[0].id;

  const invoiceToken = crypto.randomBytes(24).toString('hex');
  const invoiceId = (await sql`
    INSERT INTO invoices (workspace_id, client_id, client_name, client_email, number, status, items, tax_rate, discount, view_token_hash, sent_at)
    VALUES (${workspaceId}, ${clientId}, 'Sam Okafor', ${clientEmail}, 'INV-1001', 'sent',
            ${JSON.stringify([{ id: 'li1', description: 'Deep tissue massage', quantity: 1, rate: 120 }])}::jsonb, 0, 0, ${sha(invoiceToken)}, NOW())
    RETURNING id`).rows[0].id;

  return { ownerId, ownerEmail, workspaceId, slug, stripeAccount, serviceId, clientUserId, clientId, clientEmail, invoiceId, invoiceToken };
}
