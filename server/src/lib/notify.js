import nodemailer from 'nodemailer';

// Email works with any SMTP account (a Gmail app password is enough).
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
 * Alert a patient's caregivers and emergency contacts that doses are being
 * missed.
 *
 * Email only. Text messages needed a paid Twilio account, which put the one
 * feature meant to raise the alarm behind a credit card — and a family member
 * who has the app already gets a push notification, which arrives faster and
 * costs nothing.
 */
export async function alertContacts(patient, missedCount, details, contacts = [], caregivers = []) {
  const subject = `Medication alert: ${patient.name} has missed ${missedCount} doses`;
  const text = [
    `${patient.name} has missed ${missedCount} scheduled doses in a row and has`,
    'not responded to the reminders.',
    '',
    details,
    '',
    'Please check on them.',
    '',
    'Sent automatically by MedRemind.',
  ].join('\n');

  const html = `
    <p><strong>${patient.name}</strong> has missed <strong>${missedCount}</strong> scheduled
    doses in a row and has not responded to the reminders.</p>
    <pre style="font:14px/1.5 monospace;background:#f4f7f5;padding:12px;border-radius:8px">${details}</pre>
    <p>Please check on them.</p>
    <p style="color:#667;font-size:12px">Sent automatically by MedRemind.</p>
  `;

  const results = [];
  for (const c of contacts) {
    if ((Number(c.notifyAfterMissed) || MISSED_ALERT_THRESHOLD) > missedCount) continue;
    if (c.email) results.push(await sendEmail({ to: c.email, subject, text, html }));
  }
  for (const cg of caregivers) {
    if (cg.email) results.push(await sendEmail({ to: cg.email, subject, text, html }));
  }
  return results;
}

/**
 * Missed doses in a row before anyone else is told.
 *
 * Five, so a single forgotten tablet does not pull a relative out of a meeting.
 * At five the pattern is no longer an oversight — the reminders have been
 * arriving and going unanswered, which is exactly the situation somebody else
 * needs to know about.
 */
export const MISSED_ALERT_THRESHOLD = 5;
