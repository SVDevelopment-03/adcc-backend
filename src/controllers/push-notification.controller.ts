import { Response } from 'express';
import User from '@/models/user.model';
import Notification from '@/models/notification.model';
import EventResult from '@/models/eventResult.model';
import CommunityMembership from '@/models/communityMembership.model';
import { asyncHandler } from '@/utils/async-handler';
import { AppError } from '@/utils/app-error';
import { sendSuccess } from '@/utils/response';
import { AuthRequest } from '@/middleware/auth.middleware';
import notificationService from '@/services/notification.service';
import { sendWebPushNotification } from '@/services/firebase.service';
import emailService from '@/services/email.service';
import { announcementEmail } from '@/services/emailTemplates';
import PushCampaign from '@/models/push-campaign.model';
import mongoose from 'mongoose';
import { escapeRegex } from '@/utils/regex.util';

const STAFF_ROLES: Array<'Admin' | 'Vendor' | 'Member'> = ['Vendor'];

const ensureStaff = (role?: string) => {
  if (!role || !STAFF_ROLES.includes(role as 'Admin' | 'Vendor' | 'Member')) {
    throw new AppError('Staff access required', 403);
  }
};

/** Wrap a dashboard-composed message in the branded email layout. */
const buildBroadcastEmail = (params: { title: string; body: string; image?: string; actions?: string }) => {
  let parsedActions: Array<{ title: string; action: string }> | undefined;
  if (params.actions) {
    try {
      const raw = JSON.parse(params.actions);
      if (Array.isArray(raw)) parsedActions = raw;
    } catch {
      parsedActions = undefined;
    }
  }
  return announcementEmail({
    title: params.title,
    body: params.body,
    image: params.image,
    actions: parsedActions,
  });
};

/**
 * Resolve a dashboard audience to the user ids it targets.
 * Returns null for audiences that mean "staff only" (the legacy default).
 */
const resolveAudienceUserIds = async (
  audienceType: string | undefined,
  selectedIds: string[]
): Promise<string[] | null> => {
  if (selectedIds.length > 0) {
    const users = await User.find({ _id: { $in: selectedIds } }).select('_id').lean();
    return users.map((u: any) => String(u._id));
  }

  switch (audienceType) {
    case 'all':
    case 'all_devices': {
      const users = await User.find({}).select('_id').lean();
      return users.map((u: any) => String(u._id));
    }
    case 'active': {
      const users = await User.find({ isVerified: true }).select('_id').lean();
      return users.map((u: any) => String(u._id));
    }
    case 'event': {
      const ids = await EventResult.distinct('userId', {
        status: { $in: ['joined', 'checked_in', 'completed'] },
      });
      return ids.map((id: any) => String(id));
    }
    case 'chapter': {
      const ids = await CommunityMembership.distinct('userId', { status: 'active' });
      return ids.map((id: any) => String(id));
    }
    default:
      return null;
  }
};

/**
 * Register a web push token for the authenticated staff member
 * POST /v1/push-notifications/web/register
 */
export const registerWebPushToken = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      throw new AppError('Unauthorized', 401);
    }
    console.log('user', req.user);
    console.log('userRole', req.user?.role);
    // ensureStaff(req.user?.role);

    const { token, userAgent, platform, deviceId, deviceModel, osVersion, appVersion, appBuild } =
      req.body as {
      token: string;
      userAgent?: string;
      platform?: 'web' | 'android' | 'ios';
      deviceId?: string;
      deviceModel?: string;
      osVersion?: string;
      appVersion?: string;
      appBuild?: string;
    };
    const now = new Date();

    const updateExisting = await User.updateOne(
      { _id: userId, 'fcmTokens.token': token },
      {
        $set: {
          'fcmTokens.$.lastSeenAt': now,
          'fcmTokens.$.userAgent': userAgent,
          'fcmTokens.$.platform': platform,
          'fcmTokens.$.deviceId': deviceId,
          'fcmTokens.$.deviceModel': deviceModel,
          'fcmTokens.$.osVersion': osVersion,
          'fcmTokens.$.appVersion': appVersion,
          'fcmTokens.$.appBuild': appBuild,
        },
      }
    );

    if (updateExisting.matchedCount === 0) {
      await User.findByIdAndUpdate(
        userId,
        {
          $push: {
            fcmTokens: {
              token,
              userAgent,
              platform,
              deviceId,
              deviceModel,
              osVersion,
              appVersion,
              appBuild,
              createdAt: now,
              lastSeenAt: now,
            },
          },
        },
        { new: true }
      );
    }

    sendSuccess(res, { token }, 'Web push token registered', 201);
  }
);

/**
 * Unregister a web push token for the authenticated staff member
 * POST /v1/push-notifications/web/unregister
 */
export const unregisterWebPushToken = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      throw new AppError('Unauthorized', 401);
    }
    ensureStaff(req.user?.role);

    const { token } = req.body as { token: string };

    await User.findByIdAndUpdate(userId, {
      $pull: { fcmTokens: { token } },
    });

    sendSuccess(res, { token }, 'Web push token unregistered');
  }
);

/**
 * Send a web push notification to all staff members
 * POST /v1/push-notifications/web/send-to-staff
 * Admin only
 */
export const sendWebPushToStaff = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { title, body, url, audienceType, scheduleDate, scheduleTime, image, actions } = req.body as {
      title: string;
      body: string;
      url?: string;
      audienceType?: string;
      scheduleDate?: string;
      scheduleTime?: string;
      image?: string; // optional image URL
      actions?: string; // JSON stringified actions array
    };
    const staff = await User.find(
      {
        role: { $in: STAFF_ROLES },
        fcmTokens: { $exists: true, $ne: [] },
      },
      { fcmTokens: 1 }
    ).lean();
    // console.log(STAFF_ROLES);
    // console.log('staff', staff);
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
      sendSuccess(
        res,
        {
          successCount: 0,
          failureCount: 0,
          request: {
            title,
            body,
            url: url ?? null,
            audienceType: audienceType ?? null,
            scheduleDate: scheduleDate ?? null,
            scheduleTime: scheduleTime ?? null,
          },
        },
        'No staff web push tokens found'
      );
      return;
    }

    const chunkSize = 500;
    let successCount = 0;
    let failureCount = 0;
    const invalidTokensByUser = new Map<string, string[]>();

    for (let i = 0; i < tokens.length; i += chunkSize) {
      const chunk = tokens.slice(i, i + chunkSize);
      let parsedActions: any = undefined;
      if (actions) {
        try {
          parsedActions = JSON.parse(actions);
        } catch {
          parsedActions = undefined;
        }
      }

      const response = await sendWebPushNotification(chunk, { title, body, url, image, actions: parsedActions });

      successCount += response.successCount;
      failureCount += response.failureCount;

      response.responses.forEach((resp, index) => {
        if (!resp.success && resp.error) {
          const code = (resp.error as any).code as string | undefined;
          if (
            code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token'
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

    // Cleanup invalid tokens
    if (invalidTokensByUser.size > 0) {
      const ops = Array.from(invalidTokensByUser.entries()).map(([userId, badTokens]) => ({
        updateOne: {
          filter: { _id: userId },
          update: { $pull: { fcmTokens: { token: { $in: badTokens } } } },
        },
      }));
      await User.bulkWrite(ops, { ordered: false });
    }

    sendSuccess(
      res,
      {
        successCount,
        failureCount,
        invalidTokensRemoved: Array.from(invalidTokensByUser.values()).reduce(
          (acc, list) => acc + list.length,
          0
        ),
        request: {
          title,
          body,
          url: url ?? null,
          image: image ?? null,
          actions: actions ? actions : null,
          audienceType: audienceType ?? null,
          scheduleDate: scheduleDate ?? null,
          scheduleTime: scheduleTime ?? null,
        },
      },
      'Staff web push notification sent'
    );
  }
);

export interface BroadcastInput {
  title: string;
  body: string;
  url?: string;
  audienceType?: string;
  deliveryType?: 'app' | 'email' | 'both';
  externalEmails?: string; // comma separated
  selectedUserIds?: string; // comma separated
  communityId?: string;
  image?: string;
  actions?: string;
}

export interface BroadcastOutcome {
  /** False when nobody was targeted (empty audience / no email recipients). */
  delivered: boolean;
  data: Record<string, unknown>;
  message: string;
  /** History fields for the campaign record; absent for staff-only sends, which aren't recorded. */
  record?: Record<string, unknown>;
}

/**
 * Sends a broadcast: email and/or in-app inbox + device push. Shared by the Send button and the
 * scheduled-send sweep. Inbox entries point at `campaignId` (read tracking); the caller saves the record.
 */
export const performBroadcast = async (
  input: BroadcastInput,
  campaignId: mongoose.Types.ObjectId
): Promise<BroadcastOutcome> => {
  const { title, body, url, audienceType, deliveryType, externalEmails, selectedUserIds, communityId, image, actions } = input;

  const parseIdList = (value?: string) =>
    value
      ? Array.from(
          new Set(
            value
              .split(',')
              .map((item) => item.trim())
              .filter(Boolean)
          )
        )
      : [];

  const selectedIds = audienceType === 'selected_users' ? parseIdList(selectedUserIds) : [];
  const externalEmailList = parseIdList(externalEmails);

  if (!title || !body) {
    throw new AppError('Title and body are required', 400);
  }

  if (audienceType === 'selected_users' && selectedIds.length === 0) {
    throw new AppError('Select at least one user', 400);
  }

  const base = {
    title,
    body,
    image: image || undefined,
    url: url || undefined,
    actions: actions || undefined,
    selectedUserIds: selectedIds,
    externalEmails: externalEmails || undefined,
    communityId: communityId || undefined,
  };

  // null => staff-only audience
  const audienceUserIds = await resolveAudienceUserIds(audienceType, selectedIds);

  // If deliveryType includes email, handle email sending first (externalEmails or audience-based)
  let emailsSentCount = 0;
  if (deliveryType === 'email' || deliveryType === 'both') {
    let emailTargets: string[] = [];

    if (audienceUserIds) {
      const users = await User.find({ _id: { $in: audienceUserIds } }).select('email').lean();
      emailTargets = users.map((u: any) => u.email).filter(Boolean) as string[];
    } else {
      const staffUsers = await User.find({ role: { $in: STAFF_ROLES } }).select('email').lean();
      emailTargets = staffUsers.map((u: any) => u.email).filter(Boolean) as string[];
    }

    emailTargets = Array.from(new Set([...emailTargets, ...externalEmailList]));

    if (emailTargets.length === 0 && deliveryType === 'email') {
      return { delivered: false, data: { sentTo: 0 }, message: 'No email recipients found' };
    }

    if (emailTargets.length > 0) {
      try {
        const mail = buildBroadcastEmail({ title, body, image, actions });
        await emailService.sendEmail({ to: emailTargets, subject: mail.subject, text: mail.text, html: mail.html });
        emailsSentCount = emailTargets.length;
      } catch (err: any) {
        const reason = err?.message || 'Unknown error';
        console.error('[push] failed to send email recipients', err);
        const hint = reason.includes('Greeting never received')
          ? ' (Port/TLS mismatch — try port 465 with TLS ON, or port 587 with TLS OFF)'
          : reason.includes('Invalid login') || reason.includes('authentication')
            ? ' (Check username/password — Gmail requires an App Password)'
            : '';
        throw new AppError(`Failed to send emails: ${reason}${hint}`, 422);
      }
    }

    if (deliveryType === 'email') {
      return {
        delivered: true,
        data: { sentTo: emailsSentCount },
        message: 'Test broadcast emails sent',
        record: { ...base, audienceType: audienceType || 'staff', deliveryType: 'email', emailCount: emailsSentCount },
      };
    }
  }

  // App (or default): in-app inbox + device push
  if (audienceUserIds) {
    if (audienceUserIds.length === 0) {
      return { delivered: false, data: { sentToUserCount: 0 }, message: 'No users found for this audience' };
    }

    const parsedActions = actions ? (() => { try { return JSON.parse(actions); } catch { return undefined; } })() : undefined;
    const data: Record<string, unknown> = {
      campaignId: String(campaignId),
      ...(communityId ? { communityId } : {}),
      ...(image ? { image } : {}),
      ...(actions ? { actions } : {}),
      ...(url ? { url } : {}),
    };

    // Every targeted user gets an inbox entry; push goes to those with registered devices
    const result = await notificationService.broadcastNotificationToUsers(
      audienceUserIds,
      {
        title,
        body,
        type: communityId ? 'community' : undefined,
        data,
      },
      { url, image, actions: parsedActions }
    );
    return {
      delivered: true,
      data: {
        sentToUserCount: result.userCount,
        pushSuccessCount: result.successCount,
        pushFailureCount: result.failureCount,
      },
      message: 'Notification sent',
      record: {
        ...base,
        audienceType: audienceType || 'all',
        deliveryType: deliveryType === 'both' ? 'both' : 'app',
        recipientCount: result.userCount,
        pushSuccessCount: result.successCount,
        pushFailureCount: result.failureCount,
        emailCount: emailsSentCount,
      },
    };
  }

  // default: staff
  const parsedActionsStaff = actions ? (() => { try { return JSON.parse(String(actions)); } catch { return undefined; } })() : undefined;
  const r = await notificationService.sendToStaff({ title, body, url, data: (image || actions) ? { ...(image ? { image } : {}), ...(actions ? { actions } : {}) } : undefined }, { image, actions: parsedActionsStaff });
  return { delivered: true, data: { result: r }, message: 'Test broadcast sent to staff' };
};

/**
 * Test broadcast endpoint for admins — can target 'staff' (default) or 'all'
 * POST /v1/push-notifications/test-broadcast
 */
export const sendTestBroadcast = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { draftId, ...input } = req.body as BroadcastInput & {
      /** Set when sending a saved draft; the draft is removed once it has been sent. */
      draftId?: string;
    };

    const campaignId = new mongoose.Types.ObjectId();
    const outcome = await performBroadcast(input, campaignId);

    // History record of what was sent; a sent draft is removed so it isn't sent twice.
    if (outcome.record) {
      try {
        await PushCampaign.create({
          _id: campaignId,
          status: 'sent',
          sentAt: new Date(),
          createdBy: req.user?.id,
          ...outcome.record,
        });
        if (draftId && mongoose.isValidObjectId(draftId)) {
          await PushCampaign.deleteOne({ _id: draftId, status: { $in: ['draft', 'scheduled'] } });
        }
      } catch (err: any) {
        console.error('[push] failed to record campaign', err?.message ?? err);
      }
    }

    sendSuccess(res, outcome.data, outcome.message);
  }
);

export const sendCampaignBroadcast = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { message, url, audienceType, deliveryType, externalEmails, selectedUserIds, communityId, image } = req.body as {
        message: string;
        url?: string;
        audienceType?: string;
        deliveryType?: 'app' | 'email' | 'both';
        externalEmails?: string; // comma separated
        selectedUserIds?: string; // comma separated
        communityId?: string;
        image?: string;
      };

    const parseIdList = (value?: string) =>
      value
        ? Array.from(
            new Set(
              value
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean)
            )
          )
        : [];

    const selectedIds = audienceType === 'selected_users' ? parseIdList(selectedUserIds) : [];
    const externalEmailList = parseIdList(externalEmails);

    const title = 'Admin broadcast';
    const body = `Exciting update from ADCC: ${message?.trim()}`;

    if (!message || !message.trim()) {
      throw new AppError('Campaign message is required', 400);
    }

    let emailsSentCount = 0;
    if (deliveryType === 'email' || deliveryType === 'both') {
      let emailTargets: string[] = [];

      if (selectedIds.length > 0) {
        const selectedUsers = await User.find({ _id: { $in: selectedIds } }).select('email').lean();
        emailTargets = selectedUsers.map((u: any) => u.email).filter(Boolean) as string[];
      } else if (audienceType === 'all') {
        const users = await User.find({}).select('email').lean();
        emailTargets = users.map((u: any) => u.email).filter(Boolean) as string[];
      } else {
        const staffUsers = await User.find({ role: { $in: STAFF_ROLES } }).select('email').lean();
        emailTargets = staffUsers.map((u: any) => u.email).filter(Boolean) as string[];
      }

      emailTargets = Array.from(new Set([...emailTargets, ...externalEmailList]));

      if (emailTargets.length === 0 && deliveryType === 'email') {
        sendSuccess(res, { sentTo: 0 }, 'No email recipients found');
        return;
      }

      if (emailTargets.length > 0) {
        try {
          const mail = buildBroadcastEmail({ title, body, image });
          await emailService.sendEmail({ to: emailTargets, subject: mail.subject, text: mail.text, html: mail.html });
          emailsSentCount = emailTargets.length;
        } catch (err: any) {
          const reason = err?.message || 'Unknown error';
          console.error('[push] failed to send campaign emails', err);
          const hint = reason.includes('Greeting never received')
            ? ' (Port/TLS mismatch — try port 465 with TLS ON, or port 587 with TLS OFF)'
            : reason.includes('Invalid login') || reason.includes('authentication')
              ? ' (Check username/password — Gmail requires an App Password)'
              : '';
          throw new AppError(`Failed to send emails: ${reason}${hint}`, 422);
        }
      }

      if (deliveryType === 'email') {
        sendSuccess(res, { sentTo: emailsSentCount }, 'Campaign broadcast emails sent');
        return;
      }
    }

    if (deliveryType === 'app' || deliveryType === 'both' || !deliveryType) {
      if (selectedIds.length > 0) {
        const selectedUsers = await User.find({ _id: { $in: selectedIds } }).select('_id fcmTokens').lean();
        const selectedUserIds = selectedUsers.map((user: any) => String(user._id));

        if (selectedUserIds.length === 0) {
          sendSuccess(res, { sentToUserCount: 0 }, 'No selected users found');
          return;
        }

        const results = await notificationService.sendNotificationToUsers(
          selectedUserIds,
          {
            title,
            body,
            type: communityId ? 'community' : undefined,
            data: communityId ? { communityId, image } : (image ? { image } : undefined),
          },
          { url, image }
        );
        sendSuccess(res, { sentToUserCount: results.length }, 'Campaign broadcast sent to selected users');
        return;
      }

      if (audienceType === 'all') {
        const users = await User.find({}).select('_id fcmTokens').lean();
        const userIdsWithTokens = users.filter((u: any) => Array.isArray(u.fcmTokens) && u.fcmTokens.length > 0).map((u: any) => String(u._id));

        const results = await notificationService.sendNotificationToUsers(userIdsWithTokens, { title, body, data: image ? { image } : undefined }, { url, image });
        sendSuccess(res, { sentToUserCount: results.length }, 'Campaign broadcast sent to all users (with tokens)');
        return;
      }

      const r = await notificationService.sendToStaff({ title, body, url }, { image });
      sendSuccess(res, { result: r }, 'Campaign broadcast sent to staff');
      return;
    }
  }
);


/** Legacy records (before drafts existed) have no status and are sent broadcasts. */
const SENT_FILTER = { status: { $nin: ['draft', 'scheduled', 'sending'] } };
const DRAFT_FILTER = { status: 'draft' };
const SCHEDULED_FILTER = { status: { $in: ['scheduled', 'sending'] } };

/** Builds the list filter from query params; every param is optional. */
const buildCampaignFilter = (q: Record<string, unknown>) => {
  const and: Record<string, unknown>[] = [];
  if (q.status === 'draft') and.push(DRAFT_FILTER);
  else if (q.status === 'scheduled') and.push(SCHEDULED_FILTER);
  else if (q.status !== 'all') and.push(SENT_FILTER);

  const search = typeof q.q === 'string' ? q.q.trim() : '';
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    and.push({ $or: [{ title: rx }, { body: rx }] });
  }
  if (typeof q.deliveryType === 'string' && ['app', 'email', 'both'].includes(q.deliveryType)) {
    and.push({ deliveryType: q.deliveryType });
  }
  if (typeof q.audienceType === 'string' && q.audienceType.trim()) {
    const audience = q.audienceType.trim();
    // "All users" and "All devices" reach the same people, and older sends stored all-devices as 'all'
    and.push({ audienceType: audience === 'all' || audience === 'all_devices' ? { $in: ['all', 'all_devices'] } : audience });
  }
  if (typeof q.createdBy === 'string' && mongoose.isValidObjectId(q.createdBy)) {
    and.push({ createdBy: new mongoose.Types.ObjectId(q.createdBy) });
  }
  // Date range on the date the list shows: sent time, scheduled time, or a draft's last save.
  // from/to are ISO instants (the dashboard sends the admin's local day boundaries); a bare
  // YYYY-MM-DD is read as a whole UTC day.
  const parseBound = (v: unknown, endOfDay: boolean) => {
    if (typeof v !== 'string' || !v.trim()) return undefined;
    const raw = v.trim();
    const d = /^\d{4}-\d{2}-\d{2}$/.test(raw)
      ? new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`)
      : new Date(raw);
    return Number.isNaN(d.getTime()) ? undefined : d;
  };
  const range: Record<string, Date> = {};
  const fromDate = parseBound(q.from, false);
  const toDate = parseBound(q.to, true);
  if (fromDate) range.$gte = fromDate;
  if (toDate) range.$lte = toDate;
  if (Object.keys(range).length) {
    and.push({
      $or: [
        { ...DRAFT_FILTER, updatedAt: range },
        { ...SCHEDULED_FILTER, scheduledAt: range },
        { ...SENT_FILTER, sentAt: range },
        // Legacy sent records without sentAt
        { ...SENT_FILTER, sentAt: { $exists: false }, createdAt: range },
      ],
    });
  }

  return and.length ? { $and: and } : {};
};

const toCampaignResponse = (c: any, readCount: number) => ({
  id: String(c._id),
  status: ['draft', 'scheduled', 'sending'].includes(c.status) ? c.status : 'sent',
  title: c.title,
  body: c.body,
  image: c.image ?? null,
  url: c.url ?? null,
  actions: c.actions ?? null,
  audienceType: c.audienceType,
  deliveryType: c.deliveryType,
  selectedUserIds: c.selectedUserIds ?? [],
  externalEmails: c.externalEmails ?? null,
  communityId: c.communityId ?? null,
  scheduleDate: c.scheduleDate ?? null,
  scheduleTime: c.scheduleTime ?? null,
  scheduledAt: c.scheduledAt ?? null,
  lastError: c.lastError ?? null,
  recipientCount: c.recipientCount ?? 0,
  pushSuccessCount: c.pushSuccessCount ?? 0,
  pushFailureCount: c.pushFailureCount ?? 0,
  emailCount: c.emailCount ?? 0,
  readCount,
  createdBy: c.createdBy && c.createdBy._id
    ? { id: String(c.createdBy._id), fullName: c.createdBy.fullName, email: c.createdBy.email }
    : null,
  sentAt: ['draft', 'scheduled', 'sending'].includes(c.status) ? null : c.sentAt ?? c.createdAt,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

/**
 * Dashboard campaigns, newest first.
 * GET /v1/push-notifications/campaigns?status=sent|draft|all&q=&deliveryType=&audienceType=&createdBy=&from=&to=&page=1&limit=20
 * status defaults to sent (history).
 */
export const getPushCampaigns = asyncHandler(async (req: AuthRequest, res: Response) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 5, 1), 100);
  const page = Math.max(parseInt(req.query.page as string) || 1, 1);
  const filter = buildCampaignFilter(req.query as Record<string, unknown>);

  const [campaigns, total] = await Promise.all([
    PushCampaign.find(filter as any)
      // Drafts: last edited first; scheduled: next to go out first; otherwise newest first
      .sort(
        req.query.status === 'draft'
          ? { updatedAt: -1 }
          : req.query.status === 'scheduled'
            ? { scheduledAt: 1 }
            : { createdAt: -1 }
      )
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('createdBy', 'fullName email')
      .lean(),
    PushCampaign.countDocuments(filter as any),
  ]);

  const ids = campaigns
    .filter((c: any) => !['draft', 'scheduled', 'sending'].includes(c.status))
    .map((c) => String(c._id));
  const readRows = ids.length
    ? await Notification.aggregate<{ _id: string; count: number }>([
        { $match: { 'data.campaignId': { $in: ids }, isRead: true } },
        { $group: { _id: '$data.campaignId', count: { $sum: 1 } } },
      ])
    : [];
  const readById = new Map(readRows.map((row) => [String(row._id), Number(row.count || 0)]));

  sendSuccess(
    res,
    {
      campaigns: campaigns.map((c) => toCampaignResponse(c, readById.get(String(c._id)) ?? 0)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    },
    'Push campaigns retrieved'
  );
});

/**
 * Totals for the stat cards, plus the admins who have sent or drafted campaigns (for the "Sent by" filter).
 * GET /v1/push-notifications/campaigns/stats
 */
export const getPushCampaignStats = asyncHandler(async (_req: AuthRequest, res: Response) => {
  const [sentAgg, draftCount, scheduledCount, senderIds] = await Promise.all([
    PushCampaign.aggregate<{ _id: null; count: number; recipients: number; emails: number }>([
      { $match: SENT_FILTER },
      { $group: { _id: null, count: { $sum: 1 }, recipients: { $sum: { $ifNull: ['$recipientCount', 0] } }, emails: { $sum: { $ifNull: ['$emailCount', 0] } } } },
    ]),
    PushCampaign.countDocuments(DRAFT_FILTER as any),
    PushCampaign.countDocuments(SCHEDULED_FILTER as any),
    PushCampaign.distinct('createdBy'),
  ]);

  const sentIds = (await PushCampaign.find(SENT_FILTER as any).select('_id').lean()).map((c) => String(c._id));
  const readCount = sentIds.length
    ? await Notification.countDocuments({ 'data.campaignId': { $in: sentIds }, isRead: true })
    : 0;

  const senders = await User.find({ _id: { $in: senderIds.filter(Boolean) } }).select('fullName email').lean();
  const sent = sentAgg[0] ?? { count: 0, recipients: 0, emails: 0 };

  sendSuccess(
    res,
    {
      totalSent: sent.count,
      drafts: draftCount,
      scheduled: scheduledCount,
      totalRecipients: sent.recipients,
      totalEmails: sent.emails,
      totalRead: readCount,
      readRate: sent.recipients > 0 ? Math.round((readCount / sent.recipients) * 100) : 0,
      senders: senders
        .map((u: any) => ({ id: String(u._id), fullName: u.fullName || u.email || 'Unknown' }))
        .sort((a, b) => a.fullName.localeCompare(b.fullName)),
    },
    'Push campaign stats retrieved'
  );
});

/**
 * One campaign (to edit a draft or reuse a sent one)
 * GET /v1/push-notifications/campaigns/:id
 */
export const getPushCampaignById = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new AppError('Campaign not found', 404);
  const c = await PushCampaign.findById(id).populate('createdBy', 'fullName email').lean();
  if (!c) throw new AppError('Campaign not found', 404);
  const readCount = ['draft', 'scheduled', 'sending'].includes(c.status)
    ? 0
    : await Notification.countDocuments({ 'data.campaignId': String(c._id), isRead: true });
  sendSuccess(res, toCampaignResponse(c, readCount), 'Push campaign retrieved');
});

/** Draft fields from the request body. Missing fields are cleared, so a save always mirrors the form. */
const draftFieldsFromBody = (b: Record<string, any>) => {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const title = str(b.title) ?? '';
  const body = str(b.body) ?? '';
  if (!title && !body) {
    throw new AppError('Add a title or message before saving a draft', 400);
  }
  return {
    title,
    body,
    image: str(b.image),
    url: str(b.url),
    actions: str(b.actions),
    audienceType: str(b.audienceType) ?? 'all',
    deliveryType: ['app', 'email', 'both'].includes(b.deliveryType) ? b.deliveryType : 'app',
    selectedUserIds: str(b.selectedUserIds)
      ? Array.from(new Set(String(b.selectedUserIds).split(',').map((x) => x.trim()).filter(Boolean)))
      : [],
    externalEmails: str(b.externalEmails),
    communityId: str(b.communityId),
    scheduleDate: str(b.scheduleDate),
    scheduleTime: str(b.scheduleTime),
  };
};

const toDraftResponse = (d: any) => ({ id: String(d._id), status: 'draft', updatedAt: d.updatedAt });

/**
 * Save a new draft
 * POST /v1/push-notifications/drafts
 */
export const createPushDraft = asyncHandler(async (req: AuthRequest, res: Response) => {
  const draft = await PushCampaign.create({
    ...draftFieldsFromBody(req.body),
    status: 'draft',
    createdBy: req.user?.id,
    updatedBy: req.user?.id,
  });
  sendSuccess(res, toDraftResponse(draft), 'Draft saved', 201);
});

/**
 * Update a saved draft (replaces its content with the form)
 * PUT /v1/push-notifications/drafts/:id
 */
export const updatePushDraft = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new AppError('Draft not found', 404);

  const fields = draftFieldsFromBody(req.body);
  const unset: Record<string, 1> = {};
  const set: Record<string, unknown> = { updatedBy: req.user?.id };
  Object.entries(fields).forEach(([k, v]) => {
    if (v === undefined) unset[k] = 1;
    else set[k] = v;
  });

  // Saving a scheduled campaign as a draft takes it off the schedule
  set.status = 'draft';
  unset.scheduledAt = 1;
  unset.lastError = 1;
  const draft = await PushCampaign.findOneAndUpdate(
    { _id: id, status: { $in: ['draft', 'scheduled'] } },
    { $set: set, $unset: unset },
    { returnDocument: 'after' }
  );
  if (!draft) throw new AppError('Draft not found', 404);
  sendSuccess(res, toDraftResponse(draft), 'Draft updated');
});

const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Schedule a campaign to go out later. Creates a new one, or schedules / reschedules the draft
 * or scheduled campaign named by draftId.
 * POST /v1/push-notifications/scheduled
 */
export const schedulePushCampaign = asyncHandler(async (req: AuthRequest, res: Response) => {
  const fields = draftFieldsFromBody(req.body);
  if (!fields.title || !fields.body) throw new AppError('Title and message are required', 400);
  if (fields.audienceType === 'selected_users' && fields.selectedUserIds.length === 0) {
    throw new AppError('Select at least one user', 400);
  }

  const scheduledAt = new Date(String(req.body.scheduledAt ?? ''));
  if (Number.isNaN(scheduledAt.getTime())) throw new AppError('Pick a valid date and time', 400);
  // A minute of slack for clock drift and the time it took to submit the form
  if (scheduledAt.getTime() < Date.now() - 60 * 1000) throw new AppError('The scheduled time is in the past', 400);
  if (scheduledAt.getTime() > Date.now() + MAX_SCHEDULE_AHEAD_MS) {
    throw new AppError('Notifications can be scheduled up to a year ahead', 400);
  }

  const set: Record<string, unknown> = { status: 'scheduled', scheduledAt, updatedBy: req.user?.id };
  const unset: Record<string, 1> = { lastError: 1 };
  Object.entries(fields).forEach(([k, v]) => {
    if (v === undefined) unset[k] = 1;
    else set[k] = v;
  });

  const { draftId } = req.body as { draftId?: string };
  let campaign =
    draftId && mongoose.isValidObjectId(draftId)
      ? await PushCampaign.findOneAndUpdate(
          { _id: draftId, status: { $in: ['draft', 'scheduled'] } },
          { $set: set, $unset: unset },
          { returnDocument: 'after' }
        )
      : null;
  if (!campaign) {
    campaign = await PushCampaign.create({ ...set, createdBy: req.user?.id });
  }

  sendSuccess(res, { id: String(campaign._id), status: 'scheduled', scheduledAt }, 'Notification scheduled', 201);
});

/**
 * Edit a sent campaign's content (title, message, image, buttons).
 * Updates the history record and every recipient's in-app inbox entry. Pushes and emails
 * already delivered to devices/mailboxes can't be changed, and the audience is fixed.
 * PUT /v1/push-notifications/campaigns/:id
 */
export const updateSentPushCampaign = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new AppError('Notification not found', 404);

  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const title = str(req.body.title);
  const body = str(req.body.body);
  if (!title || !body) throw new AppError('Title and message are required', 400);
  const optional = { image: str(req.body.image), url: str(req.body.url), actions: str(req.body.actions) };

  const set: Record<string, unknown> = { title, body, updatedBy: req.user?.id };
  const unset: Record<string, 1> = {};
  Object.entries(optional).forEach(([k, v]) => {
    if (v === undefined) unset[k] = 1;
    else set[k] = v;
  });

  const campaign = await PushCampaign.findOneAndUpdate(
    { _id: id, ...SENT_FILTER } as any,
    { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { returnDocument: 'after' }
  );
  if (!campaign) throw new AppError('Notification not found', 404);

  // Inbox entries keep image/actions/url under data
  const inboxSet: Record<string, unknown> = { title, body };
  const inboxUnset: Record<string, 1> = {};
  Object.entries(optional).forEach(([k, v]) => {
    if (v === undefined) inboxUnset[`data.${k}`] = 1;
    else inboxSet[`data.${k}`] = v;
  });
  const inbox = await Notification.updateMany(
    { 'data.campaignId': String(campaign._id) },
    { $set: inboxSet, ...(Object.keys(inboxUnset).length ? { $unset: inboxUnset } : {}) }
  );

  sendSuccess(res, { id: String(campaign._id), inboxUpdated: inbox.modifiedCount }, 'Notification updated');
});

/**
 * Delete a draft, or remove a sent campaign from history.
 * Removing history does not recall the notification from users' inboxes.
 * DELETE /v1/push-notifications/campaigns/:id
 */
export const deletePushCampaign = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new AppError('Campaign not found', 404);
  const deleted = await PushCampaign.findByIdAndDelete(id);
  if (!deleted) throw new AppError('Campaign not found', 404);
  sendSuccess(res, { id }, deleted.status === 'draft' ? 'Draft deleted' : 'Removed from history');
});

/**
 * Get user's notification inbox
 * GET /v1/push-notifications/inbox
 */
export const getNotificationsInbox = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      throw new AppError('Unauthorized', 401);
    }

    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const skip = (page - 1) * limit;

    const notifications = await Notification.find({ userId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Notification.countDocuments({ userId });

    sendSuccess(
      res,
      {
        notifications,
        pagination: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit),
        },
      },
      'Notifications retrieved'
    );
  }
);

/**
 * Mark a single notification as read
 * PATCH /v1/push-notifications/inbox/:id/read
 */
export const markNotificationAsRead = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      throw new AppError('Unauthorized', 401);
    }

    const notification = await Notification.findOneAndUpdate(
      { _id: id, userId },
      {
        $set: {
          isRead: true,
          readAt: new Date(),
        },
      },
      { new: true }
    );

    if (!notification) {
      throw new AppError('Notification not found', 404);
    }

    sendSuccess(res, notification, 'Notification marked as read');
  }
);

/**
 * Mark all notifications as read
 * PATCH /v1/push-notifications/inbox/read-all
 */
export const markAllNotificationsAsRead = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;

    if (!userId) {
      throw new AppError('Unauthorized', 401);
    }

    const result = await Notification.updateMany(
      { userId, isRead: false },
      {
        $set: {
          isRead: true,
          readAt: new Date(),
        },
      }
    );

    sendSuccess(
      res,
      {
        modifiedCount: result.modifiedCount,
      },
      'All notifications marked as read'
    );
  }
);