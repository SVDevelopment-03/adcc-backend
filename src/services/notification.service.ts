import mongoose from 'mongoose';
import User from '@/models/user.model';
import Notification, { INotification } from '@/models/notification.model';
import { sendWebPushNotification } from '@/services/firebase.service';
import { LocalizedText, pickText } from '@/services/notification-language.service';
import { SupportedLanguage } from '@/utils/localization';

export type NotificationChannel = 'in_app' | 'web' | 'fcm';

export interface NotificationSendOptions {
  channels?: NotificationChannel[]; // order of preference
  url?: string;
  image?: string;
  actions?: Array<{ action: string; title: string; icon?: string }>;
}

export async function createInAppNotification(params: {
  userId: string;
  title: string;
  body: string;
  type?: INotification['type'];
  data?: Record<string, unknown>;
}) {
  return Notification.create({
    userId: new mongoose.Types.ObjectId(params.userId),
    title: params.title,
    body: params.body,
    type: params.type ?? 'general',
    data: params.data,
  });
}

async function gatherTokensForUser(userId: string): Promise<{ tokens: string[]; lang: SupportedLanguage }> {
  const user = await User.findById(userId).select('fcmTokens language').lean();
  if (!user) return { tokens: [], lang: 'en' };
  const tokens: string[] = [];
  const entries = (user as any).fcmTokens || [];
  for (const e of entries) {
    if (e?.token) tokens.push(e.token);
  }
  return { tokens, lang: (user as any).language === 'ar' ? 'ar' : 'en' };
}

export async function sendNotificationToUser(
  userId: string,
  payload: {
    title: LocalizedText;
    body: LocalizedText;
    type?: INotification['type'];
    data?: Record<string, unknown>;
  },
  options: NotificationSendOptions = {}
) {
  // Inbox entry and push both use the language the user runs the app in
  const { tokens, lang } = await gatherTokensForUser(userId);
  const title = pickText(payload.title, lang);
  const body = pickText(payload.body, lang);

  // Persist in-app notification always
  await createInAppNotification({
    userId,
    title,
    body,
    type: payload.type,
    data: payload.data,
  });

  const channels = options.channels ?? ['web', 'fcm'];

  // For now both `web` and `fcm` use the same FCM tokens via firebase.service
  if (channels.includes('web') || channels.includes('fcm')) {
    console.log(
      '[PUSH] sendNotificationToUser',
      'userId=' + userId,
      'channels=' + channels.join(','),
      'tokens=' + tokens.length,
      'lang=' + lang,
      'title=' + title
    );
    if (tokens.length === 0) return { successCount: 0, failureCount: 0 };

    // Prefer explicit image option, else check payload.data for image/imageUrl
    const imageFromData = (payload.data && (payload.data as any).image) || (payload.data && (payload.data as any).imageUrl);
    const imageToSend = options.image ?? imageFromData ?? undefined;
    // Prefer explicit actions option, else check payload.data for actions
    let actionsFromData: any = undefined;
    if (payload.data && (payload.data as any).actions) {
      const raw = (payload.data as any).actions;
      if (typeof raw === 'string') {
        try {
          actionsFromData = JSON.parse(raw);
        } catch {
          actionsFromData = undefined;
        }
      } else {
        actionsFromData = raw;
      }
    }
    const actionsToSend = options.actions ?? actionsFromData ?? undefined;
    const response = await sendWebPushNotification(tokens, { title, body, url: options.url, image: imageToSend, actions: actionsToSend });
    console.log(
      '[PUSH] sendNotificationToUser result',
      'userId=' + userId,
      'success=' + response.successCount,
      'failure=' + response.failureCount
    );

    response.responses.forEach((resp, idx) => {
      if (!resp.success) {
        const code = (resp.error as any).code as string | undefined;
        const message = (resp.error as any).message as string | undefined;
        console.log(
          '[PUSH] token send failed',
          'userId=' + userId,
          'tokenIndex=' + idx,
          'token=' + tokens[idx],
          'code=' + (code ?? '(none)'),
          'message=' + (message ?? '(none)')
        );
      }
    });

    // Cleanup invalid tokens similar to push controller behavior
    const invalidTokensByUser = new Map<string, string[]>();
    response.responses.forEach((resp, idx) => {
      if (!resp.success && resp.error) {
        const code = (resp.error as any).code as string | undefined;
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token' ||
          code === 'messaging/mismatched-credential' ||
          code === 'messaging/third-party-auth-error'
        ) {
          const badToken = tokens[idx];
          const list = invalidTokensByUser.get(userId) || [];
          list.push(badToken);
          invalidTokensByUser.set(userId, list);
        }
      }
    });

    if (invalidTokensByUser.size > 0) {
      const ops = Array.from(invalidTokensByUser.entries()).map(([uid, badTokens]) => ({
        updateOne: {
          filter: { _id: uid },
          update: { $pull: { fcmTokens: { token: { $in: badTokens } } } },
        },
      }));
      await User.bulkWrite(ops, { ordered: false });
    }

    return { successCount: response.successCount, failureCount: response.failureCount };
  }

  return { successCount: 0, failureCount: 0 };
}

export async function sendNotificationToUsers(
  userIds: string[],
  payload: {
    title: LocalizedText;
    body: LocalizedText;
    type?: INotification['type'];
    data?: Record<string, unknown>;
  },
  options: NotificationSendOptions = {}
) {
  console.log(
    '[PUSH] sendNotificationToUsers',
    'userCount=' + userIds.length,
    'title=' + pickText(payload.title, 'en'),
    'userIds=' + (userIds.length <= 20 ? userIds.join(',') : userIds.slice(0, 20).join(',') + '...')
  );

  const results = [] as Array<{ userId: string; result: any }>;
  for (const u of userIds) {
    // fire-and-forget per user to keep latency low for caller
    // but await here to surface errors to the caller if needed
    // TODO: batch in larger systems
    // eslint-disable-next-line no-await-in-loop
    const r = await sendNotificationToUser(u, payload, options);
    results.push({ userId: u, result: r });
  }
  return results;
}

/**
 * Broadcast to a large audience: every user gets an inbox entry (even without a push token),
 * and push is sent in batches to whichever of them have registered devices.
 */
export async function broadcastNotificationToUsers(
  userIds: string[],
  payload: {
    title: string;
    body: string;
    type?: INotification['type'];
    data?: Record<string, unknown>;
  },
  options: NotificationSendOptions = {}
) {
  const uniqueIds = Array.from(new Set(userIds)).filter((id) => mongoose.Types.ObjectId.isValid(id));
  console.log('[PUSH] broadcastNotificationToUsers', 'userCount=' + uniqueIds.length, 'title=' + payload.title);

  if (uniqueIds.length === 0) {
    return { userCount: 0, successCount: 0, failureCount: 0 };
  }

  const insertChunkSize = 1000;
  for (let i = 0; i < uniqueIds.length; i += insertChunkSize) {
    // eslint-disable-next-line no-await-in-loop
    await Notification.insertMany(
      uniqueIds.slice(i, i + insertChunkSize).map((id) => ({
        userId: new mongoose.Types.ObjectId(id),
        title: payload.title,
        body: payload.body,
        type: payload.type ?? 'general',
        data: payload.data,
      })),
      { ordered: false }
    );
  }

  const usersWithTokens = await User.find(
    { _id: { $in: uniqueIds }, fcmTokens: { $exists: true, $ne: [] } },
    { fcmTokens: 1 }
  ).lean();

  const tokenOwners = new Map<string, string>();
  for (const user of usersWithTokens) {
    for (const entry of (user as any).fcmTokens || []) {
      if (entry?.token) tokenOwners.set(entry.token, user._id.toString());
    }
  }
  const tokens = Array.from(tokenOwners.keys());

  const imageFromData = (payload.data && (payload.data as any).image) || (payload.data && (payload.data as any).imageUrl);
  const imageToSend = options.image ?? imageFromData ?? undefined;

  const chunkSize = 500;
  let successCount = 0;
  let failureCount = 0;
  const invalidTokensByUser = new Map<string, string[]>();

  for (let i = 0; i < tokens.length; i += chunkSize) {
    const chunk = tokens.slice(i, i + chunkSize);
    // eslint-disable-next-line no-await-in-loop
    const response = await sendWebPushNotification(chunk, {
      title: payload.title,
      body: payload.body,
      url: options.url,
      image: imageToSend,
      actions: options.actions,
    });
    successCount += response.successCount;
    failureCount += response.failureCount;
    response.responses.forEach((resp, index) => {
      if (!resp.success && resp.error) {
        const code = (resp.error as any).code as string | undefined;
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token' ||
          code === 'messaging/mismatched-credential' ||
          code === 'messaging/third-party-auth-error'
        ) {
          const badToken = chunk[index];
          const ownerId = tokenOwners.get(badToken);
          if (ownerId) {
            const list = invalidTokensByUser.get(ownerId) || [];
            list.push(badToken);
            invalidTokensByUser.set(ownerId, list);
          }
        }
      }
    });
  }

  if (invalidTokensByUser.size > 0) {
    const ops = Array.from(invalidTokensByUser.entries()).map(([userId, badTokens]) => ({
      updateOne: {
        filter: { _id: userId },
        update: { $pull: { fcmTokens: { token: { $in: badTokens } } } },
      },
    }));
    await User.bulkWrite(ops, { ordered: false });
  }

  console.log(
    '[PUSH] broadcastNotificationToUsers result',
    'users=' + uniqueIds.length,
    'tokens=' + tokens.length,
    'success=' + successCount,
    'failure=' + failureCount
  );

  return { userCount: uniqueIds.length, successCount, failureCount };
}

export async function sendToStaff(payload: { title: string; body: string; url?: string; data?: Record<string, unknown> }, _options: NotificationSendOptions = {}) {
  console.log(
    '[PUSH] sendToStaff',
    'role=Vendor',
    'title=' + payload.title
  );
  const staff = await User.find({ role: { $in: ['Vendor'] }, fcmTokens: { $exists: true, $ne: [] } }, { fcmTokens: 1 }).lean();
  const tokenOwners = new Map<string, string>();
  const tokens: string[] = [];
  for (const user of staff) {
    const userTokens = (user as any).fcmTokens || [];
    for (const entry of userTokens) {
      if (entry?.token) {
        tokens.push(entry.token);
        tokenOwners.set(entry.token, user._id.toString());
      }
    }
  }

  if (tokens.length === 0) {
    console.log('[PUSH] sendToStaff aborted - no staff tokens found');
    return { successCount: 0, failureCount: 0 };
  }

  console.log(
    '[PUSH] sendToStaff targetCount=' + staff.length,
    'tokenCount=' + tokens.length
  );

  const chunkSize = 500;
  let successCount = 0;
  let failureCount = 0;
  const invalidTokensByUser = new Map<string, string[]>();

  for (let i = 0; i < tokens.length; i += chunkSize) {
    const chunk = tokens.slice(i, i + chunkSize);
    // eslint-disable-next-line no-await-in-loop
    const imageFromData = (payload.data && (payload.data as any).image) || (payload.data && (payload.data as any).imageUrl);
    const imageToSend = _options?.image ?? imageFromData ?? undefined;
    let actionsFromData: any = undefined;
    if (payload.data && (payload.data as any).actions) {
      const raw = (payload.data as any).actions;
      if (typeof raw === 'string') {
        try {
          actionsFromData = JSON.parse(raw);
        } catch {
          actionsFromData = undefined;
        }
      } else {
        actionsFromData = raw;
      }
    }
    const actionsToSend = _options?.actions ?? actionsFromData ?? undefined;
    const response = await sendWebPushNotification(chunk, { title: payload.title, body: payload.body, url: payload.url, image: imageToSend, actions: actionsToSend });
    successCount += response.successCount;
    failureCount += response.failureCount;
    response.responses.forEach((resp, index) => {
      if (!resp.success && resp.error) {
        const code = (resp.error as any).code as string | undefined;
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token' ||
          code === 'messaging/mismatched-credential' ||
          code === 'messaging/third-party-auth-error'
        ) {
          const badToken = chunk[index];
          const ownerId = tokenOwners.get(badToken);
          if (ownerId) {
            const list = invalidTokensByUser.get(ownerId) || [];
            list.push(badToken);
            invalidTokensByUser.set(ownerId, list);
          }
        }
      }
    });
  }

  if (invalidTokensByUser.size > 0) {
    const ops = Array.from(invalidTokensByUser.entries()).map(([userId, badTokens]) => ({
      updateOne: {
        filter: { _id: userId },
        update: { $pull: { fcmTokens: { token: { $in: badTokens } } } },
      },
    }));
    await User.bulkWrite(ops, { ordered: false });
  }

  return { successCount, failureCount };
}

export default {
  createInAppNotification,
  sendNotificationToUser,
  sendNotificationToUsers,
  broadcastNotificationToUsers,
  sendToStaff,
};
