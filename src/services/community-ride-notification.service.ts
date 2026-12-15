import CommunityRide from '@/models/community-ride.model';
import CommunityRideParticipation from '@/models/community-ride-participation.model';
import User from '@/models/user.model';
import notificationService from '@/services/notification.service';
import { LocalizedText, arOr } from '@/services/notification-language.service';
import { getUaeStartDate } from '@/utils/event-date';

const REMINDER_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const REMINDER_WINDOW_MS = 5 * 60 * 1000;
const STARTED_FLAG = Symbol.for('adcc.communityRideNotificationSchedulerStarted');

/** Ride date + start time are UAE time; see getUaeStartDate. */
const getRideStartDate = (date?: Date | string, time?: string): Date | null => getUaeStartDate(date, time);

async function getAllUserIds(): Promise<string[]> {
  const users = await User.find({}).select('_id').lean();
  return users.map((user: any) => String(user._id));
}

async function getRideParticipantIds(rideId: string): Promise<string[]> {
  const rows = await CommunityRideParticipation.find({ rideId, status: 'joined' }).select('userId').lean();
  return Array.from(new Set(rows.map((row: any) => String(row.userId))));
}

async function sendToUsers(userIds: string[], title: LocalizedText, body: LocalizedText, url?: string) {
  if (userIds.length === 0) return { successCount: 0, failureCount: 0 };
  try {
    const results = await notificationService.sendNotificationToUsers(userIds, { title, body }, { url });
    return results.reduce(
      (totals, entry) => {
        const result = entry.result as { successCount?: number; failureCount?: number } | undefined;
        totals.successCount += result?.successCount ?? 0;
        totals.failureCount += result?.failureCount ?? 0;
        return totals;
      },
      { successCount: 0, failureCount: 0 }
    );
  } catch (error) {
    console.error('[community-ride-notification] sendToUsers failed', error);
    return { successCount: 0, failureCount: 0 };
  }
}

export async function notifyCommunityRidePublished(rideId: string): Promise<boolean> {
  const ride = await CommunityRide.findById(rideId).select('title status publishedNotificationSentAt').lean();
  if (!ride) return false;
  if ((ride as any).publishedNotificationSentAt) return false;
  if ((ride as any).status !== 'active') return false;

  const recipients = await getAllUserIds();
  const result = await sendToUsers(
    recipients,
    { en: 'New ride added near you', ar: 'رحلة جديدة بالقرب منك' },
    {
      en: `A new community ride has been scheduled. Tap to view details and join!`,
      ar: `تمت جدولة رحلة مجتمعية جديدة. اضغط لعرض التفاصيل والانضمام!`,
    },
    `/community-rides/${rideId}`
  );

  if (result.successCount || result.failureCount) {
    await CommunityRide.updateOne({ _id: rideId }, { $set: { publishedNotificationSentAt: new Date() } });
    return true;
  }

  return false;
}

function formatRideWhen(start: Date, lang: 'en' | 'ar' = 'en'): string {
  const locale = lang === 'ar' ? 'ar-AE' : undefined;
  const datePart = start.toLocaleDateString(locale, { month: 'long', day: 'numeric' });
  const timePart = start.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  return lang === 'ar' ? `${datePart} الساعة ${timePart}` : `${datePart} at ${timePart}`;
}

export async function notifyCommunityRideJoined(params: { rideId: string; userId: string }): Promise<boolean> {
  const ride = await CommunityRide.findById(params.rideId).select('title titleAr date time').lean();
  if (!ride) return false;

  const start = getRideStartDate((ride as any).date, (ride as any).time);
  const when = start ? formatRideWhen(start) : '';
  const whenAr = start ? formatRideWhen(start, 'ar') : '';
  const titleAr = arOr((ride as any).titleAr, ride.title);
  const body = {
    en: when
      ? `✅ You're registered for ${ride.title} — ${when}. See you on the road!`
      : `✅ You're registered for ${ride.title}. See you on the road!`,
    ar: whenAr
      ? `✅ تم تسجيلك في ${titleAr} — ${whenAr}. نراك على الطريق!`
      : `✅ تم تسجيلك في ${titleAr}. نراك على الطريق!`,
  };
  const result = await sendToUsers(
    [params.userId],
    { en: 'Ride registration confirmed', ar: 'تم تأكيد التسجيل في الرحلة' },
    body,
    `/community-rides/${params.rideId}`
  );
  return result.successCount > 0 || result.failureCount > 0;
}

export async function sweepCommunityRideReminders(): Promise<void> {
  const now = new Date();
  const minDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const maxDate = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);

  const rides = await CommunityRide.find({
    status: 'active',
    date: { $gte: minDate, $lte: maxDate },
  })
    .select('title date time reminder24hSentAt status')
    .lean();

  for (const ride of rides as any[]) {
    const start = getRideStartDate(ride.date, ride.time);
    if (!start) continue;
    if (ride.reminder24hSentAt) continue;

    const diffMs = start.getTime() - now.getTime();
    if (diffMs <= 0) continue;

    const within24h = diffMs <= 24 * 60 * 60 * 1000 && diffMs > 24 * 60 * 60 * 1000 - REMINDER_WINDOW_MS;
    if (!within24h) continue;

    const participantIds = await getRideParticipantIds(String(ride._id));
    const result = await sendToUsers(
      participantIds,
      { en: 'Ride starts tomorrow', ar: 'الرحلة تبدأ غداً' },
      {
        en: `Your community ride starts tomorrow at ${ride.time}. Check the meeting point in the app!`,
        ar: `تبدأ رحلتك المجتمعية غداً الساعة ${ride.time}. تحقّق من نقطة التجمع في التطبيق!`,
      },
      `/community-rides/${ride._id}`
    );

    if (result.successCount || result.failureCount) {
      await CommunityRide.updateOne({ _id: ride._id }, { $set: { reminder24hSentAt: new Date() } });
    }
  }
}

export function startCommunityRideNotificationScheduler(): void {
  if ((globalThis as any)[STARTED_FLAG]) return;
  (globalThis as any)[STARTED_FLAG] = true;

  const runSweep = async () => {
    try {
      await sweepCommunityRideReminders();
    } catch (error) {
      console.error('[community-ride-notification] reminder sweep failed', error);
    }
  };

  void runSweep();
  setInterval(runSweep, REMINDER_SWEEP_INTERVAL_MS);
}

export default {
  notifyCommunityRidePublished,
  notifyCommunityRideJoined,
  sweepCommunityRideReminders,
  startCommunityRideNotificationScheduler,
};