import dayjs from 'dayjs';
import { Request, Response } from 'express';
import { t } from "@/utils/i18n";
import Event from '@/models/event.model';
import Track from '@/models/track.model';
import Community from '@models/community.model';
import { sendSuccess } from '@/utils/response';
import { asyncHandler } from '@/utils/async-handler';
import { AppError } from '@/utils/app-error';
import { idOrSlugFilter } from '@/utils/slug';
import { AuthRequest } from '@/middleware/auth.middleware';
import mongoose from 'mongoose';
import { SupportedLanguage } from '@/utils/localization';
import { localizeTrack } from '@/utils/track-payload';
import { localizeEventPayload } from '@/utils/event-payload';
import { attachParticipantCounts } from '@/services/event-participants.service';
import { uploadImageBufferToS3 } from '@/services/s3-upload.service';
import { recordAuditLog, diffChanges } from '@/services/audit-log.service';
import { isStaffRequest, hasUnverifiedToken } from '@/utils/staff-request';
import { ONLY_TRASHED, moveToTrash, restoreFromTrash, deleteFromTrash } from '@/utils/soft-delete';
import {
  getCachedLookupMap,
  warmLookupCache,
  LOOKUP_TYPE_TRACK_FACILITY,
} from '@/services/lookup.service';

// Fields compared before/after an edit to describe "what was changed" in the audit log.
const TRACK_AUDIT_FIELDS = [
  'title', 'titleAr', 'description', 'descriptionAr', 'image', 'coverImage', 'city', 'area',
  'country', 'address', 'zipcode', 'latitude', 'longitude', 'distance', 'elevation', 'trackType',
  'avgtime', 'pace', 'estimatedTime', 'facilities', 'status', 'surfaceType', 'safetyNotes',
  'helmetRequired', 'nightRidingAllowed', 'visibility', 'difficulty', 'category',
  'displayPriority', 'loopOptions', 'galleryImages',
];

const getTrackIdParam = (req: Request): string =>
  Array.isArray(req.params.trackId) ? req.params.trackId[0] : req.params.trackId;

/** Shared by archive/disable/enable: sets the status and records the change in the audit log. */
const setTrackStatus = async (req: AuthRequest, status: string, lang: SupportedLanguage) => {
  const trackId = getTrackIdParam(req);
  const previous = await Track.findById(trackId).select('status').lean();
  const track = await Track.findByIdAndUpdate(trackId, { status }, { new: true });

  if (!track) {
    throw new AppError(t(lang, "track.not_found"), 404);
  }

  void recordAuditLog({
    req,
    action: 'track.status.update',
    targetType: 'Track',
    targetId: String(track._id),
    targetLabel: track.title,
    metadata: { from: previous?.status, to: status },
  });

  return track;
};

/**
 * Maps incoming facilities to their canonical lookup `value` and removes
 * duplicates. Clients may send back the localized labels they were given
 * ("Restrooms", "دورات المياه") instead of the stored value ("restrooms"),
 * which previously caused the same facility to be saved several times.
 */
const normalizeFacilitiesInput = async (value: unknown): Promise<string[] | undefined> => {
  if (!Array.isArray(value)) return undefined;
  await warmLookupCache(LOOKUP_TYPE_TRACK_FACILITY);
  const lookup = getCachedLookupMap(LOOKUP_TYPE_TRACK_FACILITY);
  const byKey = new Map<string, string>();
  for (const [stored, entry] of Object.entries(lookup)) {
    byKey.set(stored.trim().toLowerCase(), stored);
    if (entry.label) byKey.set(entry.label.trim().toLowerCase(), stored);
    if (entry.labelAr) byKey.set(entry.labelAr.trim().toLowerCase(), stored);
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const key = raw.trim().toLowerCase();
    const canonical = byKey.get(key) ?? raw.trim();
    const dedupeKey = canonical.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(canonical);
  }
  return result;
};

const normalizeGalleryImagesInput = (value: unknown): string[] => {
  if (!value) return [];

  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];

    // support form-data where array comes as JSON string
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean);
        }
      } catch {
        return [];
      }
    }

    return [trimmed];
  }

  return [];
};

const attachTrackImages = async (req: AuthRequest, data: Record<string, any>) => {
  const files = req.files as {
    [fieldname: string]: Express.Multer.File[];
  } | undefined;

  if (!files) return data;

  if (files.image?.length) {
    const uploadResult = await uploadImageBufferToS3(
      files.image[0].buffer,
      files.image[0].mimetype,
      files.image[0].originalname,
      'tracks'
    );
    data.image = uploadResult.url;
  }

  if (files.coverImage?.length) {
    const uploadResult = await uploadImageBufferToS3(
      files.coverImage[0].buffer,
      files.coverImage[0].mimetype,
      files.coverImage[0].originalname,
      'tracks'
    );
    data.coverImage = uploadResult.url;
  }

  if (files.galleryImages?.length) {
    const uploadedGallery = await Promise.all(
      files.galleryImages.map(async (file) => {
        const uploaded = await uploadImageBufferToS3(
          file.buffer,
          file.mimetype,
          file.originalname,
          'tracks-galleries'
        );
        return uploaded.url;
      })
    );
    data.galleryImages = [...(data.galleryImages || []), ...uploadedGallery];
  }

  return data;
};

/**
 * Create new event
 * POST /v1/events
 * Admin only
 */
export const createTrack = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = ((req as any).lang || 'en') as SupportedLanguage;
  const userId = req.user?.id;
  // console.log(userId);
    if (!userId) {
    throw new AppError(t(lang, "auth.unauthorized"), 401);
    }
    const teackData = {
    ...req.body,
    titleAr: req.body.titleAr || req.body.title,
    descriptionAr: req.body.descriptionAr || req.body.description,
    teackData: req.body.teackData ? new Date(req.body.teackData) : undefined,
    createdBy: userId,
    };
    const createFacilities = await normalizeFacilitiesInput(teackData.facilities);
    if (createFacilities) teackData.facilities = createFacilities;
    await attachTrackImages(req, teackData);
    const bodyGalleryImages = normalizeGalleryImagesInput((req.body as any).galleryImages);
    const mergedGalleryImages = [...(teackData.galleryImages || []), ...bodyGalleryImages];
    if (mergedGalleryImages.length > 0) {
      teackData.galleryImages = mergedGalleryImages;
    }
    const event = await Track.create(teackData);
    void recordAuditLog({
      req,
      action: 'track.create',
      targetType: 'Track',
      targetId: String(event._id),
      targetLabel: event.title,
      metadata: { status: event.status },
    });
    sendSuccess(res, localizeTrack(event.toObject(), lang), t(lang, "track.created"), 201);
});

/**
 * Get all events
 * GET /v1/events
 * Public - with optional filters
 * */
    export const getAllTracks = asyncHandler(async (req: Request, res: Response) => {
      const lang = ((req as any).lang || 'en') as SupportedLanguage;
    const { status, city, type, difficulty, visibility, publicOnly, search, page = 1, limit = 10 } = req.query;
    
    const query: any = {};
    // "trash" is not a stored status: it lists soft-deleted tracks (dashboard staff only).
    if (status === 'trash') {
      if (hasUnverifiedToken(req)) {
        throw new AppError(t(lang, 'auth.unauthorized'), 401);
      }
      if (await isStaffRequest(req)) {
        Object.assign(query, ONLY_TRASHED);
      } else {
        query._id = { $in: [] };
      }
    } else if (status) query.status = status;
    if (city) query.city = city;
    if (type && ['circuit', 'road', 'costal', 'coastal', 'desert', 'urban', 'loop', 'mixed', 'out-and-back', 'point-to-point'].includes(type as string)) {
      query.trackType = type === 'coastal' ? 'costal' : type;
    }
    if (difficulty) query.difficulty = difficulty;
    if (visibility) query.visibility = visibility;
    if (publicOnly === 'true') {
      query.status = { $nin: ['archived', 'disabled'] };
      query.visibility = { $ne: 'private' };
    }
    if (search && typeof search === 'string') {
      const searchRegex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { title: searchRegex },
        { titleAr: searchRegex },
        { description: searchRegex },
        { slug: searchRegex },
      ];
    }
    // Pagination
    const pageNum = Number(page);
    const limitNum = Number(limit);
    const skip = (pageNum - 1) * limitNum;
    
    const tracks = await Track.find(query)
    .populate('createdBy', 'fullName email')
    .sort({ displayPriority: -1, createdAt: -1 })
    .skip(skip)
    .limit(limitNum);
    const localizedTracks = tracks.map((track) => localizeTrack(track.toObject(), lang));

    const trackIds = tracks.map((track) => track._id).filter(Boolean);
    const trackIdStrings = trackIds.map((id) => id.toString());

    const [eventCounts, communityCounts] = await Promise.all([
      Event.aggregate([
        {
          $match: {
            $or: [
              { trackId: { $in: trackIds } },
              { trackId: { $in: trackIdStrings } },
              { trackId: { $elemMatch: { $in: trackIds } } },
              { trackId: { $elemMatch: { $in: trackIdStrings } } },
            ],
          },
        },
        {
          $project: {
            trackIdStr: {
              $toString: {
                $cond: [
                  { $isArray: '$trackId' },
                  { $arrayElemAt: ['$trackId', 0] },
                  '$trackId',
                ],
              },
            },
          },
        },
        { $group: { _id: '$trackIdStr', count: { $sum: 1 } } },
      ]),
      Community.aggregate([
        {
          $match: {
            $or: [
              { trackId: { $in: trackIds } },
              { trackId: { $in: trackIdStrings } },
              { trackIds: { $in: trackIds } },
              { trackIds: { $in: trackIdStrings } },
            ],
          },
        },
        {
          $project: {
            mergedRefs: {
              $concatArrays: [
                {
                  $cond: [
                    { $isArray: '$trackId' },
                    { $ifNull: ['$trackId', []] },
                    { $cond: [{ $ifNull: ['$trackId', false] }, ['$trackId'], []] },
                  ],
                },
                { $ifNull: ['$trackIds', []] },
              ],
            },
          },
        },
        { $unwind: '$mergedRefs' },
        {
          $match: {
            mergedRefs: {
              $in: [...trackIds, ...trackIdStrings],
            },
          },
        },
        { $group: { _id: { $toString: '$mergedRefs' }, count: { $sum: 1 } } },
      ]),
    ]);

    const eventCountMap = new Map<string, number>();
    for (const item of eventCounts) {
      if (item?._id) eventCountMap.set(String(item._id), item.count ?? 0);
    }

    const communityCountMap = new Map<string, number>();
    for (const item of communityCounts) {
      if (item?._id) communityCountMap.set(String(item._id), item.count ?? 0);
    }

    const tracksWithCounts = localizedTracks.map((track, index) => {
      const id = trackIdStrings[index];
      return {
        ...track,
        eventCount: eventCountMap.get(id) ?? 0,
        communityCount: communityCountMap.get(id) ?? 0,
      };
    });

    // Get total count
    const total = await Track.countDocuments(query);
    sendSuccess(
      res,
      {
        tracks: tracksWithCounts,
        total,
        page: pageNum,
        limit: limitNum,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          pages: Math.ceil(total / limitNum) || 1,
        },
      },
      t(lang, "track.allTracks"),
      200
    );
});

/**
 * Get track by ID
 * GET /v1/tracks/:trackId
 * Public – guest-accessible.
 */
export const getTrackById = asyncHandler(async (req: Request, res: Response) => {
    const lang = ((req as any).lang || 'en') as SupportedLanguage;

    const trackId = Array.isArray(req.params.trackId)
    ? req.params.trackId[0]
    : req.params.trackId;

    const track = await Track.findOne(idOrSlugFilter(trackId));
    if (!track) {
        throw new AppError(t(lang, "track.not_found"), 404);
    }
    return sendSuccess(res, localizeTrack(track.toObject(), lang), t(lang, "track.trackDetails"), 201);
});

/**
 * Get events for a track
 * GET /v1/tracks/:trackId/events
 * Public – guest-accessible.
 * Optional query params:
 * - page, limit
 */
export const getTrackEvents = asyncHandler(async (req: Request, res: Response) => {
  const lang = ((req as any).lang || 'en') as SupportedLanguage;
  const trackIdParam = Array.isArray(req.params.trackId)
    ? req.params.trackId[0]
    : req.params.trackId;

  // Public track detail pages link here using the track's slug, not just its
  // Mongo _id — resolve either the same way getTrackById does.
  const track = await Track.findOne(idOrSlugFilter(trackIdParam)).select('_id');
  if (!track) {
    throw new AppError(t(lang, "track.not_found"), 404);
  }
  const trackObjectId = track._id;

  const { page = 1, limit = 10 } = req.query;

  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 10));
  const skip = (pageNum - 1) * limitNum;

  const filter: Record<string, any> = {
    trackId: {
      $in: [trackObjectId, String(trackObjectId)],
    },
  };

  filter.status = {$nin: ['Completed', 'Closed', 'Draft', 'Disabled', 'Archived']} 
  // Upcoming only: an event whose date has passed is over even if its status was never updated
  filter.eventDate = { $gte: dayjs().startOf('day').toDate() };
  const eventsQuery = Event.find(filter)
    .populate('createdBy', 'fullName email')
    .populate('communityId', 'title titleAr')
    .populate('trackId', 'title titleAr')
    .sort({ eventDate: 1, createdAt: -1 })
    .skip(skip)
    .limit(limitNum)
    .lean();

  const [events, total] = await Promise.all([
    eventsQuery,
    Event.countDocuments(filter),
  ]);

  // Participant counts (website shows only registration-form sign-ups)
  const localizedEvents = await attachParticipantCounts(
    events.map((event) => localizeEventPayload(event as Record<string, any>, lang))
  );

  sendSuccess(
    res,
    {
      events: localizedEvents,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    },
    t(lang, "event.allEvents"),
    200
  );
});

/**
 * Update track
 * PATCH /v1/tracks/:id
 * Admin only
 * */
export const updateTrack = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = ((req as any).lang || 'en') as SupportedLanguage;
  const trackId = Array.isArray(req.params.trackId)
    ? req.params.trackId[0]
    : req.params.trackId;
    
    if (req.body.title && !req.body.titleAr) {
      req.body.titleAr = req.body.title;
    }
    if (req.body.description && !req.body.descriptionAr) {
      req.body.descriptionAr = req.body.description;
    }

    const updateData = { ...req.body };
    const updateFacilities = await normalizeFacilitiesInput(updateData.facilities);
    if (updateFacilities) updateData.facilities = updateFacilities;
    await attachTrackImages(req, updateData);

    const previousTrack = await Track.findById(trackId).lean();
    const track = await Track.findByIdAndUpdate(trackId, updateData, { new: true });
    if (!track) {
         throw new AppError(t(lang, "track.not_found"), 404);
    }

    void recordAuditLog({
      req,
      action: 'track.update',
      targetType: 'Track',
      targetId: String(track._id),
      targetLabel: track.title,
      metadata: { changes: diffChanges(previousTrack, track.toObject(), TRACK_AUDIT_FIELDS) },
    });

    return sendSuccess(res, localizeTrack(track.toObject(), lang), t(lang, "track.updated"), 201);
});

/**
 * Delete track — moves it to the Trash (it can be restored or permanently deleted from there)
 * DELETE /v1/tracks/:trackId
 * Admin only
 * */
export const deleteTrack = asyncHandler(async (req: AuthRequest, res: Response) => {
    const lang = ((req as any).lang || 'en') as SupportedLanguage;
    const trackId = getTrackIdParam(req);

    const track = await moveToTrash(Track, trackId, req.user?.id);
    if (!track) {
            throw new AppError(t(lang, "track.not_found"), 404);
    }

    void recordAuditLog({
      req,
      action: 'track.delete',
      targetType: 'Track',
      targetId: trackId,
      targetLabel: track.title,
      metadata: { status: track.status },
    });

    return sendSuccess(res, null, t(lang, "track.deleted"), 201);
});

/**
 * Restore track from the Trash
 * PATCH /v1/tracks/:trackId/restore
 * Admin only
 * */
export const restoreTrack = asyncHandler(async (req: AuthRequest, res: Response) => {
    const lang = ((req as any).lang || 'en') as SupportedLanguage;
    const trackId = getTrackIdParam(req);

    const track = await restoreFromTrash(Track, trackId);
    if (!track) {
            throw new AppError(t(lang, "track.not_found"), 404);
    }

    void recordAuditLog({
      req,
      action: 'track.restore',
      targetType: 'Track',
      targetId: trackId,
      targetLabel: track.title,
      metadata: { status: track.status },
    });

    return sendSuccess(res, localizeTrack(track.toObject(), lang), 'Track restored successfully', 200);
});

/**
 * Permanently delete a track that is in the Trash
 * DELETE /v1/tracks/:trackId/permanent
 * Admin only
 * */
export const permanentlyDeleteTrack = asyncHandler(async (req: AuthRequest, res: Response) => {
    const lang = ((req as any).lang || 'en') as SupportedLanguage;
    const trackId = getTrackIdParam(req);

    const track = await deleteFromTrash(Track, trackId);
    if (!track) {
            throw new AppError(t(lang, "track.not_found"), 404);
    }

    void recordAuditLog({
      req,
      action: 'track.delete.permanent',
      targetType: 'Track',
      targetId: trackId,
      targetLabel: track.title,
    });

    return sendSuccess(res, null, 'Track permanently deleted', 200);
});


/**
 * Disable track
 * Disable /v1/tracks/:id
 * Admin only
 * */
export const disableTrack = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const supportedLang = ((req as any).lang || 'en') as SupportedLanguage;
    const track = await setTrackStatus(req, 'disabled', supportedLang);

    return sendSuccess(res, localizeTrack(track.toObject(), supportedLang), t(supportedLang, "track.disabled"), 200);
  }
);

/**
 * Enable track
 * Enable /v1/tracks/:id
 * Admin only
 * */

export const enableTrack = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const lang = ((req as any).lang || 'en') as SupportedLanguage;
    // 'open' is the live status tracks are created with (there is no 'active' track status)
    const track = await setTrackStatus(req, 'open', lang);

    return sendSuccess(res, localizeTrack(track.toObject(), lang), t(lang, "track.enabled"), 200);
  }
);


/**
 * Get track-related event results
 * GET /v1/tracks/:trackId/events/results
 * Public – guest-accessible.
 */
export const getTrackResults = asyncHandler(async (req: Request, res: Response) => {
  const lang = ((req as any).lang || 'en') as SupportedLanguage;

  const trackIdParam = Array.isArray(req.params.trackId)
    ? req.params.trackId[0]
    : req.params.trackId;

    if (!mongoose.Types.ObjectId.isValid(trackIdParam)) {
        throw new AppError(t(lang, "track.not_found"), 400);
      }

  // The app lists these as "Upcoming events on this track": riders only see
  // upcoming events that are live (no Draft / Disabled / Archived, nothing over).
  // Dashboard staff (track detail / edit) still get every event of the track.
  const isStaff = await isStaffRequest(req);
  const match: Record<string, any> = { trackId: new mongoose.Types.ObjectId(trackIdParam) };
  if (!isStaff) {
    match.status = { $nin: ['Completed', 'Closed', 'Draft', 'Disabled', 'Archived'] };
    match.eventDate = { $gte: dayjs().startOf('day').toDate() };
    match.deletedAt = null;
  }

  const results = await Event.aggregate([
  {
    $match: match,
  },
  {
    $addFields: {
      safeTime: { $ifNull: ['$time', Number.MAX_SAFE_INTEGER] },
    },
  },
  { $sort: { safeTime: 1 } },
  {
    $setWindowFields: {
      sortBy: { safeTime: 1 },
      output: { rank: { $rank: {} } },
    },
  },
  {
    $lookup: {
      from: 'users',
      localField: 'userId',
      foreignField: '_id',
      as: 'user',
    },
  },
  // Riders see the soonest event first
  ...(isStaff ? [] : [{ $sort: { eventDate: 1 as const, createdAt: -1 as const } }]),
]);


  sendSuccess(res, results, t(lang, "track.trackResult"), 200);
});


/**
 * Get track community photos for an event
 * GET /v1/tracks/:trackId/events/:eventId/communities/:Id/photos
 * Public – guest-accessible.
 */
export const trackCommunityPhotos = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = ((req as any).lang || 'en') as SupportedLanguage;
  const trackIdParam = Array.isArray(req.params.trackId)
    ? req.params.trackId[0]
    : req.params.trackId;
    if (!mongoose.Types.ObjectId.isValid(trackIdParam)) {
        throw new AppError(t(lang, "track.not_found"), 400);
      }

  const eventIdParam = Array.isArray(req.params.eventId)
    ? req.params.eventId[0]
    : req.params.eventId;
    if (!mongoose.Types.ObjectId.isValid(eventIdParam)) {
        throw new AppError(t(lang, "event.not_found"), 400);
      }

  const communityIdParam = Array.isArray(req.params.Id)
    ? req.params.Id[0]
    : req.params.Id;
    if (!mongoose.Types.ObjectId.isValid(communityIdParam)) {
        throw new AppError(t(lang, "community.not_found"), 400);
      }

  const photos = await Event.findOne({
    _id: new mongoose.Types.ObjectId(eventIdParam),
    trackId: new mongoose.Types.ObjectId(trackIdParam),
    communityId: new mongoose.Types.ObjectId(communityIdParam),
  }).select('communityPhotos');

  sendSuccess(res, photos, t(lang, "community.community_photos"), 200);

});

/**
 * Get track-related community results
 * GET /v1/tracks/:trackId/communities/results
 * Public – guest-accessible.
 */
export const trackCommunityResults = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = ((req as any).lang || 'en') as SupportedLanguage;

  const trackIdParam = Array.isArray(req.params.trackId)
    ? req.params.trackId[0]
    : req.params.trackId;

  if (!mongoose.Types.ObjectId.isValid(trackIdParam)) {
    throw new AppError(t(lang, "track.not_found"), 400);
  }

  // Pagination params
  const page = Math.max(1, parseInt((req.query.page as string) || '1'));
  const limit = Math.max(1, parseInt((req.query.limit as string) || '10'));
  const skip = (page - 1) * limit;

  const trackObjectId = new mongoose.Types.ObjectId(trackIdParam);

  const results = await Community.aggregate([
    {
      $match: {
        trackId: trackObjectId, // FIXED (no $in)
      },
    },

    // Use facet for pagination + total count
    {
      $facet: {
        data: [
          {
            $lookup: {
              from: 'users',
              let: { userId: '$createdBy' },
              pipeline: [
                {
                  $match: {
                    $expr: { $eq: ['$_id', '$$userId'] },
                  },
                },
                {
                  $project: {
                    _id: 1,
                    fullName: 1,
                    email: 1,
                    role: 1,
                  },
                },
              ],
              as: 'user',
            },
          },
          {
            $unwind: {
              path: '$user',
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $sort: { createdAt: -1 }, // latest first
          },
          {
            $skip: skip,
          },
          {
            $limit: limit,
          },
        ],

        totalCount: [
          {
            $count: 'count',
          },
        ],
      },
    },
  ]);

  const communities = results[0]?.data || [];
  const total = results[0]?.totalCount[0]?.count || 0;

  sendSuccess(
    res,
    {
      communities,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    },
    t(lang, "track.communityResult"),
    200
  );
});

export const archiveTrack = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const supportedLang = ((req as any).lang || 'en') as SupportedLanguage;
    const track = await setTrackStatus(req, 'archived', supportedLang);

    return sendSuccess(res, localizeTrack(track.toObject(), supportedLang), t(supportedLang, "track.archived"), 200);
  }
);

export const deleteGalleryImage = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = ((req as any).lang || 'en') as SupportedLanguage;
  const { trackId } = req.params;

  const imageUrls = [
    ...normalizeGalleryImagesInput((req.body as any).imageUrl),
    ...normalizeGalleryImagesInput((req.body as any).images),
    ...normalizeGalleryImagesInput((req.body as any).image),
  ];

  const uniqueImages = Array.from(new Set(imageUrls));
  if (uniqueImages.length === 0) {
    throw new AppError(t(lang, "image.required"), 400);
  }

  const track = await Track.findById(trackId);
  if (!track) {
    throw new AppError(t(lang, "track.not_found"), 404);
  }

  if (!track.galleryImages || track.galleryImages.length === 0) {
    throw new AppError(t(lang, "image.not_found"), 400);
  }

  const imagesToRemove = new Set(uniqueImages);
  const removedImages = track.galleryImages.filter((img) => imagesToRemove.has(img));

  if (removedImages.length === 0) {
    throw new AppError(t(lang, "image.not_found"), 400);
  }

  const updatedTrack = await Track.findByIdAndUpdate(
    trackId,
    { $pull: { galleryImages: { $in: removedImages } } },
    { new: true }
  );

  if (!updatedTrack) {
    throw new AppError(t(lang, "track.not_found"), 404);
  }

  void recordAuditLog({
    req,
    action: 'track.gallery.remove',
    targetType: 'Track',
    targetId: String(updatedTrack._id),
    targetLabel: updatedTrack.title,
    metadata: { images: removedImages.length },
  });

  return sendSuccess(
    res,
    { galleryImages: updatedTrack.galleryImages, removedImages, totalImages: updatedTrack.galleryImages?.length || 0 },
    t(lang, "image.delted"),
    200
  );
});

/**
 * Add images to track gallery
 * POST /v1/tracks/:trackId/gallery
 * Admin only
 */
export const addTrackGalleryImages = asyncHandler(async (req: AuthRequest, res: Response) => {
  const lang = ((req as any).lang || 'en') as SupportedLanguage;
  const { trackId } = req.params;
  const userId = req.user?.id;
  if (!userId) {
    throw new AppError(t(lang, "auth.unauthorized"), 401);
  }

  const files = req.files as {
    [fieldname: string]: Express.Multer.File[];
  };

  const galleryFiles = files?.galleryImages || [];
  const uploadedImageUrls = await Promise.all(
    galleryFiles.map(async (file) => {
      const uploaded = await uploadImageBufferToS3(
        file.buffer,
        file.mimetype,
        file.originalname,
        'tracks-galleries'
      );
      return uploaded.url;
    })
  );

  const bodyImages = normalizeGalleryImagesInput((req.body as any).images);
  const bodyImage = normalizeGalleryImagesInput((req.body as any).image);
  const images = [...uploadedImageUrls, ...bodyImages, ...bodyImage];

  if (images.length === 0) {
    throw new AppError('At least one image is required', 400);
  }

  const track = await Track.findById(trackId);
  if (!track) {
    throw new AppError(t(lang, 'track.not_found'), 404);
  }

  const existingImages = new Set(track.galleryImages || []);
  const newImages = images.filter((imageUrl: string) => !existingImages.has(imageUrl));

  if (newImages.length === 0) {
    throw new AppError('All images already exist in gallery', 400);
  }

  const updatedTrack = await Track.findByIdAndUpdate(
    trackId,
    { $addToSet: { galleryImages: { $each: newImages } } },
    { new: true }
  ).populate('createdBy', 'fullName email');

  if (!updatedTrack) {
    throw new AppError(t(lang, 'track.not_found'), 500);
  }

  void recordAuditLog({
    req,
    action: 'track.gallery.add',
    targetType: 'Track',
    targetId: String(updatedTrack._id),
    targetLabel: updatedTrack.title,
    metadata: { images: newImages.length },
  });

  sendSuccess(
    res,
    {
      track: localizeTrack(updatedTrack.toObject(), lang),
      addedImages: newImages,
      totalImages: updatedTrack.galleryImages?.length || 0,
    },
    'Track gallery images added successfully',
    201
  );
});
