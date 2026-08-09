import { weekdayOf, addDays } from './time.js';

/*
 * When will this medicine run out?
 *
 * A bare threshold ("warn at 5 left") is a poor signal: five tablets is a
 * fortnight of a weekly dose and barely a day of one taken four times daily.
 * What the patient actually needs to know is how many *days* are left, because
 * that is what determines whether there is still time to see a doctor and get
 * a repeat prescription before the medicine runs out.
 *
 * So consumption is computed from the schedule itself, honouring per-weekday
 * masks and per-dose quantities.
 */

/**
 * Fewest units a person may enter for a medicine.
 *
 * Not zero. Recording a medicine you have none of describes a problem rather
 * than a course of treatment, and anything below this is nearly always a slip
 * or a placeholder. Logged doses still take the tally below it — the floor
 * governs what may be typed, not what the count may fall to.
 */
export const MIN_STOCK = 4;

/** Units this medicine consumes on a given calendar date. */
export function unitsOnDate(medicine, date) {
  if (!medicine.active) return 0;
  if (medicine.startDate > date) return 0;
  if (medicine.endDate && medicine.endDate < date) return 0;

  const weekday = weekdayOf(date);
  return medicine.schedules
    .filter((s) => s.daysMask & (1 << weekday))
    .reduce((sum, s) => sum + (Number(s.quantity) || 1), 0);
}

/** Average units per day across a full week, so weekday-only courses are fair. */
export function unitsPerDay(medicine, fromDate) {
  let total = 0;
  for (let i = 0; i < 7; i++) total += unitsOnDate(medicine, addDays(fromDate, i));
  return total / 7;
}

/**
 * How many days of stock remain, walking the calendar forward day by day.
 *
 * Counted rather than divided: a medicine taken only on Mondays with three
 * tablets left has three weeks of cover, not three days, and an average would
 * hide that. Returns null when stock is not tracked.
 */
export function daysOfStockLeft(medicine, fromDate, maxDays = 120) {
  if (medicine.stockCount === null || medicine.stockCount === undefined) return null;
  if (!medicine.active) return null;

  let remaining = Number(medicine.stockCount);
  if (!(remaining > 0)) return 0;

  for (let day = 0; day < maxDays; day++) {
    const date = addDays(fromDate, day);
    const used = unitsOnDate(medicine, date);
    if (used === 0) continue;
    remaining -= used;
    if (remaining < 0) return day; // ran out partway through this day
  }
  return maxDays; // comfortably stocked; no need for a precise number
}

/** The date the medicine is expected to run out, or null if not tracked. */
export function runOutDate(medicine, fromDate) {
  const days = daysOfStockLeft(medicine, fromDate);
  return days === null ? null : addDays(fromDate, days);
}

/**
 * Medicines that need a doctor before they run out.
 *
 * `leadDays` is how much notice a repeat prescription realistically needs —
 * enough time to get an appointment, not the day the last tablet is swallowed.
 */
export function needingConsultation(medicines, fromDate, leadDays = 7) {
  return medicines
    .map((m) => ({ medicine: m, daysLeft: daysOfStockLeft(m, fromDate) }))
    .filter(({ daysLeft }) => daysLeft !== null && daysLeft <= leadDays)
    .map(({ medicine, daysLeft }) => ({
      medicine,
      daysLeft,
      runsOut: addDays(fromDate, daysLeft),
      perDay: Math.round(unitsPerDay(medicine, fromDate) * 10) / 10,
    }))
    .sort((a, b) => a.daysLeft - b.daysLeft);
}

/** Plain-English cover left, for a notification or a card. */
export function describeCover(daysLeft) {
  if (daysLeft <= 0) return 'has run out';
  if (daysLeft === 1) return 'runs out tomorrow';
  return `runs out in ${daysLeft} days`;
}
