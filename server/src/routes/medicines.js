import { Router } from 'express';
import db from '../lib/db.js';
import { requireAuth, resolvePatient, requireEdit } from '../lib/auth.js';
import { nowInTz } from '../lib/time.js';

const router = Router();
router.use(requireAuth, resolvePatient);

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateBody(body) {
  const { name, startDate, schedules } = body ?? {};
  if (!name?.trim()) return 'Medicine name is required';
  if (startDate && !DATE_RE.test(startDate)) return 'Start date must be YYYY-MM-DD';
  if (body.endDate && !DATE_RE.test(body.endDate)) return 'End date must be YYYY-MM-DD';
  if (body.endDate && startDate && body.endDate < startDate) return 'End date cannot be before the start date';
  if (!Array.isArray(schedules) || schedules.length === 0) return 'Add at least one reminder time';
  for (const s of schedules) {
    if (!TIME_RE.test(s.time ?? '')) return `"${s.time}" is not a valid 24-hour time (use HH:MM)`;
    if (s.daysMask !== undefined && (s.daysMask < 1 || s.daysMask > 127)) return 'Invalid day selection';
    if (s.quantity !== undefined && !(s.quantity > 0)) return 'Dose quantity must be greater than zero';
  }
  const times = schedules.map((s) => s.time);
  if (new Set(times).size !== times.length) return 'Two reminders share the same time';
  return null;
}

function withSchedules(medicine) {
  if (!medicine) return null;
  const schedules = db
    .prepare('SELECT id, time_of_day AS time, days_mask AS daysMask, quantity FROM schedules WHERE medicine_id = ? ORDER BY time_of_day')
    .all(medicine.id);
  return {
    id: medicine.id,
    name: medicine.name,
    dosage: medicine.dosage,
    form: medicine.form,
    instructions: medicine.instructions,
    startDate: medicine.start_date,
    endDate: medicine.end_date,
    active: !!medicine.active,
    stockCount: medicine.stock_count,
    refillThreshold: medicine.refill_threshold,
    schedules,
  };
}

router.get('/', (req, res) => {
  const includeInactive = req.query.includeInactive === 'true';
  const rows = db
    .prepare(`SELECT * FROM medicines WHERE user_id = ? ${includeInactive ? '' : 'AND active = 1'} ORDER BY name`)
    .all(req.patientId);
  res.json({ medicines: rows.map(withSchedules) });
});

router.get('/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM medicines WHERE id = ? AND user_id = ?').get(req.params.id, req.patientId);
  if (!row) return res.status(404).json({ error: 'Medicine not found' });
  res.json({ medicine: withSchedules(row) });
});

router.post('/', requireEdit, (req, res) => {
  const error = validateBody(req.body);
  if (error) return res.status(400).json({ error });

  const {
    name, dosage = null, form = null, instructions = null,
    startDate, endDate = null, stockCount = null, refillThreshold = 5, schedules,
  } = req.body;

  const tz = db.prepare('SELECT timezone FROM users WHERE id = ?').get(req.patientId).timezone;

  const create = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO medicines (user_id, name, dosage, form, instructions, start_date, end_date, stock_count, refill_threshold)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      req.patientId, name.trim(), dosage, form, instructions,
      startDate || nowInTz(tz).date, endDate, stockCount, refillThreshold,
    );
    const medId = info.lastInsertRowid;
    const insertSchedule = db.prepare(
      'INSERT INTO schedules (medicine_id, time_of_day, days_mask, quantity) VALUES (?, ?, ?, ?)',
    );
    for (const s of schedules) insertSchedule.run(medId, s.time, s.daysMask ?? 127, s.quantity ?? 1);
    return medId;
  });

  const id = create();
  res.status(201).json({ medicine: withSchedules(db.prepare('SELECT * FROM medicines WHERE id = ?').get(id)) });
});

router.put('/:id', requireEdit, (req, res) => {
  const existing = db.prepare('SELECT * FROM medicines WHERE id = ? AND user_id = ?').get(req.params.id, req.patientId);
  if (!existing) return res.status(404).json({ error: 'Medicine not found' });

  const error = validateBody({ ...req.body, startDate: req.body.startDate ?? existing.start_date });
  if (error) return res.status(400).json({ error });

  const {
    name, dosage = null, form = null, instructions = null,
    startDate, endDate = null, stockCount = null, refillThreshold = 5, schedules, active = true,
  } = req.body;

  const update = db.transaction(() => {
    db.prepare(`
      UPDATE medicines SET name=?, dosage=?, form=?, instructions=?, start_date=?, end_date=?,
        stock_count=?, refill_threshold=?, active=? WHERE id=?
    `).run(
      name.trim(), dosage, form, instructions, startDate ?? existing.start_date,
      endDate, stockCount, refillThreshold, active ? 1 : 0, existing.id,
    );

    // Reconcile rather than delete-and-recreate: schedule ids are referenced by
    // dose_logs, and wiping them would cascade away the patient's history.
    const current = db.prepare('SELECT id, time_of_day FROM schedules WHERE medicine_id = ?').all(existing.id);
    const byTime = new Map(current.map((s) => [s.time_of_day, s]));
    const keep = new Set();

    const insert = db.prepare('INSERT INTO schedules (medicine_id, time_of_day, days_mask, quantity) VALUES (?,?,?,?)');
    const patch = db.prepare('UPDATE schedules SET days_mask = ?, quantity = ? WHERE id = ?');

    for (const s of schedules) {
      const match = byTime.get(s.time);
      if (match) {
        patch.run(s.daysMask ?? 127, s.quantity ?? 1, match.id);
        keep.add(match.id);
      } else {
        keep.add(insert.run(existing.id, s.time, s.daysMask ?? 127, s.quantity ?? 1).lastInsertRowid);
      }
    }
    for (const s of current) if (!keep.has(s.id)) db.prepare('DELETE FROM schedules WHERE id = ?').run(s.id);
  });

  update();
  res.json({ medicine: withSchedules(db.prepare('SELECT * FROM medicines WHERE id = ?').get(existing.id)) });
});

/** Soft delete by default so history stays intact; ?hard=true really removes it. */
router.delete('/:id', requireEdit, (req, res) => {
  const existing = db.prepare('SELECT id FROM medicines WHERE id = ? AND user_id = ?').get(req.params.id, req.patientId);
  if (!existing) return res.status(404).json({ error: 'Medicine not found' });

  if (req.query.hard === 'true') {
    db.prepare('DELETE FROM medicines WHERE id = ?').run(existing.id);
    return res.json({ deleted: true, hard: true });
  }
  db.prepare('UPDATE medicines SET active = 0 WHERE id = ?').run(existing.id);
  res.json({ deleted: true, hard: false });
});

/** Top up the pill count after a refill. */
router.post('/:id/refill', requireEdit, (req, res) => {
  const { amount } = req.body ?? {};
  if (!(amount > 0)) return res.status(400).json({ error: 'Refill amount must be greater than zero' });

  const existing = db.prepare('SELECT * FROM medicines WHERE id = ? AND user_id = ?').get(req.params.id, req.patientId);
  if (!existing) return res.status(404).json({ error: 'Medicine not found' });

  db.prepare('UPDATE medicines SET stock_count = COALESCE(stock_count, 0) + ? WHERE id = ?').run(amount, existing.id);
  // Let the refill reminder fire again next time stock runs low.
  db.prepare(`DELETE FROM reminder_sends WHERE kind = 'refill' AND schedule_id IN
              (SELECT id FROM schedules WHERE medicine_id = ?)`).run(existing.id);

  res.json({ medicine: withSchedules(db.prepare('SELECT * FROM medicines WHERE id = ?').get(existing.id)) });
});

export default router;
