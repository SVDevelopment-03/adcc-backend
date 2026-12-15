import Event from '@/models/event.model';
import EventResult from '@/models/eventResult.model';
import User from '@/models/user.model';
import AppConfig from '@/models/app-config.model';
import notificationService from '@/services/notification.service';
import { getUaeStartDate } from '@/utils/event-date';
import { LocalizedText, arOr, formatUaeDateTimeIn } from '@/services/notification-language.service';
import {
  sendEventCancelledByClubEmails,
  sendEventPostponedEmails,
  sendEventRescheduledEmails,
  sendEventReminderEmails,
  sendEventResultsEmails,
} from '@/services/participation-email.service';

const REMINDER_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const REMINDER_WINDOW_MS = 5 * 60 * 1000;

const STARTED_FLAG = Symbol.for('adcc.eventNotificationSchedulerStarted');

/** Event date + start time are UAE time; see getUaeStartDate. */
const getEventStartDate = (eventDate?: Date | string, eventTime?: string): Date | null =>
  getUaeStartDate(eventDate, eventTime);

function formatEventTime(eventDate?: Date | string, eventTime?: string, lang: 'en' | 'ar' = 'en'): string {
  const start = getEventStartDate(eventDate, eventTime);
  if (!start) return '';
  return formatUaeDateTimeIn(start, lang);
}

/** The event's title in English and (when set) Arabic. */
const eventTitles = (event: any) => ({ en: String(event.title ?? ''), ar: arOr(event.titleAr, event.title) });

/** "You're registered" text in both languages. */
function registeredText(event: any): LocalizedText {
  const t = eventTitles(event);
  const whenEn = formatEventTime(event.eventDate, event.eventTime, 'en');
  const whenAr = formatEventTime(event.eventDate, event.eventTime, 'ar');
  return {
    en: whenEn ? `✅ You're registered for ${t.en} on ${whenEn}. See you there!` : `✅ You're registered for ${t.en}. See you there!`,
    ar: whenAr ? `✅ تم تسجيلك في ${t.ar} بتاريخ ${whenAr}. نراك هناك!` : `✅ تم تسجيلك في ${t.ar}. نراك هناك!`,
  };
}

const REGISTRATION_CONFIRMED: LocalizedText = { en: 'Registration confirmed', ar: 'تم تأكيد التسجيل' };

async function getAllUserIds(): Promise<string[]> {
  const users = await User.find({}).select('_id').lean();
  return users.map((user: any) => String(user._id));
}

async function getParticipantIds(eventId: string, statuses: Array<'joined' | 'checked_in' | 'no_show' | 'completed'> = ['joined', 'checked_in', 'no_show', 'completed']): Promise<string[]> {
  const rows = await EventResult.find({ eventId, status: { $in: statuses } }).select('userId').lean();
  return Array.from(new Set(rows.map((row: any) => String(row.userId))));
}

async function sendToUsers(userIds: string[], title: LocalizedText, body: LocalizedText, url?: string) {
  if (userIds.length === 0) return false;
  try {
    await notificationService.sendNotificationToUsers(userIds, { title, body }, { url });
    return true;
  } catch (error) {
    console.error('[event-notification] sendToUsers failed', error);
    return false;
  }
}

export async function notifyEventPublished(eventId: string): Promise<boolean> {
  const event = await Event.findById(eventId).select('title titleAr eventDate eventTime publishedNotificationSentAt status').lean();
  if (!event) return false;
  if ((event as any).publishedNotificationSentAt) return false;

  const t = eventTitles(event);
  const title = { en: 'New event published', ar: 'فعالية جديدة' };
  const body = {
    en: `🚴 New event: ${t.en} is now open. Tap to register before spots fill up!`,
    ar: `🚴 فعالية جديدة: ${t.ar} متاحة الآن. اضغط للتسجيل قبل اكتمال الأماكن!`,
  };
  const sent = await sendToUsers(await getAllUserIds(), title, body, `/events/${eventId}`);
  if (sent) {
    await Event.updateOne({ _id: eventId }, { $set: { publishedNotificationSentAt: new Date() } });
  }
  return sent;
}

export async function notifyEventRegistrationConfirmed(params: { eventId: string; userId: string }): Promise<boolean> {
  const event = await Event.findById(params.eventId).select('title titleAr eventDate eventTime').lean();
  if (!event) return false;

  return sendToUsers([params.userId], REGISTRATION_CONFIRMED, registeredText(event), `/events/${params.eventId}`);
}

export async function notifyEventResultsPublished(eventId: string): Promise<boolean> {
  const event = await Event.findById(eventId).select('title titleAr resultsNotificationSentAt').lean();
  if (!event) return false;
  if ((event as any).resultsNotificationSentAt) return false;

  const participantIds = await getParticipantIds(eventId);
  const t = eventTitles(event);
  const title = { en: 'Results published', ar: 'تم نشر النتائج' };
  const body = {
    en: `🏆 Results are in! Check your ranking and time for ${t.en}.`,
    ar: `🏆 النتائج متاحة! اطّلع على ترتيبك ووقتك في ${t.ar}.`,
  };
  const sent = await sendToUsers(participantIds, title, body, `/events/${eventId}/results`);
  if (sent) {
    await Event.updateOne({ _id: eventId }, { $set: { resultsNotificationSentAt: new Date() } });
    void sendEventResultsEmails(eventId);
  }
  return sent;
}

export async function notifyEventCancelled(eventId: string): Promise<boolean> {
  const event = await Event.findById(eventId).select('title titleAr cancelledNotificationSentAt').lean();
  if (!event) return false;
  if ((event as any).cancelledNotificationSentAt) return false;

  const participantIds = await getParticipantIds(eventId, ['joined', 'checked_in']);
  const t = eventTitles(event);
  const title = { en: 'Event cancelled', ar: 'تم إلغاء الفعالية' };
  const body = {
    en: `❌ ${t.en} has been cancelled. We apologise for the inconvenience.`,
    ar: `❌ تم إلغاء ${t.ar}. نعتذر عن الإزعاج.`,
  };
  const sent = await sendToUsers(participantIds, title, body, `/events/${eventId}`);
  if (sent) {
    await Event.updateOne({ _id: eventId }, { $set: { cancelledNotificationSentAt: new Date() } });
    void sendEventCancelledByClubEmails(eventId);
  }
  return sent;
}

export async function notifyEventPostponed(eventId: string): Promise<boolean> {
  const event = await Event.findById(eventId).select('title titleAr postponedNotificationSentAt').lean();
  if (!event) return false;
  if ((event as any).postponedNotificationSentAt) return false;

  const participantIds = await getParticipantIds(eventId, ['joined', 'checked_in']);
  const t = eventTitles(event);
  const title = { en: 'Event postponed', ar: 'تم تأجيل الفعالية' };
  const body = {
    en: `⏸️ ${t.en} has been postponed. Your registration is kept; we'll share the new date soon.`,
    ar: `⏸️ تم تأجيل ${t.ar}. تسجيلك محفوظ، وسنعلن عن الموعد الجديد قريباً.`,
  };
  const sent = await sendToUsers(participantIds, title, body, `/events/${eventId}`);
  if (sent) {
    await Event.updateOne({ _id: eventId }, { $set: { postponedNotificationSentAt: new Date() } });
    void sendEventPostponedEmails(eventId);
  }
  return sent;
}

/**
 * A postponed event got a new date: tell its riders. Clearing the postponed flag
 * claims the send (so two quick saves can't notify twice) and lets a later
 * postponement notify again.
 */
export async function notifyEventRescheduled(eventId: string): Promise<boolean> {
  const event = await Event.findOneAndUpdate(
    { _id: eventId, postponedNotificationSentAt: { $ne: null } },
    { $set: { postponedNotificationSentAt: null } },
    { new: true }
  )
    .select('title titleAr eventDate eventTime')
    .lean();
  if (!event) return false;

  const participantIds = await getParticipantIds(eventId, ['joined', 'checked_in']);
  const t = eventTitles(event);
  const whenEn = formatEventTime(event.eventDate, event.eventTime, 'en');
  const whenAr = formatEventTime(event.eventDate, event.eventTime, 'ar');
  const title = { en: 'New date confirmed', ar: 'تم تأكيد الموعد الجديد' };
  const body = {
    en: whenEn
      ? `📅 ${t.en} is now on ${whenEn}. Your registration is kept. See you there!`
      : `📅 ${t.en} has a new date. Your registration is kept. See you there!`,
    ar: whenAr
      ? `📅 أصبح موعد ${t.ar} في ${whenAr}. تسجيلك محفوظ. نراك هناك!`
      : `📅 تم تحديد موعد جديد لـ ${t.ar}. تسجيلك محفوظ. نراك هناك!`,
  };
  const sent = await sendToUsers(participantIds, title, body, `/events/${eventId}`);
  if (sent) {
    void sendEventRescheduledEmails(eventId);
  }
  return sent;
}

export async function notifyEventJoined(userId: string, eventId: string): Promise<boolean> {
  const event = await Event.findById(eventId).select('title titleAr eventDate eventTime').lean();
  if (!event) return false;

  return sendToUsers([userId], REGISTRATION_CONFIRMED, registeredText(event), `/events/${eventId}`);
}

export async function sweepEventReminders(): Promise<void> {
  const config = await AppConfig.findOne({ key: 'default' }).select('config.notifications.eventReminders').lean();
  const remindersEnabled = (config as any)?.config?.notifications?.eventReminders ?? true;
  if (!remindersEnabled) return;

  const now = new Date();
  const minDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const maxDate = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);

  const events = await Event.find({
    status: { $in: ['Open', 'Full', 'Closed'] },
    eventDate: { $gte: minDate, $lte: maxDate },
  })
    .select('title titleAr eventDate eventTime reminder24hSentAt reminder1hSentAt status')
    .lean();

  for (const event of events as any[]) {
    const start = getEventStartDate(event.eventDate, event.eventTime);
    if (!start) continue;

    const diffMs = start.getTime() - now.getTime();
    if (diffMs <= 0) continue;

    const within24h = diffMs <= 24 * 60 * 60 * 1000 && diffMs > 24 * 60 * 60 * 1000 - REMINDER_WINDOW_MS;
    const within1h = diffMs <= 60 * 60 * 1000 && diffMs > 60 * 60 * 1000 - REMINDER_WINDOW_MS;

    if (within24h && !(event as any).reminder24hSentAt) {
      const participantIds = await getParticipantIds(String(event._id));
      const t = eventTitles(event);
      const reminderTime = event.eventTime ? `tomorrow at ${event.eventTime}` : 'tomorrow';
      const reminderTimeAr = event.eventTime ? `غداً الساعة ${event.eventTime}` : 'غداً';
      const sent = await sendToUsers(
        participantIds,
        { en: 'Event reminder — 24 hours', ar: 'تذكير بالفعالية — بعد 24 ساعة' },
        {
          en: `⏰ Reminder: ${t.en} is ${reminderTime}. Don't forget your gear!`,
          ar: `⏰ تذكير: ${t.ar} ${reminderTimeAr}. لا تنسَ معداتك!`,
        },
        `/events/${event._id}`
      );
      if (sent) {
        await Event.updateOne({ _id: event._id }, { $set: { reminder24hSentAt: new Date() } });
        void sendEventReminderEmails(String(event._id), '24h');
      }
    }

    if (within1h && !(event as any).reminder1hSentAt) {
      const participantIds = await getParticipantIds(String(event._id));
      const sent = await sendToUsers(
        participantIds,
        { en: 'Event reminder — 1 hour', ar: 'تذكير بالفعالية — بعد ساعة' },
        {
          en: `⏰ Your event starts in 1 hour. Head to the check-in point now!`,
          ar: `⏰ تبدأ فعاليتك بعد ساعة. توجّه إلى نقطة تسجيل الحضور الآن!`,
        },
        `/events/${event._id}`
      );
      if (sent) {
        await Event.updateOne({ _id: event._id }, { $set: { reminder1hSentAt: new Date() } });
        void sendEventReminderEmails(String(event._id), '1h');
      }
    }
  }
}

export function startEventNotificationScheduler(): void {
  if ((globalThis as any)[STARTED_FLAG]) return;
  (globalThis as any)[STARTED_FLAG] = true;

  const runSweep = async () => {
    try {
      await sweepEventReminders();
    } catch (error) {
      console.error('[event-notification] reminder sweep failed', error);
    }
  };

  void runSweep();
  setInterval(runSweep, REMINDER_SWEEP_INTERVAL_MS);
}
