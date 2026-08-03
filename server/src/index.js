import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import './lib/db.js';
import authRoutes from './routes/auth.js';
import medicineRoutes from './routes/medicines.js';
import doseRoutes from './routes/doses.js';
import pushRoutes from './routes/push.js';
import careRoutes from './routes/care.js';
import prescriptionRoutes from './routes/prescription.js';
import { startScheduler } from './lib/scheduler.js';
import { pushEnabled } from './lib/push.js';
import { aiEnabled, provider as aiProvider } from './lib/prescription.js';
import { emailEnabled, smsEnabled } from './lib/notify.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 4000);

app.use(cors({ origin: process.env.CORS_ORIGIN || true }));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    features: {
      push: pushEnabled,
      aiPrescription: aiEnabled,
      aiProvider: aiEnabled ? aiProvider : null,
      email: emailEnabled,
      sms: smsEnabled,
    },
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/medicines', medicineRoutes);
app.use('/api/doses', doseRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/care', careRoutes);
app.use('/api/prescription', prescriptionRoutes);

// Serve the built PWA in production so one process hosts everything.
const clientDist = path.join(__dirname, '../../client/dist');
app.use(express.static(clientDist));
app.get(/^\/(?!api\/).*/, (req, res, next) => {
  res.sendFile(path.join(clientDist, 'index.html'), (err) => err && next());
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Multer and JSON parse errors arrive here as 4-arg middleware.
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
  console.log(`\nMedRemind API on http://localhost:${PORT}`);
  console.log(`  push notifications : ${pushEnabled ? 'on' : 'off (run: npm run genvapid)'}`);
  console.log(`  AI prescriptions   : ${aiEnabled ? `on (${aiProvider})` : 'off (set GROQ_API_KEY - free tier)'}`);
  console.log(`  emergency email    : ${emailEnabled ? 'on' : 'off (set SMTP_*)'}`);
  console.log(`  emergency SMS      : ${smsEnabled ? 'on' : 'off (set TWILIO_*)'}\n`);
  startScheduler();
});
