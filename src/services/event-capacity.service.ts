import mongoose from 'mongoose';
import Event from '@/models/event.model';

/**
 * Registration limits (Max Participants) for events.
 *
 * `currentParticipants` is the counter: a slot is taken with one conditional
 * update, so two people can never both get the last slot. `maxParticipants`
 * of 0 / unset means unlimited.
 *
 * When the last slot is taken an Open event becomes Full; when a slot frees up
 * on an event that was full by count, it goes back to Open. An admin who sets
 * Full by hand while there is still room is not overridden.
 */

type EventId = string | mongoose.Types.ObjectId;

const hasRoom = {
  $or: [
    { maxParticipants: { $exists: false } },
    { maxParticipants: null },
    { maxParticipants: { $lte: 0 } },
    { $expr: { $lt: [{ $ifNull: ['$currentParticipants', 0] }, '$maxParticipants'] } },
  ],
};

const isAtCapacity = {
  maxParticipants: { $gt: 0 },
  $expr: { $gte: [{ $ifNull: ['$currentParticipants', 0] }, '$maxParticipants'] },
};

/** True when the event has a limit and every slot is taken. */
export const isEventFull = (event: { maxParticipants?: number | null; currentParticipants?: number | null }): boolean =>
  !!event.maxParticipants && event.maxParticipants > 0 && (event.currentParticipants ?? 0) >= event.maxParticipants;

/**
 * Take one slot. Returns false (and changes nothing) when the event is full.
 * Marks an Open event Full when this was the last slot.
 */
export async function reserveEventSlot(eventId: EventId): Promise<boolean> {
  const taken = await Event.updateOne({ _id: eventId, ...hasRoom }, { $inc: { currentParticipants: 1 } });
  if (taken.modifiedCount === 0) return false;
  await Event.updateOne({ _id: eventId, status: 'Open', ...isAtCapacity }, { $set: { status: 'Full' } });
  return true;
}

/**
 * Give one slot back (cancellation, removal, or a registration that failed after
 * reserving). Reopens the event if it was Full because it had reached its limit.
 */
export async function releaseEventSlot(eventId: EventId): Promise<void> {
  const before = await Event.findOneAndUpdate(
    { _id: eventId, currentParticipants: { $gt: 0 } },
    { $inc: { currentParticipants: -1 } },
    { returnDocument: 'before', projection: { status: 1, maxParticipants: 1, currentParticipants: 1 } }
  ).lean();
  if (before && before.status === 'Full' && isEventFull(before)) {
    // It was full by count and now has a free slot again
    await Event.updateOne(
      { _id: eventId, status: 'Full', maxParticipants: { $gt: 0 }, $expr: { $lt: ['$currentParticipants', '$maxParticipants'] } },
      { $set: { status: 'Open' } }
    );
  }
}

/**
 * After an admin edit: keep Open/Full in step with a changed limit (e.g. the limit
 * was raised on a Full event, or lowered to at/below the current count). Only
 * called when the admin did not change the status in the same edit.
 */
export async function syncFullStatusWithLimit(eventId: EventId): Promise<void> {
  await Event.updateOne({ _id: eventId, status: 'Open', ...isAtCapacity }, { $set: { status: 'Full' } });
  await Event.updateOne({ _id: eventId, status: 'Full', ...hasRoom }, { $set: { status: 'Open' } });
}
