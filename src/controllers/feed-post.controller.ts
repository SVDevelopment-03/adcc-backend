import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '@/middleware/auth.middleware';
import { sendSuccess } from '@/utils/response';
import { asyncHandler } from '@/utils/async-handler';
import { AppError } from '@/utils/app-error';
import { t } from '@/utils/i18n';
import { translateFieldsToArabic } from '@/services/translation.service';
import FeedPost from '@/models/feed-post.model';
import User from '@/models/user.model';
import feedStoreNotificationService from '@/services/feed-store-notification.service';
import { assertVideoContent, uploadImageBufferToS3 } from '@/services/s3-upload.service';
import { notifyAdminFeedPostPending } from '@/services/admin-notification.service';
import { escapeRegex } from '@/utils/regex.util';

const getLang = (req: Request) => (((req as any).lang || 'en') as string) ?? 'en';

const getParamString = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

const ensureObjectId = (id: string | string[] | undefined, message: string) => {
  const raw = getParamString(id) || '';
  if (!mongoose.Types.ObjectId.isValid(raw)) {
    throw new AppError(message, 400);
  }
  return new mongoose.Types.ObjectId(raw);
};

const attachOptionalImage = async (
  req: AuthRequest,
  data: Record<string, any>,
  folderKey: string
) => {
  const fileFromSingle = (req as any).file as Express.Multer.File | undefined;
  const filesFromAny = (req as any).files as
    | Express.Multer.File[]
    | Record<string, Express.Multer.File[]>
    | undefined;

  const fileFromAnyKey =
    fileFromSingle ||
    (Array.isArray(filesFromAny)
      ? filesFromAny.find((f) => Boolean(f))
      : filesFromAny
        ? Object.values(filesFromAny)
            .flat()
            .find((f) => Boolean(f))
        : undefined);

  if (!fileFromAnyKey) {
    return data;
  }

  const upload = await uploadImageBufferToS3(
    fileFromAnyKey.buffer,
    fileFromAnyKey.mimetype,
    fileFromAnyKey.originalname,
    folderKey
  );
  data.image = upload.url;
  return data;
};

const feedPostSelect = 'fullName profileImage banFeedPost';

const mapFeedPostForClient = (post: any, currentUserId?: string) => {
  const likes = Array.isArray(post.likes) ? post.likes : [];
  const comments = Array.isArray(post.comments) ? post.comments : [];
  const currentUserIdString = currentUserId ? String(currentUserId) : '';
  const mappedComments = comments.map((comment: any) => {
    const commentUserId = String(comment.user?._id ?? comment.user ?? '');
    return {
      ...comment,
      canDeleteByMe: Boolean(currentUserIdString && commentUserId === currentUserIdString),
    };
  });

  return {
    ...post,
    comments: mappedComments,
    likesCount: likes.length,
    commentsCount: comments.length,
    likedByMe: currentUserIdString
      ? likes.some((like: any) => String(like?._id ?? like) === currentUserIdString)
      : false,
  };
};

const mapAndTranslateFeedPostForClient = async (post: any, currentUserId: string | undefined, lang: string) => {
  const mapped = mapFeedPostForClient(post, currentUserId);

  if (String(lang).toLowerCase() !== 'ar') return mapped;

  const fieldsToTranslate: Record<string, string | null | undefined> = {
    title: mapped.title,
    description: mapped.description,
    eventTitle: mapped.eventTitle,
    trackTitle: mapped.trackTitle,
    location: mapped.location,
  };

  // Include comments text by index so translations can be mapped back.
  const comments = Array.isArray(mapped.comments) ? mapped.comments : [];
  comments.forEach((c: any, idx: number) => {
    fieldsToTranslate[`comment_${idx}`] = String(c?.text ?? '');
  });

  try {
    const translated = await translateFieldsToArabic(fieldsToTranslate);

    if (translated) {
      if (translated.titleAr) mapped.titleAr = translated.titleAr;
      if (translated.descriptionAr) mapped.descriptionAr = translated.descriptionAr;
      if (translated.eventTitleAr) mapped.eventTitleAr = translated.eventTitleAr;
      if (translated.trackTitleAr) mapped.trackTitleAr = translated.trackTitleAr;
      if (translated.locationAr) mapped.locationAr = translated.locationAr;

      comments.forEach((c: any, idx: number) => {
        const key = `comment_${idx}Ar`;
        if (translated[key]) c.textAr = translated[key];
      });
    }
  } catch (err) {
    // Best-effort: don't fail the whole request on translation errors.
    console.error('[feed-post] translation error', err);
  }

  return mapped;
};

/**
 * Create feed post (user submits to moderation queue)
 * POST /v1/feed-posts
 */
export const createFeedPost = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const userId = req.user?.id;

  if (!userId) {
    throw new AppError(t(lang, 'auth.unauthorized'), 401);
  }

  const user = await User.findById(userId).select('banFeedPost').lean();
  if (!user) {
    throw new AppError(t(lang, 'user.not_found'), 404);
  }
  if (user.banFeedPost) {
    throw new AppError(t(lang, 'feedPost.user_banned'), 403);
  }

  const data: Record<string, any> = {
    ...req.body,
    createdBy: userId,
  };

  // Users submit into moderation regardless of any client-provided status.
  data.status = 'pending';
  data.reported = false;

  await attachOptionalImage(req, data, 'feed-posts');

  const created = await FeedPost.create(data);
  const populated = await FeedPost.findById(created._id)
    .populate('createdBy', 'fullName profileImage')
    .lean();

  const author = populated?.createdBy as { fullName?: string } | undefined;
  void notifyAdminFeedPostPending({
    postTitle: created.title,
    postId: created._id.toString(),
    authorName: author?.fullName?.trim() || 'Member',
  });

  sendSuccess(res, populated, t(lang, 'feedPost.created'), 201);
});

/**
 * Author edits their own feed post.
 * PUT /v1/feed/:id
 *
 * Edited content goes back into the moderation queue (status -> pending) so an
 * approved post can't be changed to unreviewed content.
 */
export const updateMyFeedPost = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const userId = req.user?.id;

  if (!userId || req.user?.isGuest) {
    throw new AppError(t(lang, 'auth.unauthorized'), 401);
  }

  const postId = ensureObjectId(req.params.id, 'Invalid post ID');
  const post = await FeedPost.findById(postId).select('createdBy title');
  if (!post) {
    throw new AppError(t(lang, 'feedPost.not_found'), 404);
  }
  if (String(post.createdBy) !== String(userId)) {
    throw new AppError('You can edit only your own posts', 403);
  }

  const user = await User.findById(userId).select('banFeedPost').lean();
  if (user?.banFeedPost) {
    throw new AppError(t(lang, 'feedPost.user_banned'), 403);
  }

  const allowedFields = [
    'title',
    'description',
    'eventId',
    'eventTitle',
    'trackId',
    'trackTitle',
    'location',
  ] as const;
  const updates: Record<string, any> = {};
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) updates[field] = req.body[field];
  }

  await attachOptionalImage(req, updates, 'feed-posts');

  if (Object.keys(updates).length === 0) {
    throw new AppError('Nothing to update', 400);
  }

  updates.status = 'pending';
  updates.reported = false;

  const updated = await FeedPost.findByIdAndUpdate(postId, { $set: updates }, {
    new: true,
    runValidators: true,
  })
    .populate('createdBy', 'fullName profileImage')
    .populate('comments.user', 'fullName profileImage')
    .lean();

  const author = updated?.createdBy as { fullName?: string } | undefined;
  void notifyAdminFeedPostPending({
    postTitle: updated?.title || post.title,
    postId: String(postId),
    authorName: author?.fullName?.trim() || 'Member',
  });

  const mapped = await mapAndTranslateFeedPostForClient(updated, userId, lang);
  sendSuccess(res, mapped, t(lang, 'feedPost.updated'));
});

/**
 * Admin creates a feed post (e.g. for the home page "Voices from the
 * Community" section). Skips the moderation queue: published immediately
 * unless saved as `pending`. Accepts an optional `image` and/or `video`
 * (already type/size-checked by uploadFeedAdminMedia).
 * POST /v1/feed-posts/admin
 */
export const createFeedPostAsAdmin = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const userId = req.user?.id;

  if (!userId) {
    throw new AppError(t(lang, 'auth.unauthorized'), 401);
  }

  const files = ((req as any).files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
  const imageFile = files.image?.[0];
  const videoFile = files.video?.[0];

  // Content checks before anything reaches S3, so a bad video doesn't leave
  // an orphaned image behind (and vice versa).
  if (videoFile) assertVideoContent(videoFile.buffer, videoFile.mimetype);

  const data: Record<string, any> = {
    title: req.body.title,
    description: req.body.description,
    status: req.body.status ?? 'approved',
    reported: false,
    createdBy: userId,
  };

  if (imageFile) {
    // uploadImageBufferToS3 runs assertImageContent itself.
    const upload = await uploadImageBufferToS3(
      imageFile.buffer,
      imageFile.mimetype,
      imageFile.originalname,
      'feed-posts',
      userId
    );
    data.image = upload.url;
  }

  if (videoFile) {
    const upload = await uploadImageBufferToS3(
      videoFile.buffer,
      videoFile.mimetype,
      videoFile.originalname,
      'feed-posts',
      userId
    );
    data.video = upload.url;
  }

  const created = await FeedPost.create(data);
  const populated = await FeedPost.findById(created._id)
    .populate('createdBy', feedPostSelect)
    .lean();

  sendSuccess(res, populated, t(lang, 'feedPost.created'), 201);
});

/**
 * Public approved feed for mobile and guests.
 * GET /v1/feed
 */
export const getPublicFeedPosts = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { q, page, limit } = req.query as any;

  const filter: any = { status: 'approved' };

  if (q) {
    const qStr = String(q);
    filter.$or = [
      { title: { $regex: escapeRegex(qStr), $options: 'i' } },
      { description: { $regex: escapeRegex(qStr), $options: 'i' } },
    ];
  }

  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 10));
  const skip = (pageNum - 1) * limitNum;

  const [posts, total] = await Promise.all([
    FeedPost.find(filter)
      .populate('createdBy', feedPostSelect)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    FeedPost.countDocuments(filter),
  ]);

  const mappedPosts = await Promise.all(
    posts.map((post) => mapAndTranslateFeedPostForClient(post, req.user?.isGuest ? undefined : req.user?.id, lang))
  );

  sendSuccess(
    res,
    {
      posts: mappedPosts,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum) || 1,
      },
    },
    t(lang, 'feedPost.list')
  );
});

/**
 * Current user's feed posts, including pending moderation items.
 * GET /v1/feed/my-posts
 */
export const getMyFeedPosts = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const userId = req.user?.id;

  if (!userId || req.user?.isGuest) {
    throw new AppError(t(lang, 'auth.unauthorized'), 401);
  }

  const { page, limit } = req.query as any;
  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 10));
  const skip = (pageNum - 1) * limitNum;

  const [posts, total] = await Promise.all([
    FeedPost.find({ createdBy: userId })
      .populate('createdBy', feedPostSelect)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    FeedPost.countDocuments({ createdBy: userId }),
  ]);

  const mappedPosts = await Promise.all(posts.map((post) => mapAndTranslateFeedPostForClient(post, userId, lang)));

  sendSuccess(
    res,
    {
      posts: mappedPosts,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum) || 1,
      },
    },
    t(lang, 'feedPost.list')
  );
});

/**
 * Get feed posts with filtering for moderation tabs.
 * GET /v1/feed-posts?status=pending|approved&reported=true|false
 */
export const getFeedPosts = asyncHandler(async (req: Request, res: Response) => {
  const lang = getLang(req);
  const { status, reported, q, page, limit } = req.query as any;

  const filter: any = {};
  if (status) filter.status = status;
  if (reported !== undefined) filter.reported = reported;

  if (q) {
    const qStr = String(q);
    filter.$or = [
      { title: { $regex: escapeRegex(qStr), $options: 'i' } },
      { description: { $regex: escapeRegex(qStr), $options: 'i' } },
    ];
  }

  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 10));
  const skip = (pageNum - 1) * limitNum;

  const [posts, total] = await Promise.all([
    FeedPost.find(filter)
      .populate('createdBy', feedPostSelect)
      // Commenter names/avatars for the admin moderation comment list
      .populate('comments.user', 'fullName profileImage')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    FeedPost.countDocuments(filter),
  ]);

  const mappedPosts = await Promise.all(posts.map((post) => mapAndTranslateFeedPostForClient(post, undefined, lang)));

  sendSuccess(
    res,
    {
      posts: mappedPosts,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum) || 1,
      },
    },
    t(lang, 'feedPost.list')
  );
});

/**
 * Get feed post by ID
 * GET /v1/feed-posts/:id
 */
export const getFeedPostById = asyncHandler(async (req: Request, res: Response) => {
  const lang = getLang(req);
  const { id } = req.params;

  const post = await FeedPost.findOne({ _id: ensureObjectId(id, 'Invalid post ID') })
    .populate('createdBy', 'fullName profileImage')
    .lean();

  if (!post) {
    throw new AppError(t(lang, 'feedPost.not_found'), 404);
  }

  const mapped = await mapAndTranslateFeedPostForClient(post, (req as AuthRequest).user?.id, lang);
  sendSuccess(res, mapped, t(lang, 'feedPost.retrieved'));
});

/**
 * Public approved feed detail.
 * GET /v1/feed/:id
 */
export const getPublicFeedPostById = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { id } = req.params;

  const post = await FeedPost.findOne({
    _id: ensureObjectId(id, 'Invalid post ID'),
    status: 'approved',
  })
    .populate('createdBy', 'fullName profileImage')
    .populate('comments.user', 'fullName profileImage')
    .lean();

  if (!post) {
    throw new AppError(t(lang, 'feedPost.not_found'), 404);
  }

  const mapped = await mapAndTranslateFeedPostForClient(post, req.user?.isGuest ? undefined : req.user?.id, lang);
  sendSuccess(res, mapped, t(lang, 'feedPost.retrieved'));
});

/**
 * Toggle like on a feed post.
 * POST /v1/feed/:id/like
 */
export const likeFeedPost = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { id } = req.params;
  const userId = req.user?.id;

  if (!userId || req.user?.isGuest) {
    throw new AppError(t(lang, 'auth.unauthorized'), 401);
  }

  const postId = ensureObjectId(id, 'Invalid post ID');
  const post = await FeedPost.findOne({ _id: postId, status: 'approved' }).select('likes');

  if (!post) {
    throw new AppError(t(lang, 'feedPost.not_found'), 404);
  }

  const userObjectId = new mongoose.Types.ObjectId(userId);
  const liked = (post.likes || []).some((like) => like.toString() === userObjectId.toString());

  const updated = await FeedPost.findByIdAndUpdate(
    postId,
    liked ? { $pull: { likes: userObjectId } } : { $addToSet: { likes: userObjectId } },
    { new: true }
  )
    .populate('createdBy', 'fullName profileImage')
    .lean();

  if (updated && !liked) {
    const authorRef = updated.createdBy as any;
    const authorId = authorRef?._id ? String(authorRef._id) : String(authorRef || '');
    if (authorId) {
      void feedStoreNotificationService.notifyFeedPostLiked({
        postId: String(postId),
        likerId: userId,
        authorId,
      });
    }
  }

  const mappedUpdated = await mapAndTranslateFeedPostForClient(updated, userId, lang);
  sendSuccess(res, mappedUpdated, t(lang, 'feedPost.updated'));
});

/**
 * Add a comment on an approved feed post.
 * POST /v1/feed/:id/comments
 */
export const addFeedComment = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { id } = req.params;
  const userId = req.user?.id;

  if (!userId || req.user?.isGuest) {
    throw new AppError(t(lang, 'auth.unauthorized'), 401);
  }

  const postId = ensureObjectId(id, 'Invalid post ID');
  const post = await FeedPost.findOneAndUpdate(
    { _id: postId, status: 'approved' },
    {
      $push: {
        comments: {
          user: new mongoose.Types.ObjectId(userId),
          text: String(req.body.text).trim(),
        },
      },
    },
    { new: true, runValidators: true }
  )
    .populate('createdBy', 'fullName profileImage')
    .populate('comments.user', 'fullName profileImage')
    .lean();

  if (!post) {
    throw new AppError(t(lang, 'feedPost.not_found'), 404);
  }

  const mappedPost = await mapAndTranslateFeedPostForClient(post, userId, lang);
  sendSuccess(res, mappedPost, t(lang, 'feedPost.updated'), 201);
});

/**
 * Delete user's own comment from a feed post.
 * DELETE /v1/feed/:id/comments/:commentId
 */
export const deleteFeedComment = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { id, commentId } = req.params;
  const userId = req.user?.id;

  if (!userId || req.user?.isGuest) {
    throw new AppError(t(lang, 'auth.unauthorized'), 401);
  }

  const postId = ensureObjectId(id, 'Invalid post ID');
  const parsedCommentId = ensureObjectId(commentId, 'Invalid comment ID');
  const post = await FeedPost.findOne({ _id: postId, status: 'approved' }).select('comments');

  if (!post) {
    throw new AppError(t(lang, 'feedPost.not_found'), 404);
  }

  const comment = (post.comments as any).id(parsedCommentId);
  if (!comment) {
    throw new AppError('Comment not found', 404);
  }

  if (String(comment.user) !== String(userId)) {
    throw new AppError('You can delete only your own comments', 403);
  }

  const updated = await FeedPost.findByIdAndUpdate(
    postId,
    { $pull: { comments: { _id: parsedCommentId } } },
    { new: true }
  )
    .populate('createdBy', 'fullName profileImage')
    .populate('comments.user', 'fullName profileImage')
    .lean();

  const mappedPost = await mapAndTranslateFeedPostForClient(updated, userId, lang);
  sendSuccess(res, mappedPost, t(lang, 'feedPost.updated'));
});

/**
 * Admin moderation endpoint (change status and/or mark as reported)
 * PATCH /v1/feed-posts/:id/moderation
 *
 * - if `reported=true`, the `reported` field becomes true
 * - if `status` is provided, `status` is updated
 */
export const updateFeedPostModeration = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { id } = req.params;

  const updates: Record<string, any> = {};
  if (req.body.status !== undefined) updates.status = req.body.status;
  if (req.body.reported !== undefined) updates.reported = req.body.reported;
  if (req.body.status === 'approved') {
    updates.rejectedReason = undefined;
  }
  if (req.body.status === 'rejected') {
    const rejectionReason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (rejectionReason) {
      updates.rejectedReason = rejectionReason;
    }
  }

  if (Object.keys(updates).length === 0) {
    throw new AppError('Either "status" or "reported" must be provided', 400);
  }

  const updated = await FeedPost.findOneAndUpdate(
    { _id: ensureObjectId(id, 'Invalid post ID') },
    updates,
    { new: true, runValidators: true }
  )
    .populate('createdBy', 'fullName profileImage')
    .lean();

  if (!updated) {
    throw new AppError(t(lang, 'feedPost.not_found'), 404);
  }

  try {
    const newStatus = String((updates.status as string) || updated.status || '').toLowerCase();
    const authorRef = updated.createdBy as any;
    const authorId = authorRef?._id ? String(authorRef._id) : String(authorRef || '');

    if (newStatus === 'approved') {
      void feedStoreNotificationService.notifyFeedPostApproved(String(updated._id));
    }

    if (newStatus === 'rejected' && authorId) {
      const reason = typeof req.body.reason === 'string' ? req.body.reason : undefined;
      void feedStoreNotificationService.notifyFeedPostRejected(String(updated._id), reason);
    }
  } catch (err) {
    console.error('[feed-post] moderation notification failed', err);
  }

  // For moderation responses, provide translated fields when requested.
  try {
    const mapped = await mapAndTranslateFeedPostForClient(updated, undefined, lang);
    sendSuccess(res, mapped, t(lang, 'feedPost.updated'));
  } catch (err) {
    sendSuccess(res, updated, t(lang, 'feedPost.updated'));
  }
});

/**
 * Admin endpoint to ban/unban user from creating feed posts.
 * PATCH /v1/feed-posts/moderation/users/:userId/ban-feed-post
 */
export const updateUserFeedPostBan = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { userId } = req.params;
  const parsedUserId = ensureObjectId(userId, 'Invalid user ID');
  const { banFeedPost } = req.body as { banFeedPost: boolean };

  const user = await User.findByIdAndUpdate(
    parsedUserId,
    { banFeedPost },
    { new: true, runValidators: true }
  )
    .select('fullName email phone role banFeedPost')
    .lean();

  if (!user) {
    throw new AppError(t(lang, 'user.not_found'), 404);
  }

  sendSuccess(res, user, t(lang, 'feedPost.user_ban_updated'));
});

/**
 * Admin delete of any comment on a feed post, regardless of who wrote it or
 * the post's moderation status.
 * DELETE /v1/feed-posts/:id/comments/:commentId
 */
export const deleteFeedCommentAsAdmin = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { id, commentId } = req.params;

  const postId = ensureObjectId(id, 'Invalid post ID');
  const parsedCommentId = ensureObjectId(commentId, 'Invalid comment ID');

  const updated = await FeedPost.findOneAndUpdate(
    { _id: postId, 'comments._id': parsedCommentId },
    { $pull: { comments: { _id: parsedCommentId } } },
    { new: true }
  )
    .populate('createdBy', feedPostSelect)
    .populate('comments.user', 'fullName profileImage')
    .lean();

  if (!updated) {
    const postExists = await FeedPost.exists({ _id: postId });
    throw new AppError(postExists ? 'Comment not found' : t(lang, 'feedPost.not_found'), 404);
  }

  const mappedPost = await mapAndTranslateFeedPostForClient(updated, req.user?.id, lang);
  sendSuccess(res, mappedPost, 'Comment deleted successfully');
});

/**
 * Admin hard-delete a feed post.
 * DELETE /v1/feed-posts/:id
 */
export const deleteFeedPost = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = getLang(req);
  const { id } = req.params;

  const deleted = await FeedPost.findByIdAndDelete(
    ensureObjectId(id, 'Invalid post ID')
  );

  if (!deleted) {
    throw new AppError(t(lang, 'feedPost.not_found'), 404);
  }

  sendSuccess(res, { id }, 'Feed post deleted successfully');
});
