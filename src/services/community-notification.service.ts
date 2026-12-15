import Community from '@/models/community.model';
import CommunityMembership from '@/models/communityMembership.model';
import Event from '@/models/event.model';
import notificationService from '@/services/notification.service';
import { LocalizedText, arOr } from '@/services/notification-language.service';

const ADMIN_ROLES = ['admin', 'moderator'] as const;

async function getCommunityRecipientIds(communityId: string): Promise<string[]> {
  const memberships = await CommunityMembership.find({
    communityId,
    status: 'active',
  })
    .select('userId')
    .lean();

  return Array.from(new Set(memberships.map((membership: any) => String(membership.userId))));
}

async function getCommunityAdminIds(communityId: string): Promise<string[]> {
  const community = await Community.findById(communityId).select('createdBy').lean();
  const memberships = await CommunityMembership.find({
    communityId: communityId as any,
    status: 'active',
    role: { $in: ADMIN_ROLES as unknown as string[] } as any,
  })
    .select('userId')
    .lean();

  const ids = [
    ...(community?.createdBy ? [String(community.createdBy)] : []),
    ...memberships.map((membership: any) => String(membership.userId)),
  ];

  return Array.from(new Set(ids));
}

async function sendToCommunityMembers(
  communityId: string,
  title: LocalizedText,
  body: LocalizedText,
  url?: string
): Promise<{ successCount: number; failureCount: number }> {
  const recipientIds = await getCommunityRecipientIds(communityId);
  if (recipientIds.length === 0) return { successCount: 0, failureCount: 0 };
  const results = await notificationService.sendNotificationToUsers(recipientIds, { title, body }, { url });
  return results.reduce(
    (totals, entry) => {
      const result = entry.result as { successCount?: number; failureCount?: number } | undefined;
      totals.successCount += result?.successCount ?? 0;
      totals.failureCount += result?.failureCount ?? 0;
      return totals;
    },
    { successCount: 0, failureCount: 0 }
  );
}

async function sendToCommunityAdmins(
  communityId: string,
  title: LocalizedText,
  body: LocalizedText,
  url?: string
): Promise<{ successCount: number; failureCount: number }> {
  const recipientIds = await getCommunityAdminIds(communityId);
  if (recipientIds.length === 0) return { successCount: 0, failureCount: 0 };
  const results = await notificationService.sendNotificationToUsers(recipientIds, { title, body }, { url });
  return results.reduce(
    (totals, entry) => {
      const result = entry.result as { successCount?: number; failureCount?: number } | undefined;
      totals.successCount += result?.successCount ?? 0;
      totals.failureCount += result?.failureCount ?? 0;
      return totals;
    },
    { successCount: 0, failureCount: 0 }
  );
}

export async function notifyCommunityAnnouncement(params: {
  communityId: string;
  titleText: string;
  postTitle?: string;
  byName?: string;
  url?: string;
}) {
  const community = await Community.findById(params.communityId).select('title titleAr').lean();
  if (!community) return { successCount: 0, failureCount: 0 };

  const title = { en: 'New community announcement', ar: 'إعلان جديد في المجتمع' };
  const postTitle = params.postTitle?.trim() || params.titleText.trim();
  const author = params.byName?.trim() || community.title;
  const authorAr = params.byName?.trim() || arOr((community as any).titleAr, community.title);
  const body = { en: `${author} posted: '${postTitle}'.`, ar: `${authorAr} نشر: '${postTitle}'.` };
  return sendToCommunityMembers(params.communityId, title, body, params.url ?? `/communities/${params.communityId}`);
}

export async function notifyCommunityNewMember(params: {
  communityId: string;
  memberName: string;
  url?: string;
}) {
  const community = await Community.findById(params.communityId).select('title titleAr').lean();
  if (!community) return { successCount: 0, failureCount: 0 };

  const communityAr = arOr((community as any).titleAr, community.title);
  const title = { en: 'New member joined your community', ar: 'انضم عضو جديد إلى مجتمعك' };
  const body = {
    en: `${params.memberName.trim() || 'A member'} joined ${community.title}.`,
    ar: `${params.memberName.trim() || 'عضو'} انضم إلى ${communityAr}.`,
  };
  return sendToCommunityAdmins(params.communityId, title, body, params.url ?? `/communities/${params.communityId}`);
}

export async function notifyCommunityEventCreated(params: {
  communityId: string;
  eventId: string;
  eventTitle: string;
  url?: string;
}) {
  const event = await Event.findById(params.eventId).select('communityNotificationSentAt').lean();
  const community = await Community.findById(params.communityId).select('title titleAr').lean();
  if (!community) return { successCount: 0, failureCount: 0 };
  if ((event as any)?.communityNotificationSentAt) return { successCount: 0, failureCount: 0 };

  const title = { en: 'New event in your community', ar: 'فعالية جديدة في مجتمعك' };
  const body = {
    en: `A new event has been added to ${community.title}. Tap to see details.`,
    ar: `تمت إضافة فعالية جديدة إلى ${arOr((community as any).titleAr, community.title)}. اضغط لعرض التفاصيل.`,
  };
  const result = await sendToCommunityMembers(params.communityId, title, body, params.url ?? `/events/${params.eventId}`);
  if (result.successCount || result.failureCount) {
    await Event.updateOne({ _id: params.eventId }, { $set: { communityNotificationSentAt: new Date() } });
  }
  return result;
}

export async function notifyCommunityGalleryAdded(params: {
  communityId: string;
  imageCount: number;
  url?: string;
}) {
  const community = await Community.findById(params.communityId).select('title titleAr').lean();
  if (!community) return { successCount: 0, failureCount: 0 };

  const title = { en: 'New gallery photos added', ar: 'تمت إضافة صور جديدة' };
  const body = {
    en: `${params.imageCount} new photos added to ${community.title} gallery from last weekend's ride.`,
    ar: `تمت إضافة ${params.imageCount} صور جديدة إلى معرض ${arOr((community as any).titleAr, community.title)} من رحلة نهاية الأسبوع الماضي.`,
  };
  return sendToCommunityMembers(params.communityId, title, body, params.url ?? `/communities/${params.communityId}`);
}

export default {
  notifyCommunityAnnouncement,
  notifyCommunityNewMember,
  notifyCommunityEventCreated,
  notifyCommunityGalleryAdded,
};
