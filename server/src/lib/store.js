import {
  db, auth, users, userDoc, medicines, doseLogs, contacts, pushSubs,
  careLinks, careInvites, reminderSends, appointments, medicinePhotos, doseLogId, FieldValue,
} from './firestore.js';
import { invalidate as invalidateScheduleCache } from './schedulecache.js';
import { randomBytes } from 'node:crypto';
import { cacheProfile, getCachedProfile, invalidateUser } from './authcache.js';
import { MISSED_ALERT_THRESHOLD } from './notify.js';

/*
 * Every read and write goes through here. Routes never touch Firestore
 * directly, so the shape of a stored document is defined in exactly one place.
 */

export const ROLES = ['patient', 'doctor', 'caregiver', 'admin'];

/* ------------------------------------------------------------------ *
 * Users
 * ------------------------------------------------------------------ */

function toUser(snap) {
  if (!snap.exists) return null;
  const d = snap.data();
  return {
    id: snap.id,
    email: d.email,
    name: d.name,
    role: d.role,
    timezone: d.timezone ?? 'UTC',
    voiceEnabled: d.voiceEnabled !== false,
    disabled: d.disabled === true,
    createdAt: d.createdAt?.toDate?.()?.toISOString() ?? null,
  };
}

/**
 * A profile, served from the short-lived cache when possible.
 *
 * Routes read the profile several times per request — usually just for the
 * timezone — and each read was a Firestore round trip of ~170ms. The cache is
 * dropped on any write that changes it, so a stale value cannot outlive the
 * change that caused it.
 */
export async function getUser(uid) {
  const cached = getCachedProfile(uid);
  if (cached) return cached;

  const user = toUser(await userDoc(uid).get());
  if (user) cacheProfile(uid, user);
  return user;
}

export async function getUserByEmail(email) {
  const snap = await users().where('email', '==', email.trim().toLowerCase()).limit(1).get();
  return snap.empty ? null : toUser(snap.docs[0]);
}

/**
 * Creates the profile for a freshly signed-in Firebase user.
 *
 * The very first account to sign up becomes the admin — otherwise a new
 * deployment has no way to reach the admin screens.
 */
export async function createUser(uid, {
  email, name, role = 'patient', timezone = 'UTC', caregiverEmail = null,
}) {
  const isFirst = (await users().limit(1).get()).empty;
  const resolved = isFirst ? 'admin' : ROLES.includes(role) ? role : 'patient';
  const ownEmail = normaliseEmail(email);

  await userDoc(uid).set({
    email: ownEmail,
    name: name.trim(),
    role: resolved,
    timezone,
    voiceEnabled: true,
    disabled: false,
    createdAt: FieldValue.serverTimestamp(),
  });

  // Mirror the role into a custom claim so it rides along in the ID token.
  await auth.setCustomUserClaims(uid, { role: resolved }).catch(() => {});
  invalidateUser(uid);

  /*
   * The two halves of the caregiver arrangement, whichever order they happen
   * in. A patient names their caregiver here; a caregiver signing up collects
   * whatever was named for them earlier. Neither side has to know which of
   * them arrived first.
   */
  if (caregiverEmail && normaliseEmail(caregiverEmail) !== ownEmail) {
    /*
     * Named at registration, so they can manage as well as watch: add and edit
     * medicines, log doses, book appointments. This is someone the patient
     * chose to look after them, usually a relative managing the medicines of
     * someone who finds the app hard to use — read-only access would let them
     * watch a dose be missed and do nothing about it.
     *
     * Anyone added later through the care screen still defaults to view-only,
     * where the patient ticks a box to grant more.
     */
    await inviteCaregiver(uid, caregiverEmail, {
      relation: 'family', canEdit: true, alertOnMiss: true,
    }).catch(() => {});
  }
  await claimInvites(uid, ownEmail).catch(() => {});

  return getUser(uid);
}

export async function updateUser(uid, patch) {
  const clean = {};
  if (patch.name !== undefined) clean.name = String(patch.name).trim();
  if (patch.timezone !== undefined) clean.timezone = patch.timezone;
  if (patch.voiceEnabled !== undefined) clean.voiceEnabled = Boolean(patch.voiceEnabled);
  if (Object.keys(clean).length) {
    await userDoc(uid).update(clean);
    invalidateUser(uid);
    invalidateScheduleCache();  // timezone shifts every reminder time
  }
  return getUser(uid);
}

export async function setRole(uid, role) {
  if (!ROLES.includes(role)) throw new Error('Unknown role');
  await userDoc(uid).update({ role });
  invalidateUser(uid);
  await auth.setCustomUserClaims(uid, { role }).catch(() => {});
  return getUser(uid);
}

export async function setDisabled(uid, disabled) {
  await userDoc(uid).update({ disabled: Boolean(disabled) });
  invalidateUser(uid);  // a block must take effect on the next request
  // Also lock the Firebase account so existing tokens stop working.
  await auth.updateUser(uid, { disabled: Boolean(disabled) }).catch(() => {});
  invalidateScheduleCache();
  return getUser(uid);
}

export async function listUsers({ limit = 200 } = {}) {
  const snap = await users().orderBy('createdAt', 'desc').limit(limit).get();
  return snap.docs.map(toUser);
}

export async function listPatients() {
  const snap = await users().where('role', '==', 'patient').limit(500).get();
  return snap.docs.map(toUser);
}

/**
 * Everyone who might need a reminder.
 *
 * Deliberately not filtered by role: a doctor, caregiver or admin takes their
 * own medicines too, and role describes what someone may do in the app, not
 * whether they are being treated.
 */
export async function listUsersForReminders() {
  const snap = await users().limit(1000).get();
  return snap.docs.map(toUser).filter((u) => !u.disabled);
}

/* ------------------------------------------------------------------ *
 * Medicines
 * ------------------------------------------------------------------ */

function toMedicine(snap) {
  const d = snap.data();
  return {
    id: snap.id,
    name: d.name,
    dosage: d.dosage ?? null,
    form: d.form ?? null,
    instructions: d.instructions ?? null,
    startDate: d.startDate,
    endDate: d.endDate ?? null,
    active: d.active !== false,
    stockCount: d.stockCount ?? null,
    refillThreshold: d.refillThreshold ?? 5,
    /*
     * How to recognise it. A photograph the patient took is certain; an AI
     * description is a drawing and is labelled as one. Both are here so the
     * screen can prefer the photograph without a second read.
     */
    photoToken: d.photoToken ?? null,
    appearance: d.appearance ?? null,
    // Schedules live on the medicine rather than in a subcollection: they are
    // always read together, and this keeps a day's dose list to one query.
    schedules: (d.schedules ?? []).map((s) => ({
      id: s.id, time: s.time, daysMask: s.daysMask ?? 127, quantity: s.quantity ?? 1,
    })).sort((a, b) => a.time.localeCompare(b.time)),
  };
}

export async function listMedicines(uid, { includeInactive = false } = {}) {
  const snap = await medicines(uid).get();
  return snap.docs
    .map(toMedicine)
    .filter((m) => includeInactive || m.active)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function getMedicine(uid, id) {
  const snap = await medicines(uid).doc(id).get();
  return snap.exists ? toMedicine(snap) : null;
}

/** Schedule ids must survive edits — dose history references them. */
function withScheduleIds(input, existing = []) {
  const byTime = new Map(existing.map((s) => [s.time, s.id]));
  return input.map((s, i) => ({
    id: byTime.get(s.time) ?? `${Date.now().toString(36)}${i}${Math.random().toString(36).slice(2, 6)}`,
    time: s.time,
    daysMask: s.daysMask ?? 127,
    quantity: s.quantity ?? 1,
  }));
}

/*
 * Empty fields are not written.
 *
 * Firestore charges for the field name on every document, so storing
 * `instructions: null` on a medicine nobody wrote instructions for costs the
 * same as storing a real value. Omitting them cuts a typical medicine by
 * roughly 15%. toMedicine() already defaults every optional field on read, so
 * an absent field and a null one are indistinguishable to the rest of the app.
 */
function medicineFields(data, existing = null) {
  const out = {
    name: data.name.trim(),
    startDate: data.startDate ?? existing?.startDate,
    active: data.active !== false,
    refillThreshold: data.refillThreshold ?? 5,
    schedules: withScheduleIds(data.schedules, existing?.schedules ?? []),
  };

  const optional = {
    dosage: data.dosage,
    form: data.form,
    instructions: data.instructions,
    endDate: data.endDate,
    stockCount: data.stockCount,
  };

  for (const [key, value] of Object.entries(optional)) {
    const empty = value === null || value === undefined || value === '';
    if (!empty) out[key] = value;
    // On an update the field may already exist and now be cleared, so it has
    // to be actively removed rather than simply left out of the payload.
    else if (existing) out[key] = FieldValue.delete();
  }

  return out;
}

export async function createMedicine(uid, data) {
  const ref = medicines(uid).doc();
  await ref.set({
    ...medicineFields(data),
    createdAt: FieldValue.serverTimestamp(),
  });
  invalidateScheduleCache();
  return getMedicine(uid, ref.id);
}

export async function updateMedicine(uid, id, data) {
  const existing = await getMedicine(uid, id);
  if (!existing) return null;

  await medicines(uid).doc(id).update(medicineFields(data, existing));
  invalidateScheduleCache();
  return getMedicine(uid, id);
}

/** Soft delete keeps the dose history readable; hard delete really removes it. */
export async function deleteMedicine(uid, id, { hard = false } = {}) {
  if (hard) {
    const logs = await doseLogs(uid).where('medicineId', '==', id).get();
    const batch = db.batch();
    logs.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(medicines(uid).doc(id));
    await batch.commit();
    invalidateScheduleCache();
    return { deleted: true, hard: true };
  }
  await medicines(uid).doc(id).update({ active: false });
  invalidateScheduleCache();
  return { deleted: true, hard: false };
}

export async function addStock(uid, id, amount) {
  await medicines(uid).doc(id).update({ stockCount: FieldValue.increment(amount) });
  invalidateScheduleCache();  // refill clears the low-stock warning
  // Let the refill reminder fire again next time stock runs low.
  const sends = await reminderSends().where('uid', '==', uid).where('medicineId', '==', id)
    .where('kind', '==', 'refill').get();
  await Promise.all(sends.docs.map((d) => d.ref.delete()));
  return getMedicine(uid, id);
}

export async function lowStockMedicines(uid) {
  const all = await listMedicines(uid);
  return all.filter((m) => m.stockCount !== null && m.stockCount <= m.refillThreshold);
}

/* ------------------------------------------------------------------ *
 * Dose logs
 * ------------------------------------------------------------------ */

export async function getDoseLogsForDate(uid, date) {
  const snap = await doseLogs(uid).where('doseDate', '==', date).get();
  const map = new Map();
  snap.docs.forEach((d) => {
    const v = d.data();
    map.set(v.scheduleId, {
      status: v.status,
      actedAt: v.actedAt?.toDate?.()?.toISOString() ?? null,
      note: v.note ?? null,
    });
  });
  return map;
}

export async function getDoseLogsBetween(uid, from, to) {
  const snap = await doseLogs(uid)
    .where('doseDate', '>=', from).where('doseDate', '<=', to).get();
  const byDate = new Map();
  snap.docs.forEach((d) => {
    const v = d.data();
    if (!byDate.has(v.doseDate)) byDate.set(v.doseDate, new Map());
    byDate.get(v.doseDate).set(v.scheduleId, { status: v.status });
  });
  return byDate;
}

/**
 * Records a dose. Stock only moves on a transition into or out of "taken",
 * so tapping the button twice never double-counts.
 */
export async function logDose(uid, { medicineId, scheduleId, date, timeOfDay, status, note = null, quantity = 1 }) {
  const logRef = doseLogs(uid).doc(doseLogId(scheduleId, date));
  const medRef = medicines(uid).doc(medicineId);

  await db.runTransaction(async (tx) => {
    const [logSnap, medSnap] = await Promise.all([tx.get(logRef), tx.get(medRef)]);
    const before = logSnap.exists ? logSnap.data().status : null;

    tx.set(logRef, {
      medicineId, scheduleId, doseDate: date, timeOfDay, status, note,
      actedAt: FieldValue.serverTimestamp(),
    });

    const stock = medSnap.exists ? medSnap.data().stockCount : null;
    if (stock !== null && stock !== undefined) {
      const change = status === 'taken' && before !== 'taken' ? -quantity
        : status !== 'taken' && before === 'taken' ? quantity
        : 0;
      if (change !== 0) {
        tx.update(medRef, { stockCount: Math.max(0, stock + change) });
      }
    }
  });
}

export async function unlogDose(uid, { scheduleId, date }) {
  const logRef = doseLogs(uid).doc(doseLogId(scheduleId, date));
  const snap = await logRef.get();
  if (!snap.exists) return false;

  const { medicineId, status } = snap.data();
  const medRef = medicines(uid).doc(medicineId);

  await db.runTransaction(async (tx) => {
    const medSnap = await tx.get(medRef);
    tx.delete(logRef);
    const stock = medSnap.exists ? medSnap.data().stockCount : null;
    if (status === 'taken' && stock !== null && stock !== undefined) {
      tx.update(medRef, { stockCount: stock + 1 });
    }
  });
  return true;
}

/* ------------------------------------------------------------------ *
 * Care links
 * ------------------------------------------------------------------ */

function toLink(snap) {
  const d = snap.data();
  return {
    id: snap.id,
    patientId: d.patientId,
    caregiverId: d.caregiverId,
    relation: d.relation,
    canEdit: d.canEdit === true,
    alertOnMiss: d.alertOnMiss !== false,
  };
}

export async function getLink(patientId, caregiverId) {
  const snap = await careLinks()
    .where('patientId', '==', patientId).where('caregiverId', '==', caregiverId).limit(1).get();
  return snap.empty ? null : toLink(snap.docs[0]);
}

export async function grantAccess(patientId, caregiver, { relation, canEdit, alertOnMiss }) {
  const existing = await getLink(patientId, caregiver.id);
  const payload = {
    patientId, caregiverId: caregiver.id,
    relation, canEdit: Boolean(canEdit), alertOnMiss: alertOnMiss !== false,
    createdAt: FieldValue.serverTimestamp(),
  };
  if (existing) await careLinks().doc(existing.id).set(payload, { merge: true });
  else await careLinks().add(payload);
}

export async function listCaregiversOf(patientId) {
  const snap = await careLinks().where('patientId', '==', patientId).get();
  const links = snap.docs.map(toLink);
  return Promise.all(links.map(async (l) => ({ ...l, user: await getUser(l.caregiverId) })));
}

export async function listPatientsOf(caregiverId) {
  const snap = await careLinks().where('caregiverId', '==', caregiverId).get();
  const links = snap.docs.map(toLink);
  return Promise.all(links.map(async (l) => ({ ...l, user: await getUser(l.patientId) })));
}

export async function revokeLink(linkId) {
  await careLinks().doc(linkId).delete();
}

export async function getLinkById(linkId) {
  const snap = await careLinks().doc(linkId).get();
  return snap.exists ? toLink(snap) : null;
}

/* ------------------------------------------------------------------ *
 * Caregiver invitations
 *
 * A patient names their caregiver by email when they register, which is
 * usually before that person has an account. There is nothing to link to yet,
 * so the intention is recorded against the email address and redeemed the
 * moment they sign up. Without this the patient would have to remember to come
 * back and grant access later — and the caregiver would be watching nothing in
 * the meantime, with no sign that anything was wrong.
 * ------------------------------------------------------------------ */

function toInvite(snap) {
  const d = snap.data();
  return {
    id: snap.id,
    patientId: d.patientId,
    caregiverEmail: d.caregiverEmail,
    relation: d.relation ?? 'family',
    canEdit: d.canEdit === true,
    alertOnMiss: d.alertOnMiss !== false,
    createdAt: d.createdAt?.toDate?.()?.toISOString() ?? null,
  };
}

const normaliseEmail = (email) => String(email ?? '').trim().toLowerCase();

/**
 * Record that a patient wants this email address to care for them.
 *
 * If the caregiver already has an account the link is made immediately and no
 * invitation is stored — an invitation that could be redeemed now is just a
 * link waiting to be forgotten.
 *
 * Returns { linked: true } or { invited: true }.
 */
export async function inviteCaregiver(patientId, email, { relation = 'family', canEdit = false, alertOnMiss = true } = {}) {
  const caregiverEmail = normaliseEmail(email);

  const existingUser = await getUserByEmail(caregiverEmail);
  if (existingUser) {
    if (existingUser.id === patientId) throw new Error('That is your own account');
    await grantAccess(patientId, existingUser, { relation, canEdit, alertOnMiss });
    return { linked: true, caregiver: existingUser };
  }

  // One standing invitation per patient/email, so re-inviting updates rather
  // than piling up duplicates that would each grant access on signup.
  const dupes = await careInvites()
    .where('patientId', '==', patientId).where('caregiverEmail', '==', caregiverEmail).get();

  const payload = {
    patientId, caregiverEmail, relation,
    canEdit: Boolean(canEdit), alertOnMiss: alertOnMiss !== false,
    createdAt: FieldValue.serverTimestamp(),
  };
  if (dupes.empty) await careInvites().add(payload);
  else await careInvites().doc(dupes.docs[0].id).set(payload, { merge: true });

  return { invited: true, caregiverEmail };
}

/** Invitations a patient has sent that nobody has taken up yet. */
export async function listInvitesBy(patientId) {
  const snap = await careInvites().where('patientId', '==', patientId).get();
  return snap.docs.map(toInvite);
}

export async function deleteInvite(id) {
  await careInvites().doc(id).delete();
}

export async function getInviteById(id) {
  const snap = await careInvites().doc(id).get();
  return snap.exists ? toInvite(snap) : null;
}

/**
 * Turn every invitation addressed to this person into a real link.
 *
 * Called when an account is created, so a caregiver who registers after being
 * named is watching their patient from their very first screen — which is the
 * whole point: nobody has to be told to go and accept anything.
 *
 * Returns how many patients they picked up.
 */
export async function claimInvites(uid, email) {
  const caregiverEmail = normaliseEmail(email);
  const snap = await careInvites().where('caregiverEmail', '==', caregiverEmail).get();
  if (snap.empty) return 0;

  const invites = snap.docs.map(toInvite);
  const caregiver = { id: uid, email: caregiverEmail };

  let claimed = 0;
  for (const invite of invites) {
    // A patient who deleted their account should not resurrect as a link.
    if (invite.patientId === uid) { await deleteInvite(invite.id); continue; }
    if (!(await getUser(invite.patientId))) { await deleteInvite(invite.id); continue; }

    await grantAccess(invite.patientId, caregiver, {
      relation: invite.relation, canEdit: invite.canEdit, alertOnMiss: invite.alertOnMiss,
    });
    await deleteInvite(invite.id);
    claimed += 1;
  }
  return claimed;
}

/* ------------------------------------------------------------------ *
 * Emergency contacts
 * ------------------------------------------------------------------ */

export async function listContacts(uid) {
  const snap = await contacts(uid).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function addContact(uid, { name, email, notifyAfterMissed }) {
  const ref = await contacts(uid).add({
    name: name.trim(),
    email: String(email).trim().toLowerCase(),
    // Exactly what was chosen. The route has already refused anything below 1.
    notifyAfterMissed: Number(notifyAfterMissed),
  });
  const snap = await ref.get();
  return { id: ref.id, ...snap.data() };
}

export async function deleteContact(uid, id) {
  const ref = contacts(uid).doc(id);
  if (!(await ref.get()).exists) return false;
  await ref.delete();
  return true;
}

/* ------------------------------------------------------------------ *
 * Push subscriptions
 * ------------------------------------------------------------------ */

/** Keyed by endpoint hash so re-subscribing the same device overwrites. */
function subId(endpoint) {
  let h = 0;
  for (let i = 0; i < endpoint.length; i++) h = (Math.imul(31, h) + endpoint.charCodeAt(i)) | 0;
  return `s${(h >>> 0).toString(36)}`;
}

/**
 * Bind a device to this account, and only this account.
 *
 * A browser has exactly one push subscription, but several people may sign in
 * on the same machine — a shared family tablet, or a carer using a patient's
 * laptop. If the endpoint stayed registered to the previous account too, that
 * person's reminders would surface on a device someone else is now using,
 * leaking their medicine names. So claiming a device releases it from whoever
 * held it before.
 *
 * An ownership index keeps that a single lookup rather than a scan of every
 * user, and avoids needing a collection-group index.
 */
export async function saveSubscription(uid, { endpoint, keys }) {
  const id = subId(endpoint);
  const ownerRef = db.collection('pushEndpoints').doc(id);

  const previous = await ownerRef.get();
  const previousUid = previous.exists ? previous.data().uid : null;
  if (previousUid && previousUid !== uid) {
    await pushSubs(previousUid).doc(id).delete().catch(() => {});
  }

  await pushSubs(uid).doc(id).set({
    endpoint, p256dh: keys.p256dh, auth: keys.auth,
    createdAt: FieldValue.serverTimestamp(),
  });
  await ownerRef.set({ uid, endpoint, updatedAt: FieldValue.serverTimestamp() });
}

export async function deleteSubscription(uid, endpoint) {
  const id = subId(endpoint);
  await pushSubs(uid).doc(id).delete().catch(() => {});
  await db.collection('pushEndpoints').doc(id).delete().catch(() => {});
}

export async function listSubscriptions(uid) {
  const snap = await pushSubs(uid).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function deleteSubscriptionById(uid, id) {
  await pushSubs(uid).doc(id).delete().catch(() => {});
}

/* ------------------------------------------------------------------ *
 * Reminder dedupe
 * ------------------------------------------------------------------ */

export async function alreadySent(uid, scheduleId, date, kind) {
  const id = `${uid}_${scheduleId}_${date}_${kind}`;
  return (await reminderSends().doc(id).get()).exists;
}

export async function markSent(uid, scheduleId, date, kind, extra = {}) {
  const id = `${uid}_${scheduleId}_${date}_${kind}`;
  await reminderSends().doc(id).set({
    uid, scheduleId, date, kind, ...extra, sentAt: FieldValue.serverTimestamp(),
  });
}

/**
 * How many escalation alerts have already gone out for this patient today.
 *
 * The alert repeats while it goes unanswered, so something has to stop it
 * eventually. Counted from the same records that prevent duplicates, which
 * means the cap survives a restart — an in-memory tally would reset and start
 * the sequence again.
 */
export async function countAlertsToday(uid, date) {
  const snap = await reminderSends()
    .where('uid', '==', uid)
    .where('date', '==', date)
    .where('scheduleId', '==', 'contact')
    .get();
  return snap.size;
}

/** Housekeeping so the dedupe collection cannot grow without bound. */
export async function pruneReminderSends(beforeDate) {
  const snap = await reminderSends().where('date', '<', beforeDate).limit(400).get();
  if (snap.empty) return 0;
  const batch = db.batch();
  snap.docs.forEach((d) => batch.delete(d.ref));
  await batch.commit();
  return snap.size;
}


/* ------------------------------------------------------------------ *
 * Doctor appointments
 * ------------------------------------------------------------------ */

function toAppointment(snap) {
  const d = snap.data();
  return {
    id: snap.id,
    doctorName: d.doctorName,
    specialty: d.specialty ?? null,
    date: d.date,                       // YYYY-MM-DD, the patient's local day
    time: d.time ?? null,               // HH:MM, optional
    location: d.location ?? null,
    notes: d.notes ?? null,
    remindDaysBefore: d.remindDaysBefore ?? 2,
    status: d.status ?? 'scheduled',    // scheduled | done | cancelled
    // "manual" if the patient entered it; "suggested" if the app proposed it
    // because a medicine is about to run out.
    source: d.source ?? 'manual',
    medicineId: d.medicineId ?? null,
  };
}

export async function listAppointments(uid, { includePast = false, from = null } = {}) {
  const snap = await appointments(uid).get();
  return snap.docs
    .map(toAppointment)
    .filter((a) => includePast || (a.status === 'scheduled' && (!from || a.date >= from)))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? '').localeCompare(b.time ?? ''));
}

export async function getAppointment(uid, id) {
  const snap = await appointments(uid).doc(id).get();
  return snap.exists ? toAppointment(snap) : null;
}

export async function createAppointment(uid, data) {
  const ref = appointments(uid).doc();
  const payload = {
    doctorName: data.doctorName.trim(),
    date: data.date,
    remindDaysBefore: Number(data.remindDaysBefore) >= 0 ? Number(data.remindDaysBefore) : 2,
    status: 'scheduled',
    source: data.source ?? 'manual',
    createdAt: FieldValue.serverTimestamp(),
  };
  // Optional fields are omitted rather than stored as null — see medicineFields.
  for (const key of ['specialty', 'time', 'location', 'notes', 'medicineId']) {
    const value = data[key];
    if (value !== null && value !== undefined && value !== '') payload[key] = value;
  }
  await ref.set(payload);
  invalidateScheduleCache();
  return getAppointment(uid, ref.id);
}

export async function updateAppointment(uid, id, data) {
  const existing = await getAppointment(uid, id);
  if (!existing) return null;

  const payload = {
    doctorName: data.doctorName.trim(),
    date: data.date,
    remindDaysBefore: Number(data.remindDaysBefore) >= 0 ? Number(data.remindDaysBefore) : 2,
    status: data.status ?? existing.status,
  };
  for (const key of ['specialty', 'time', 'location', 'notes']) {
    const value = data[key];
    const empty = value === null || value === undefined || value === '';
    payload[key] = empty ? FieldValue.delete() : value;
  }

  await appointments(uid).doc(id).update(payload);
  invalidateScheduleCache();
  return getAppointment(uid, id);
}

export async function setAppointmentStatus(uid, id, status) {
  await appointments(uid).doc(id).update({ status });
  invalidateScheduleCache();
  return getAppointment(uid, id);
}

export async function deleteAppointment(uid, id) {
  const ref = appointments(uid).doc(id);
  if (!(await ref.get()).exists) return false;
  await ref.delete();
  invalidateScheduleCache();
  return true;
}

/* ------------------------------------------------------------------ *
 * Tablet photographs
 *
 * A person who cannot read the name on a strip can still recognise the strip.
 * The photograph they took themselves is the only image in this app that is
 * certainly of their own medicine, so it takes precedence over anything the
 * AI describes.
 *
 * Stored outside the medicine document because medicines are read on every
 * dashboard load and photographs are looked at far less often than that.
 * ------------------------------------------------------------------ */

/**
 * Save a photo and return the token the app will fetch it by.
 *
 * The token is random rather than the medicine id because a push notification
 * shows this image, and the browser fetches a notification image without any
 * of our headers — there is no opportunity to authenticate. An unguessable URL
 * is what stands in for that, so it must not be derived from anything a person
 * could work out.
 */
export async function saveMedicinePhoto(uid, medicineId, { data, contentType }) {
  const existing = await getMedicine(uid, medicineId);
  if (!existing) return null;

  if (existing.photoToken) {
    await medicinePhotos().doc(existing.photoToken).delete().catch(() => {});
  }

  const token = randomBytes(24).toString('base64url');
  await medicinePhotos().doc(token).set({
    uid, medicineId, contentType, data, createdAt: FieldValue.serverTimestamp(),
  });

  await medicines(uid).doc(medicineId).update({ photoToken: token });
  invalidateScheduleCache();
  return token;
}

/** The bytes behind a token. No uid needed: the token is the capability. */
export async function getPhotoByToken(token) {
  const snap = await medicinePhotos().doc(token).get();
  if (!snap.exists) return null;
  const d = snap.data();
  return { data: d.data, contentType: d.contentType, uid: d.uid, medicineId: d.medicineId };
}

export async function deleteMedicinePhoto(uid, medicineId) {
  const existing = await getMedicine(uid, medicineId);
  if (!existing?.photoToken) return false;

  await medicinePhotos().doc(existing.photoToken).delete().catch(() => {});
  await medicines(uid).doc(medicineId).update({ photoToken: FieldValue.delete() });
  invalidateScheduleCache();
  return true;
}

/** Store what the AI says the tablet looks like, used when there is no photo. */
export async function saveAppearance(uid, medicineId, appearance) {
  await medicines(uid).doc(medicineId).update({
    appearance: appearance ?? FieldValue.delete(),
  });
  invalidateScheduleCache();
  return getMedicine(uid, medicineId);
}
