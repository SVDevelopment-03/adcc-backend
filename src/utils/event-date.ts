import dayjs from 'dayjs';

/**
 * True when the event's calendar day (server local timezone) is strictly before today.
 */
export function isEventCalendarDateInPast(eventDate: Date | string): boolean {
  const d = dayjs(eventDate).startOf('day');
  const today = dayjs().startOf('day');
  return d.isBefore(today);
}

const ABU_DHABI_OFFSET_MS = 4 * 60 * 60 * 1000; // UTC+4, no DST
const HOUR_MS = 60 * 60 * 1000;

/**
 * The real moment an event/ride starts: its calendar day + "HH:mm" start time,
 * both meaning UAE time. Independent of the server's timezone (the AWS server
 * runs on UTC), so reminders go out at the right time wherever this runs.
 * Without a usable time, returns midnight (UAE) at the start of that day.
 */
export function getUaeStartDate(date?: Date | string | null, time?: string | null): Date | null {
  if (!date) return null;
  const stored = new Date(date).getTime();
  if (Number.isNaN(stored)) return null;

  // Dates are stored as midnight UTC of the calendar day; shifting to UAE time
  // first also copes with one saved as midnight UAE (20:00 UTC the day before).
  const uaeDay = new Date(stored + ABU_DHABI_OFFSET_MS);
  const dayStartUtc = Date.UTC(uaeDay.getUTCFullYear(), uaeDay.getUTCMonth(), uaeDay.getUTCDate());

  const match = /^(\d{1,2}):(\d{2})/.exec(time || '');
  const minutes = match ? Number(match[1]) * 60 + Number(match[2]) : 0;
  return new Date(dayStartUtc + minutes * 60 * 1000 - ABU_DHABI_OFFSET_MS);
}

/** e.g. "12/10/2026, 6:00:00 AM", always in UAE time. */
export function formatUaeDateTime(date: Date): string {
  return date.toLocaleString('en-US', { timeZone: 'Asia/Dubai' });
}

/**
 * Event dates are calendar days, but they are stored as midnight UTC. Clients that
 * format them in a timezone behind UTC (e.g. respond.io's crawler, visitors from the
 * Americas) see the previous day. Anchoring the date at 10:00 UTC of its Abu Dhabi
 * calendar day keeps it on the same day for every timezone from UTC-10 (Hawaii) to UTC+13 (NZ summer).
 */
export function toDisplayEventDate(eventDate: Date | string): Date | string {
  const time = new Date(eventDate).getTime();
  if (Number.isNaN(time)) return eventDate;
  const abuDhabiDay = new Date(time + ABU_DHABI_OFFSET_MS);
  return new Date(
    Date.UTC(abuDhabiDay.getUTCFullYear(), abuDhabiDay.getUTCMonth(), abuDhabiDay.getUTCDate()) + 10 * HOUR_MS
  );
}

/**
 * Past events must not appear as Open/Full for registration; treat as Closed in API responses.
 */
/**
 * The i18n key explaining why an event takes no registrations, or null when its
 * status allows them (Open, or Full which callers report separately).
 */
export function getRegistrationClosedKey(
  eventDate: Date | string | null | undefined,
  status: string | null | undefined,
  registrationClosed?: boolean | null,
): string | null {
  if (status === 'Cancelled') return 'event.join_cancelled';
  if (status === 'Postponed') return 'event.join_postponed';
  if (status === 'Completed' || (eventDate && isEventCalendarDateInPast(eventDate))) return 'event.join_completed';
  // Admin closed registration only: the event itself stays Open
  if (registrationClosed) return 'event.join_closed';
  if (status === 'Open' || status === 'Full') return null;
  return 'event.join_closed';
}

export function getEffectiveEventStatus(
  eventDate: Date | string | undefined,
  status: string | undefined
): string | undefined {
  if (!status) return status;
  if (
    eventDate &&
    isEventCalendarDateInPast(new Date(eventDate)) &&
    (status === 'Open' || status === 'Full')
  ) {
    return 'Closed';
  }
  return status;
}
