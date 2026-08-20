import 'dotenv/config';
import express from 'express';
import cors from 'cors';

import { firebaseEnabled } from './lib/firestore.js';
import authRoutes from './routes/auth.js';
import photoRoutes from './routes/photo.js';
import medicineRoutes from './routes/medicines.js';
import doseRoutes from './routes/doses.js';
import pushRoutes from './routes/push.js';
import careRoutes from './routes/care.js';
import adminRoutes from './routes/admin.js';
import prescriptionRoutes from './routes/prescription.js';
import appointmentRoutes from './routes/appointments.js';
import { runTick, pruneOldSends, startInternalScheduler } from './lib/scheduler.js';
import { pushEnabled } from './lib/push.js';
import { aiEnabled, provider as aiProvider, activeModel } from './lib/prescription.js';
import { emailEnabled } from './lib/notify.js';

const app = express();
const PORT = Number(process.env.PORT || 4000);

// The app is served from Firebase Hosting, so requests are cross-origin.
// ALLOWED_ORIGINS is a comma-separated list; unset allows any origin, which is
// fine locally but should be set once you know your Hosting URL.
const allowed = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

app.use(cors({
  origin: allowed.length ? allowed : true,
  credentials: false,
}));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    firebase: firebaseEnabled,
    features: {
      push: pushEnabled,
      aiPrescription: aiEnabled,
      aiProvider: aiEnabled ? aiProvider : null,
      aiModel: aiEnabled ? activeModel() : null,
      email: emailEnabled,
    },
  });
});

/**
 * Reminder tick.
 *
 * Called every minute by an external cron (cron-job.org) — this both drives
 * reminders and keeps a free Render instance from sleeping. Protected by a
 * shared secret so it cannot be triggered by anyone who finds the URL.
 */
app.all('/api/tick', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const supplied = req.query.key || req.headers['x-cron-key'];

  if (!secret) {
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server' });
  }
  if (supplied !== secret) {
    return res.status(401).json({ error: 'Bad cron key' });
  }
  if (!firebaseEnabled) {
    return res.status(503).json({ error: 'Firebase credentials are not configured' });
  }

  try {
    const result = await runTick();
    // Occasionally tidy the dedupe records rather than running a second job.
    if (new Date().getUTCMinutes() === 4) await pruneOldSends();
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[tick] failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// Public: a notification image is fetched by the browser without our headers.
app.use('/api/photo', photoRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/medicines', medicineRoutes);
app.use('/api/doses', doseRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/care', careRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/prescription', prescriptionRoutes);
app.use('/api/appointments', appointmentRoutes);

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Multer, JSON-parse and async route errors all land here.
app.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'That image is too large. Keep photos under 8 MB.' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed request body' });
  }
  console.error('[server]', err);
  res.status(500).json({ error: 'Something went wrong on the server' });
});

app.listen(PORT, () => {
  console.log(`\nMedRemind API on port ${PORT}`);
  console.log(`  Firebase           : ${firebaseEnabled ? 'connected' : 'MISSING - set FIREBASE_SERVICE_ACCOUNT'}`);
  console.log(`  push notifications : ${pushEnabled ? 'on' : 'off (run: npm run genvapid)'}`);
  console.log(`  AI prescriptions   : ${aiEnabled ? `on (${aiProvider}: ${activeModel()})` : 'off (set GROQ_API_KEY)'}`);
  console.log(`  reminder cron      : ${process.env.CRON_SECRET ? 'ready at /api/tick' : 'CRON_SECRET not set'}`);
  console.log(`  emergency email    : ${emailEnabled ? 'on' : 'off (set SMTP_*)'}`);
  console.log('');

  // Fires reminders while this process is awake. The external /api/tick ping
  // covers the case where a free host has put it to sleep.
  if (firebaseEnabled) startInternalScheduler();
});
