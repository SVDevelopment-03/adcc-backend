import Challenge from '@/models/challenge.model';
import ChallengeJoin from '@/models/challengeJoin.model';
import CommunityMembership from '@/models/communityMembership.model';
import User from '@/models/user.model';
import notificationService from '@/services/notification.service';
import { LocalizedText, arOr } from '@/services/notification-language.service';
import emailService from '@/services/email.service';
import { announcementEmail } from '@/services/emailTemplates';
import { notifyAdminChallengeJoined } from '@/services/admin-notification.service';

const REMINDER_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const STARTED_FLAG = Symbol.for('adcc.challengeNotificationSchedulerStarted');

async function getAllUserIds(): Promise<string[]> {
  const users = await User.find({}).select('_id').lean();
  return users.map((user: any) => String(user._id));
}

async function getCommunityRecipientIds(communityIds: Array<string | any>): Promise<string[]> {
  if (!communityIds.length) return [];

  const memberships = await CommunityMembership.find({
    communityId: { $in: communityIds },
    status: 'active',
  })
    .select('userId')
    .lean();

  return Array.from(new Set(memberships.map((membership: any) => String(membership.userId))));
}

async function getChallengeAudienceIds(challengeId: string): Promise<string[]> {
  const challenge = await Challenge.findById(challengeId).select('communities').lean();
  if (!challenge) return [];

  const communityIds = Array.isArray((challenge as any).communities)
    ? (challenge as any).communities.map((communityId: any) => String(communityId))
    : [];

  if (communityIds.length > 0) {
    const communityRecipients = await getCommunityRecipientIds(communityIds);
    if (communityRecipients.length > 0) return communityRecipients;
  }

  return getAllUserIds();
}

async function getParticipantIds(challengeId: string): Promise<string[]> {
  const rows = await ChallengeJoin.find({ challengeId, status: 'joined' }).select('userId').lean();
  return Array.from(new Set(rows.map((row: any) => String(row.userId))));
}

async function sendToUsers(
  userIds: string[],
  title: LocalizedText,
  body: LocalizedText,
  url?: string
): Promise<{ successCount: number; failureCount: number }> {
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
    console.error('[challenge-notification] sendToUsers failed', error);
    return { successCount: 0, failureCount: 0 };
  }
}

export async function notifyChallengePublished(challengeId: string): Promise<boolean> {
  const challenge = await Challenge.findById(challengeId)
    .select('title titleAr status publishedNotificationSentAt communities rewardBadge')
    .populate('rewardBadge', 'name nameAr')
    .lean();

  if (!challenge) return false;
  if ((challenge as any).publishedNotificationSentAt) return false;
  if (!['Active', 'Upcoming'].includes((challenge as any).status)) return false;

  const badge = typeof (challenge as any).rewardBadge === 'object' ? (challenge as any).rewardBadge : null;
  const badgeName = String(badge?.name || 'badge');
  const badgeNameAr = badge?.name ? arOr(badge.nameAr, badge.name) : 'الشارة';

  const recipientIds = await getChallengeAudienceIds(challengeId);
  const result = await sendToUsers(
    recipientIds,
    { en: 'New challenge available', ar: 'تحدٍّ جديد متاح' },
    {
      en: `New challenge: ${challenge.title}. Join now and earn the ${badgeName}!`,
      ar: `تحدٍّ جديد: ${arOr((challenge as any).titleAr, challenge.title)}. انضم الآن واحصل على ${badgeNameAr}!`,
    },
    `/challenges/${challengeId}`
  );

  if (result.successCount || result.failureCount) {
    await Challenge.updateOne({ _id: challengeId }, { $set: { publishedNotificationSentAt: new Date() } });
    return true;
  }

  return false;
}

export async function notifyChallengeJoined(params: { challengeId: string; userId: string }): Promise<boolean> {
  const challenge = await Challenge.findById(params.challengeId).select('title titleAr startDate endDate').lean();
  if (!challenge) return false;

  const participant = await User.findById(params.userId).select('fullName email').lean();
  const participantName = (participant as any)?.fullName?.trim() || 'Member';

  void notifyAdminChallengeJoined({
    challengeTitle: challenge.title,
    participantName,
    challengeId: params.challengeId,
  });

  // Confirmation email (best-effort)
  const participantEmail = (participant as any)?.email as string | undefined;
  if (participantEmail) {
    const formatDate = (d?: Date) =>
      d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
    const period =
      challenge.startDate && challenge.endDate
        ? `The challenge runs from ${formatDate(challenge.startDate)} to ${formatDate(challenge.endDate)}.`
        : '';
    const siteUrl = (process.env.FRONTEND_BASE_URL || 'https://adcyclingclub.ae').replace(/\/$/, '');
    const mail = announcementEmail({
      title: `You're in: ${challenge.title}`,
      body: [
        `Hi ${participantName},`,
        `Your registration for ${challenge.title} is confirmed. ${period}`.trim(),
        'Open the challenge in the DARRAJA app to follow your progress and see the leaderboard. We will notify you as you reach each milestone.',
      ].join('\n\n'),
      actions: [{ title: 'View challenge', action: `${siteUrl}/challenges/${params.challengeId}` }],
      label: 'Challenge registration',
    });
    emailService
      .sendEmail({ to: [participantEmail], subject: mail.subject, text: mail.text, html: mail.html })
      .catch((err: any) => console.error('[challenge] join confirmation email failed', err?.message ?? err));
  }

  const result = await sendToUsers(
    [params.userId],
    { en: 'Challenge joined', ar: 'تم الانضمام إلى التحدي' },
    {
      en: `✅ You've enrolled in ${challenge.title}. Good luck!`,
      ar: `✅ لقد سجّلت في ${arOr((challenge as any).titleAr, challenge.title)}. بالتوفيق!`,
    },
    `/challenges/${params.challengeId}`
  );

  return result.successCount > 0 || result.failureCount > 0;
}

export async function notifyChallengeProgressMilestones(params: {
  challengeId: string;
  userId: string;
  progressPercent: number;
  progressValue?: number;
}): Promise<{ milestoneReached: boolean; completed: boolean }> {
  const challenge = await Challenge.findById(params.challengeId)
    .select('title titleAr unit target rewardBadge')
    .populate('rewardBadge', 'name nameAr')
    .lean();
  const joinRecord = await ChallengeJoin.findOne({ challengeId: params.challengeId, userId: params.userId });
  if (!challenge || !joinRecord) return { milestoneReached: false, completed: false };

  const updates: Record<string, Date> = {};
  let milestoneReached = false;
  const percent = Math.max(0, Math.min(100, Math.round(params.progressPercent)));
  const target = Number((challenge as any).target || 0);
  const unit = String((challenge as any).unit || '').trim();
  const progressValue = Number(params.progressValue ?? joinRecord.progressValue ?? 0);

  const completedValue = Math.max(0, Math.min(target, progressValue));
  const remainingValue = Math.max(0, target - completedValue);
  const formatValue = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));
  const distanceText = unit ? `${formatValue(completedValue)}${unit}` : `${formatValue(completedValue)}`;
  const remainingText = unit ? `${formatValue(remainingValue)}${unit}` : `${formatValue(remainingValue)}`;
  const unitAr = unit.toLowerCase() === 'km' ? ' كم' : unit ? ` ${unit}` : '';
  const milestoneBody = {
    en: `You've hit ${percent}% of your challenge — ${distanceText} down, ${remainingText} to go. Keep riding!`,
    ar: `لقد أنجزت ${percent}% من تحديك — قطعت ${formatValue(completedValue)}${unitAr} وتبقّى ${formatValue(remainingValue)}${unitAr}. واصل القيادة!`,
  };
  const milestoneTitle = { en: 'Challenge milestone reached', ar: 'لقد بلغت مرحلة جديدة في التحدي' };
  const badge = typeof (challenge as any).rewardBadge === 'object' ? (challenge as any).rewardBadge : null;
  const badgeName = String(badge?.name || 'Elite Rider Badge');
  const badgeNameAr = badge?.name ? arOr(badge.nameAr, badge.name) : 'شارة الدرّاج المتميّز';

  if (percent >= 25 && !joinRecord.milestone25SentAt) {
    await sendToUsers([params.userId], milestoneTitle, milestoneBody, `/challenges/${params.challengeId}`);
    updates.milestone25SentAt = new Date();
    milestoneReached = true;
  }

  if (percent >= 50 && !joinRecord.milestone50SentAt) {
    await sendToUsers([params.userId], milestoneTitle, milestoneBody, `/challenges/${params.challengeId}`);
    updates.milestone50SentAt = new Date();
    milestoneReached = true;
  }

  if (percent >= 75 && !joinRecord.milestone75SentAt) {
    await sendToUsers([params.userId], milestoneTitle, milestoneBody, `/challenges/${params.challengeId}`);
    updates.milestone75SentAt = new Date();
    milestoneReached = true;
  }

  const completed = percent >= 100 && !joinRecord.completedNotificationSentAt;
  if (completed) {
    await sendToUsers(
      [params.userId],
      { en: 'Challenge completed — badge earned', ar: 'اكتمل التحدي — حصلت على شارة' },
      {
        en: `Congratulations! You completed the challenge and earned the ${badgeName}!`,
        ar: `تهانينا! لقد أكملت التحدي وحصلت على ${badgeNameAr}!`,
      },
      `/challenges/${params.challengeId}`
    );
    updates.completedNotificationSentAt = new Date();
  }

  if (Object.keys(updates).length > 0) {
    await ChallengeJoin.updateOne({ _id: joinRecord._id }, { $set: updates });
  }

  return { milestoneReached, completed };
}

export async function notifyChallengeEndingSoon(challengeId: string): Promise<boolean> {
  const challenge = await Challenge.findById(challengeId)
    .select('title titleAr endDate endingSoonNotificationSentAt status')
    .lean();

  if (!challenge) return false;
  if ((challenge as any).endingSoonNotificationSentAt) return false;
  if (!['Active', 'Upcoming'].includes((challenge as any).status)) return false;

  const endDate = new Date((challenge as any).endDate);
  if (Number.isNaN(endDate.getTime())) return false;

  const now = new Date();
  const diffMs = endDate.getTime() - now.getTime();
  const threeDaysMs = 72 * 60 * 60 * 1000;
  const twoDaysMs = 48 * 60 * 60 * 1000;
  const withinWindow = diffMs > twoDaysMs && diffMs <= threeDaysMs;
  if (!withinWindow) return false;

  const recipientIds = await getParticipantIds(challengeId);
  const result = await sendToUsers(
    recipientIds,
    { en: 'Challenge ending soon', ar: 'التحدي يقترب من نهايته' },
    {
      en: `⏳ 3 days left to complete your ${challenge.title}. Push through!`,
      ar: `⏳ تبقّى 3 أيام لإكمال ${arOr((challenge as any).titleAr, challenge.title)}. واصل!`,
    },
    `/challenges/${challengeId}`
  );

  if (result.successCount || result.failureCount) {
    await Challenge.updateOne({ _id: challengeId }, { $set: { endingSoonNotificationSentAt: new Date() } });
    return true;
  }

  return false;
}

export async function sweepChallengeNotifications(): Promise<void> {
  const challenges = await Challenge.find({
    status: { $in: ['Active', 'Upcoming'] },
  })
    .select('title status startDate endDate publishedNotificationSentAt endingSoonNotificationSentAt communities rewardBadge')
    .lean();

  for (const challenge of challenges as any[]) {
    if (!challenge.publishedNotificationSentAt) {
      await notifyChallengePublished(String(challenge._id));
    }

    await notifyChallengeEndingSoon(String(challenge._id));
  }
}

export function startChallengeNotificationScheduler(): void {
  if ((globalThis as any)[STARTED_FLAG]) return;
  (globalThis as any)[STARTED_FLAG] = true;

  const runSweep = async () => {
    try {
      await sweepChallengeNotifications();
    } catch (error) {
      console.error('[challenge-notification] sweep failed', error);
    }
  };

  void runSweep();
  setInterval(runSweep, REMINDER_SWEEP_INTERVAL_MS);
}

export default {
  notifyChallengePublished,
  notifyChallengeJoined,
  notifyChallengeProgressMilestones,
  notifyChallengeEndingSoon,
  sweepChallengeNotifications,
  startChallengeNotificationScheduler,
};