/*
 * In-memory cache of who needs reminding and when.
 *
 * WHY THIS EXISTS
 *   The reminder tick runs every minute — 1,440 times a day. Reading every
 *   user and every medicine on each run costs roughly 10,000 Firestore reads
 *   per day for three users, and scales linearly: about fifteen users exhausts
 *   the free tier's 50,000 daily reads, after which the app simply stops
 *   working until midnight Pacific.
 *
 *   Almost all of that is wasted. Schedules change a few times a week, not
 *   sixty times an hour, and on the overwhelming majority of minutes nothing
 *   is due at all.
 *
 *   So the schedule list is cached and refreshed on a slow timer, and the
 *   per-minute check runs against memory. Firestore is only touched when a
 *   dose is genuinely due — which is the only moment its answer can matter.
 *
 * CORRECTNESS
 *   A stale cache would mean a missed reminder, so it is invalidated
 *   immediately whenever a medicine or user changes; the timer is a safety
 *   net for writes made by another process, not the primary mechanism.
 */

const REFRESH_MS = Number(process.env.SCHEDULE_CACHE_MS || 15 * 60 * 1000);

let entries = null;      // [{ id, email, timezone, voiceEnabled, medicines }]
let loadedAt = 0;
let inflight = null;     // de-duplicates concurrent rebuilds

/** Called whenever stored schedules change, so the next tick re-reads them. */
export function invalidate() {
  entries = null;
}

export function cacheStatus() {
  return {
    cached: entries !== null,
    users: entries?.length ?? 0,
    ageSeconds: entries ? Math.round((Date.now() - loadedAt) / 1000) : null,
    refreshSeconds: Math.round(REFRESH_MS / 1000),
  };
}

/**
 * Everyone with at least one active medicine, plus their schedules.
 *
 * @param {object} store the data layer, injected to avoid a circular import
 */
export async function getSchedules(store) {
  if (entries && Date.now() - loadedAt < REFRESH_MS) return entries;
  if (inflight) return inflight;

  inflight = (async () => {
    const users = await store.listUsersForReminders();

    const loaded = await Promise.all(users.map(async (u) => {
      const [medicines, appointments] = await Promise.all([
        store.listMedicines(u.id),
        store.listAppointments(u.id),
      ]);
      return {
        id: u.id,
        email: u.email,
        name: u.name,
        timezone: u.timezone,
        voiceEnabled: u.voiceEnabled,
        medicines,
        appointments,
      };
    }));

    // Someone with neither medicines nor appointments can never have anything
    // due, so they are dropped rather than re-checked sixty times an hour.
    entries = loaded.filter((u) => u.medicines.length > 0 || u.appointments.length > 0);
    loadedAt = Date.now();
    inflight = null;
    return entries;
  })();

  return inflight;
}
