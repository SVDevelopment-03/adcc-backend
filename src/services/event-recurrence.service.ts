import mongoose from 'mongoose';
import Event from '@/models/event.model';
import { slugify, generateUniqueSlug } from '@/utils/slug';
import { WITH_TRASHED } from '@/utils/soft-delete';
import { notifyEventPublished } from '@/services/event-notification.service';
import { notifyCommunityEventCreated } from '@/services/community-notification.service';

/**
 * Weekly auto-repeat (e.g. "She Rides" every Thursday).
 *
 * An event with `repeatWeekly: true` is the latest occurrence of a weekly chain.
 * Once its ride has ended (eventDate + endTime, UAE time), a copy is created
 * 7 days later with the same setup and no participants, and the flag moves to
 * the copy. Turning the flag off on the latest occurrence stops the chain.
 */

const SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Event times are entered in UAE time (UTC+4, no DST). */
const UAE_OFFSET_MS = 4 * 60 * 60 * 1000;
const STARTED_FLAG = Symbol.for('adcc.eventRecurrenceSchedulerStarted');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Same fields the dashboard's Duplicate leaves out: they belong to one run, not the setup. */
const NOT_COPIED = [
  '_id', 'id', '__v', 'slug', 'createdAt', 'updatedAt', 'currentParticipants', 'galleryImages',
  'publishedNotificationSentAt', 'resultsNotificationSentAt', 'cancelledNotificationSentAt',
  'reminder24hSentAt', 'reminder1hSentAt', 'communityNotificationSentAt', 'deletedAt', 'deletedBy',
];

/** When the occurrence's ride is over: its date + end time (UAE), or the end of that day. */
export function getRideEnd(eventDate: Date, endTime?: string | null): Date {
  const day = Date.UTC(eventDate.getUTCFullYear(), eventDate.getUTCMonth(), eventDate.getUTCDate());
  const m = /^(\d{1,2}):(\d{2})/.exec(endTime || '');
  if (!m) return new Date(day + DAY_MS - UAE_OFFSET_MS);
  return new Date(day + (Number(m[1]) * 60 + Number(m[2])) * 60 * 1000 - UAE_OFFSET_MS);
}

/** The first weekly date after `from` that is today or later (skips weeks missed while the server was down). */
export function getNextOccurrenceDate(from: Date, now: Date): Date {
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  let next = from.getTime() + 7 * DAY_MS;
  while (next < todayUtc) next += 7 * DAY_MS;
  return new Date(next);
}

/**
 * "she-rides-17": title + day of month, as the club already names these.
 * If that's taken (a day number repeats every month), "she-rides-mar-19".
 */
export async function buildOccurrenceSlug(title: string, date: Date): Promise<string> {
  const base = slugify(title) || 'event';
  const day = date.getUTCDate();
  const simple = `${base}-${day}`;
  // Trashed events keep their slug (unique in the collection), so count them too
  if (!(await Event.exists({ slug: simple, ...WITH_TRASHED } as Record<string, unknown>))) return simple;
  return generateUniqueSlug(Event, `${base}-${MONTHS[date.getUTCMonth()]}-${day}`);
}

const shiftIsoDate = (isoDate: string, days: number): string => {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? isoDate : new Date(d.getTime() + days * DAY_MS).toISOString().slice(0, 10);
};

/** Create next week's copy of one due occurrence. Returns the new event, or null if another run got there first. */
async function rollForward(sourceId: mongoose.Types.ObjectId, now: Date) {
  // Claim: only one run can move the flag off the source, so a copy is never made twice.
  const source = await Event.findOneAndUpdate(
    { _id: sourceId, repeatWeekly: true },
    { $set: { repeatWeekly: false } },
    { returnDocument: 'before' }
  ).lean();
  if (!source) return null;

  try {
    const nextDate = getNextOccurrenceDate(new Date(source.eventDate), now);
    const dayOffset = Math.round((nextDate.getTime() - new Date(source.eventDate).getTime()) / DAY_MS);

    const copy: Record<string, any> = { ...source };
    for (const field of NOT_COPIED) delete copy[field];
    Object.assign(copy, {
      eventDate: nextDate,
      slug: await buildOccurrenceSlug(source.title, nextDate),
      // A one-off cancellation or a finished ride doesn't carry over; a draft stays a draft
      status: source.status === 'Draft' ? 'Draft' : 'Open',
      currentParticipants: 0,
      repeatWeekly: true,
      raceTracks: Array.isArray(source.raceTracks)
        ? source.raceTracks.map(({ _id, ...track }: any) => ({ ...track, date: shiftIsoDate(track.date, dayOffset) }))
        : source.raceTracks,
    });

    const created = await Event.create(copy);
    console.log(`[event-recurrence] ${source.slug} -> ${created.slug} (${nextDate.toISOString().slice(0, 10)})`);

    // Announce it exactly as if an admin had created it in the dashboard
    if (created.status === 'Open') {
      void notifyEventPublished(String(created._id));
      if (created.communityId) {
        void notifyCommunityEventCreated({
          communityId: String(created.communityId),
          eventId: String(created._id),
          eventTitle: created.title,
          url: `/events/${created._id}`,
        });
      }
    }
    return created;
  } catch (error) {
    // Put the flag back so the next sweep retries
    await Event.updateOne({ _id: sourceId }, { $set: { repeatWeekly: true } });
    throw error;
  }
}

export async function sweepWeeklyRepeats(now = new Date()): Promise<number> {
  // Trashed events are excluded by the soft-delete plugin, so trashing the latest one stops its chain.
  const candidates = await Event.find({ repeatWeekly: true, eventDate: { $lte: now } })
    .select('_id eventDate endTime')
    .lean();

  let created = 0;
  for (const event of candidates) {
    if (getRideEnd(new Date(event.eventDate), event.endTime) > now) continue;
    try {
      if (await rollForward(event._id as mongoose.Types.ObjectId, now)) created += 1;
    } catch (error) {
      console.error('[event-recurrence] failed for', String(event._id), error);
    }
  }
  return created;
}

export function startEventRecurrenceScheduler(): void {
  if ((globalThis as any)[STARTED_FLAG]) return;
  (globalThis as any)[STARTED_FLAG] = true;

  const runSweep = async () => {
    try {
      await sweepWeeklyRepeats();
    } catch (error) {
      console.error('[event-recurrence] sweep failed', error);
    }
  };

  void runSweep();
  setInterval(runSweep, SWEEP_INTERVAL_MS);
}
