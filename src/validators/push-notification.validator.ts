import { z } from 'zod';

const firstValue = (val: unknown) => (Array.isArray(val) ? val[0] : val);

const stringField = (message: string) =>
  z.preprocess(firstValue, z.string().min(1, message));

const optionalStringField = (message: string) =>
  z.preprocess(firstValue, z.string().min(1, message)).optional();

const optionalPlatformField = z.preprocess(
  firstValue,
  z.enum(['web', 'android', 'ios'])
).optional();

export const registerWebPushTokenSchema = z
  .object({
    token: stringField('Web push token is required'),
    userAgent: optionalStringField('Invalid user agent'),
    platform: optionalPlatformField,
    deviceId: optionalStringField('Invalid device id'),
    deviceModel: optionalStringField('Invalid device model'),
    osVersion: optionalStringField('Invalid OS version'),
    appVersion: optionalStringField('Invalid app version'),
    appBuild: optionalStringField('Invalid app build'),
  })
  .strict();

export const unregisterWebPushTokenSchema = z
  .object({
    token: stringField('Web push token is required'),
  })
  .strict();

export const sendStaffWebPushSchema = z
  .object({
    title: stringField('Notification title is required'),
    body: stringField('Notification message is required'),
    audienceType: stringField('Audience type is required'),
    // deliveryType: app | email | both (optional)
    deliveryType: z.preprocess(firstValue, z.enum(['app', 'email', 'both'])).optional(),
    selectedUserIds: optionalStringField('Invalid selected user ids'),
    communityId: optionalStringField('Invalid community id'),
    // optional comma-separated external emails for sending to outsider addresses
    externalEmails: optionalStringField('Invalid external email list'),
    scheduleDate: optionalStringField('Invalid schedule date'),
    scheduleTime: optionalStringField('Invalid schedule time'),
    url: optionalStringField('Invalid URL').refine(
      (val) => {
        if (!val) return true;
        try {
          // Allow relative URLs as well as absolute
          new URL(val, 'https://example.com');
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Invalid URL' }
    ),
    image: optionalStringField('Invalid image URL').refine(
      (val) => {
        if (!val) return true;
        try {
          new URL(String(val), 'https://example.com');
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Invalid image URL' }
    ),
    actions: optionalStringField('Invalid actions payload').optional(),
    draftId: optionalStringField('Invalid draft id'),
  })
  .strict();

/** Drafts can be half-written: every field is optional (the controller needs a title or message). */
export const savePushDraftSchema = z
  .object({
    title: z.preprocess(firstValue, z.string()).optional(),
    body: z.preprocess(firstValue, z.string()).optional(),
    audienceType: z.preprocess(firstValue, z.string()).optional(),
    deliveryType: z.preprocess(firstValue, z.enum(['app', 'email', 'both'])).optional(),
    selectedUserIds: z.preprocess(firstValue, z.string()).optional(),
    communityId: z.preprocess(firstValue, z.string()).optional(),
    externalEmails: z.preprocess(firstValue, z.string()).optional(),
    scheduleDate: z.preprocess(firstValue, z.string()).optional(),
    scheduleTime: z.preprocess(firstValue, z.string()).optional(),
    url: z.preprocess(firstValue, z.string()).optional(),
    image: z.preprocess(firstValue, z.string()).optional(),
    actions: z.preprocess(firstValue, z.string()).optional(),
  })
  .strict();

export const schedulePushSchema = z
  .object({
    ...savePushDraftSchema.shape,
    scheduledAt: stringField('Scheduled time is required'),
    draftId: optionalStringField('Invalid draft id'),
  })
  .strict();

export const editSentPushSchema = z
  .object({
    title: stringField('Title is required'),
    body: stringField('Message is required'),
    image: z.preprocess(firstValue, z.string()).optional(),
    url: z.preprocess(firstValue, z.string()).optional(),
    actions: z.preprocess(firstValue, z.string()).optional(),
  })
  .strict();

export const sendCampaignBroadcastSchema = z
  .object({
    message: stringField('Campaign message is required'),
    audienceType: stringField('Audience type is required'),
    deliveryType: z.preprocess(firstValue, z.enum(['app', 'email', 'both'])).optional(),
    selectedUserIds: optionalStringField('Invalid selected user ids'),
    communityId: optionalStringField('Invalid community id'),
    externalEmails: optionalStringField('Invalid external email list'),
    scheduleDate: optionalStringField('Invalid schedule date'),
    scheduleTime: optionalStringField('Invalid schedule time'),
    url: optionalStringField('Invalid URL').refine(
      (val) => {
        if (!val) return true;
        try {
          new URL(val, 'https://example.com');
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Invalid URL' }
    ),
    image: optionalStringField('Invalid image URL').refine(
      (val) => {
        if (!val) return true;
        try {
          new URL(String(val), 'https://example.com');
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Invalid image URL' }
    ),
  })
  .strict();

export type RegisterWebPushTokenInput = z.infer<typeof registerWebPushTokenSchema>;
export type UnregisterWebPushTokenInput = z.infer<typeof unregisterWebPushTokenSchema>;
export type SendStaffWebPushInput = z.infer<typeof sendStaffWebPushSchema>;
