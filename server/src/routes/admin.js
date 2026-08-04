import { Router } from 'express';
import { requireAuth, requireAdmin, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { nowInTz } from '../lib/time.js';
import { dosesForDate } from '../lib/doses.js';

const router = Router();
router.use(requireAuth, requireAdmin);

/** Everyone on the system, with a headline count per role. */
router.get('/users', wrap(async (req, res) => {
  const users = await store.listUsers();
  const byRole = users.reduce((acc, u) => ({ ...acc, [u.role]: (acc[u.role] ?? 0) + 1 }), {});
  res.json({
    users,
    stats: {
      total: users.length,
      active: users.filter((u) => !u.disabled).length,
      byRole,
    },
  });
}));

/** Change someone's role. */
router.patch('/users/:id/role', wrap(async (req, res) => {
  const { role } = req.body ?? {};
  if (!store.ROLES.includes(role)) {
    return res.status(400).json({ error: `Role must be one of: ${store.ROLES.join(', ')}` });
  }

  const target = await store.getUser(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });

  // Never let the last administrator demote themselves out of the system.
  if (target.role === 'admin' && role !== 'admin') {
    const admins = (await store.listUsers()).filter((u) => u.role === 'admin' && !u.disabled);
    if (admins.length <= 1) {
      return res.status(400).json({ error: 'This is the only administrator — promote someone else first.' });
    }
  }

  res.json({ user: await store.setRole(req.params.id, role) });
}));

/** Deactivate or restore an account. */
router.patch('/users/:id/status', wrap(async (req, res) => {
  const { disabled } = req.body ?? {};
  if (typeof disabled !== 'boolean') return res.status(400).json({ error: 'disabled must be true or false' });

  const target = await store.getUser(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === req.user.id) {
    return res.status(400).json({ error: 'You cannot deactivate your own account' });
  }
  if (target.role === 'admin' && disabled) {
    const admins = (await store.listUsers()).filter((u) => u.role === 'admin' && !u.disabled);
    if (admins.length <= 1) {
      return res.status(400).json({ error: 'This is the only administrator — promote someone else first.' });
    }
  }

  res.json({ user: await store.setDisabled(req.params.id, disabled) });
}));

/** Today's adherence across everyone taking medicines — the operational overview. */
router.get('/overview', wrap(async (req, res) => {
  // Anyone with medicines, whatever their role — see listUsersForReminders.
  const patients = await store.listUsersForReminders();

  const rows = await Promise.all(patients.slice(0, 100).map(async (p) => {
    const today = nowInTz(p.timezone).date;
    const doses = await dosesForDate(p.id, today, p.timezone);
    const settled = doses.filter((d) => ['taken', 'skipped', 'missed'].includes(d.status)).length;
    const taken = doses.filter((d) => d.status === 'taken').length;
    return {
      id: p.id,
      name: p.name,
      email: p.email,
      disabled: p.disabled,
      total: doses.length,
      taken,
      missed: doses.filter((d) => d.status === 'missed').length,
      pending: doses.filter((d) => d.status === 'pending').length,
      rate: settled ? Math.round((taken / settled) * 100) : null,
    };
  }));

  // Worst adherence first — that is who needs attention.
  rows.sort((a, b) => (a.rate ?? 101) - (b.rate ?? 101));

  res.json({
    patients: rows,
    totals: {
      patients: rows.length,
      dosesToday: rows.reduce((n, r) => n + r.total, 0),
      missedToday: rows.reduce((n, r) => n + r.missed, 0),
    },
  });
}));

export default router;
