import { z } from 'zod';

const firstValue = (val: unknown) => (Array.isArray(val) ? val[0] : val);
const normalizedString = (val: unknown) => {
  const first = firstValue(val);
  if (typeof first !== 'string') return first;
  const normalized = first.trim().toLowerCase();
  return normalized === 'pending_approval' ? 'pending' : normalized;
};
const parseBooleanFromFormData = (val: unknown) => {
  const first = firstValue(val);
  if (typeof first === 'boolean') return first;
  if (typeof first === 'number') return first === 1;
  if (typeof first === 'string') {
    const normalized = first.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  }
  return first;
};

const feedPostStatusEnum = z.enum(['pending', 'approved', 'rejected']);

export const createFeedPostSchema = z
  .object({
    title: z.preprocess(firstValue, z.string().min(1, 'Post title is required')),
    description: z.preprocess(firstValue, z.string().min(1, 'Post description is required')),
    status: z.preprocess(normalizedString, feedPostStatusEnum).optional().default('pending'),
    reported: z.preprocess(parseBooleanFromFormData, z.boolean()).optional().default(false),
    eventId: z.preprocess(firstValue, z.string()).optional(),
    eventTitle: z.preprocess(firstValue, z.string()).optional(),
    trackId: z.preprocess(firstValue, z.string()).optional(),
    trackTitle: z.preprocess(firstValue, z.string()).optional(),
    location: z.preprocess(firstValue, z.string()).optional(),
  })
  .strict();

/**
 * Author edits their own feed post. Status/reported are server-controlled, so
 * only content and tags are accepted. An optional new image arrives as a
 * multipart file.
 */
export const updateMyFeedPostSchema = z
  .object({
    title: z.preprocess(firstValue, z.string().trim().min(1, 'Post title is required')).optional(),
    description: z.preprocess(firstValue, z.string().trim().min(1, 'Post description is required')).optional(),
    eventId: z.preprocess(firstValue, z.string()).optional(),
    eventTitle: z.preprocess(firstValue, z.string()).optional(),
    trackId: z.preprocess(firstValue, z.string()).optional(),
    trackTitle: z.preprocess(firstValue, z.string()).optional(),
    location: z.preprocess(firstValue, z.string()).optional(),
  })
  .strict();

/**
 * Admin-created feed post. Admin posts skip the moderation queue: they are
 * published (`approved`) by default, or can be saved as `pending` drafts.
 * Media (image / video) arrives as multipart files, validated by
 * uploadFeedAdminMedia + the controller.
 */
export const createAdminFeedPostSchema = z
  .object({
    title: z.preprocess(
      firstValue,
      z.string().trim().min(1, 'Post title is required').max(150, 'Title must be 150 characters or fewer')
    ),
    description: z.preprocess(
      firstValue,
      z
        .string()
        .trim()
        .min(1, 'Post description is required')
        .max(2000, 'Description must be 2000 characters or fewer')
    ),
    status: z
      .preprocess(normalizedString, z.enum(['approved', 'pending']))
      .optional()
      .default('approved'),
  })
  .strict();

export const updateFeedPostModerationSchema = z
  .object({
    status: z.preprocess(normalizedString, feedPostStatusEnum).optional(),
    reported: z.preprocess(parseBooleanFromFormData, z.boolean()).optional(),
    reason: z.string().min(1, 'Rejection reason is required').optional(),
  })
  .refine((data) => data.status !== undefined || data.reported !== undefined, {
    message: 'Either "status" or "reported" must be provided',
  })
  .strict();

export const updateUserFeedPostBanSchema = z
  .object({
    banFeedPost: z.preprocess(parseBooleanFromFormData, z.boolean()),
  })
  .strict();

export const getFeedPostsQuerySchema = z.object({
  status: z.preprocess(normalizedString, feedPostStatusEnum).optional(),
  reported: z.preprocess(parseBooleanFromFormData, z.boolean()).optional(),
  q: z.string().optional(),
  page: z.preprocess(firstValue, z.string().regex(/^\d+$/).transform(Number)).optional().default(1),
  limit: z
    .preprocess(firstValue, z.string().regex(/^\d+$/).transform(Number))
    .optional()
    .default(10),
});

export const getPublicFeedQuerySchema = z.object({
  q: z.string().optional(),
  page: z.preprocess(firstValue, z.string().regex(/^\d+$/).transform(Number)).optional().default(1),
  limit: z
    .preprocess(firstValue, z.string().regex(/^\d+$/).transform(Number))
    .optional()
    .default(10),
});

export const createFeedCommentSchema = z
  .object({
    text: z.preprocess(firstValue, z.string().trim().min(1, 'Comment is required').max(1000)),
  })
  .strict();

export type CreateFeedPostInput = z.infer<typeof createFeedPostSchema>;
export type CreateAdminFeedPostInput = z.infer<typeof createAdminFeedPostSchema>;
export type CreateFeedCommentInput = z.infer<typeof createFeedCommentSchema>;
export type UpdateFeedPostModerationInput = z.infer<typeof updateFeedPostModerationSchema>;
export type GetFeedPostsQueryInput = z.infer<typeof getFeedPostsQuerySchema>;
export type GetPublicFeedQueryInput = z.infer<typeof getPublicFeedQuerySchema>;
export type UpdateUserFeedPostBanInput = z.infer<typeof updateUserFeedPostBanSchema>;
