import nodemailer from 'nodemailer';
import db from './db.js';

// Email works with any SMTP account (a Gmail app password is enough).
// SMS is left as an adapter: wire Twilio credentials in and sendSms starts working.
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;

export const emailEnabled = Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);

const transporter = emailEnabled
  ? nodemailer.createTransport({
      host: SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    })
  : null;

export async function sendEmail({ to, subject, text, html }) {
  if (!emailEnabled) {
    console.log(`[email:disabled] would send "${subject}" to ${to}`);
    return { sent: false, reason: 'SMTP not configured' };
  }
  try {
    await transporter.sendMail({ from: process.env.SMTP_FROM || SMTP_USER, to, subject, text, html });
    return { sent: true };
  } catch (err) {
    console.error('[email] send failed:', err.message);
    return { sent: false, reason: err.message };
  }
}

/**
 * SMS adapter. Drop in TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM and
 * this starts delivering; until then it logs so the escalation flow stays testable.
 */
export const smsEnabled = Boolean(
  process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM,
);

export async function sendSms({ to, body }) {
  if (!smsEnabled) {
    console.log(`[sms:disabled] would text ${to}: ${body}`);
    return { sent: false, reason: 'Twilio not configured' };
  }
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
  try {
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: to, From: process.env.TWILIO_FROM, Body: body }),
    });
    if (!resp.ok) throw new Error(`Twilio responded ${resp.status}`);
    return { sent: true };
  } catch (err) {
    console.error('[sms] send failed:', err.message);
    return { sent: false, reason: err.message };
  }
}

/** Alert a patient's emergency contacts and caregivers that doses are being missed. */
export async function alertContacts(patient, missedCount, details) {
  const contacts = db.prepare('SELECT * FROM emergency_contacts WHERE user_id = ?').all(patient.id);
  const caregivers = db.prepare(`
    SELECT u.name, u.email FROM care_links cl
    JOIN users u ON u.id = cl.caregiver_id
    WHERE cl.patient_id = ? AND cl.alert_on_miss = 1
  `).all(patient.id);

  const subject = `Medication alert: ${patient.name} has missed ${missedCount} doses`;
  const text = [
    `${patient.name} has missed ${missedCount} consecutive scheduled doses.`,
    '',
    details,
    '',
    'Sent automatically by MedRemind.',
  ].join('\n');

  const results = [];
  for (const c of contacts) {
    if (c.notify_after_missed > missedCount) continue;
    if (c.email) results.push(await sendEmail({ to: c.email, subject, text }));
    if (c.phone) results.push(await sendSms({ to: c.phone, body: `${subject}. ${details}` }));
  }
  for (const cg of caregivers) {
    if (cg.email) results.push(await sendEmail({ to: cg.email, subject, text }));
  }
  return results;
}
