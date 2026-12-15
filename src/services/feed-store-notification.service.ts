import FeedPost from '@/models/feed-post.model';
import StoreItem from '@/models/store-item.model';
import User from '@/models/user.model';
import notificationService from '@/services/notification.service';
import { LocalizedText, arOr } from '@/services/notification-language.service';

async function getUserName(userId: string): Promise<string> {
  const user = await User.findById(userId).select('fullName').lean();
  return (user as any)?.fullName?.trim() || '';
}

async function notifyUser(userId: string, title: LocalizedText, body: LocalizedText, url?: string) {
  return notificationService.sendNotificationToUser(userId, { title, body }, { url });
}

export async function notifyFeedPostApproved(postId: string): Promise<boolean> {
  const post = await FeedPost.findById(postId).select('title createdBy status approvedNotificationSentAt').lean();
  if (!post || (post as any).status !== 'approved' || (post as any).approvedNotificationSentAt) return false;

  const result = await notifyUser(
    String((post as any).createdBy),
    { en: 'Feed post approved', ar: 'تمت الموافقة على منشورك' },
    {
      en: `✅ Your post has been approved and is now live on the ADCC feed!`,
      ar: `✅ تمت الموافقة على منشورك وهو الآن منشور في موجز ADCC!`,
    },
    `/feed/${postId}`
  );

  if (result.successCount || result.failureCount) {
    await FeedPost.updateOne({ _id: postId }, { $set: { approvedNotificationSentAt: new Date() } });
    return true;
  }

  return false;
}

export async function notifyFeedPostRejected(postId: string, reason?: string): Promise<boolean> {
  const post = await FeedPost.findById(postId).select('title createdBy status rejectedNotificationSentAt').lean();
  if (!post || (post as any).status !== 'rejected' || (post as any).rejectedNotificationSentAt) return false;

  const reasonText = reason?.trim();
  const body = {
    en: reasonText
      ? `❌ Your post was not approved. Reason: ${reasonText} Please review our community guidelines and resubmit.`
      : `❌ Your post was not approved. Please review our community guidelines and resubmit.`,
    ar: reasonText
      ? `❌ لم تتم الموافقة على منشورك. السبب: ${reasonText} يرجى مراجعة إرشادات المجتمع وإعادة الإرسال.`
      : `❌ لم تتم الموافقة على منشورك. يرجى مراجعة إرشادات المجتمع وإعادة الإرسال.`,
  };
  const result = await notifyUser(
    String((post as any).createdBy),
    { en: 'Feed post rejected', ar: 'لم تتم الموافقة على منشورك' },
    body,
    `/feed/${postId}`
  );

  if (result.successCount || result.failureCount) {
    await FeedPost.updateOne({ _id: postId }, { $set: { rejectedNotificationSentAt: new Date() } });
    return true;
  }

  return false;
}

export async function notifyFeedPostLiked(params: { postId: string; likerId: string; authorId: string }): Promise<boolean> {
  if (params.likerId === params.authorId) return false;
  const likerName = await getUserName(params.likerId);
  const result = await notifyUser(
    params.authorId,
    { en: 'Someone liked your post', ar: 'أُعجب أحدهم بمنشورك' },
    {
      en: `❤ ${likerName || 'Someone'} liked your post.`,
      ar: `❤ ${likerName || 'أحدهم'} أُعجب بمنشورك.`,
    },
    `/feed/${params.postId}`
  );

  return result.successCount > 0 || result.failureCount > 0;
}

export async function notifyStoreItemApproved(itemId: string): Promise<boolean> {
  const item = await StoreItem.findById(itemId).select('title titleAr createdBy status approvedNotificationSentAt').lean();
  if (!item || (item as any).status !== 'Approved' || (item as any).approvedNotificationSentAt) return false;

  const result = await notifyUser(
    String((item as any).createdBy),
    { en: 'Store listing approved', ar: 'تمت الموافقة على إعلانك' },
    {
      en: `Your listing '${(item as any).title}' is now live on the ADCC marketplace!`,
      ar: `إعلانك '${arOr((item as any).titleAr, (item as any).title)}' متاح الآن في متجر ADCC!`,
    },
    `/store/items/${itemId}`
  );

  if (result.successCount || result.failureCount) {
    await StoreItem.updateOne({ _id: itemId }, { $set: { approvedNotificationSentAt: new Date() } });
    return true;
  }

  return false;
}

export async function notifyStoreItemRejected(itemId: string, reason?: string): Promise<boolean> {
  const item = await StoreItem.findById(itemId).select('createdBy status rejectedNotificationSentAt').lean();
  if (!item || (item as any).status !== 'Rejected' || (item as any).rejectedNotificationSentAt) return false;

  const reasonText = reason?.trim();
  const body = {
    en: reasonText
      ? `❌ Your listing was not approved. Reason: ${reasonText} Tap to view the reason and resubmit.`
      : `❌ Your listing was not approved. Tap to view the reason and resubmit.`,
    ar: reasonText
      ? `❌ لم تتم الموافقة على إعلانك. السبب: ${reasonText} اضغط لعرض السبب وإعادة الإرسال.`
      : `❌ لم تتم الموافقة على إعلانك. اضغط لعرض السبب وإعادة الإرسال.`,
  };
  const result = await notifyUser(
    String((item as any).createdBy),
    { en: 'Store listing rejected', ar: 'لم تتم الموافقة على إعلانك' },
    body,
    `/store/items/${itemId}`
  );

  if (result.successCount || result.failureCount) {
    await StoreItem.updateOne({ _id: itemId }, { $set: { rejectedNotificationSentAt: new Date() } });
    return true;
  }

  return false;
}

export default {
  notifyFeedPostApproved,
  notifyFeedPostRejected,
  notifyFeedPostLiked,
  notifyStoreItemApproved,
  notifyStoreItemRejected,
};