import { z } from 'zod';
import mongoose from 'mongoose';

const firstValue = (val: unknown) => (Array.isArray(val) ? val[0] : val);

const stringField = (message: string) =>
  z.preprocess(firstValue, z.string().min(1, message));

const optionalStringField = (message: string) =>
  z.preprocess(firstValue, z.string().min(1, message)).optional();

const optionalCoerceNumberField = (message: string) =>
  z.preprocess(firstValue, z.coerce.number().min(0, message)).optional();

// z.coerce.boolean() treats ANY non-empty string as true — including "false" —
// since it just runs Boolean(value). Multipart/FormData always sends
// booleans as strings, so that quirk silently turns an unchecked checkbox
// back into `true` on save. This preprocessor reads the string's actual value.
const toBooleanValue = (val: unknown) => {
  const raw = firstValue(val);
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') return ['true', '1'].includes(raw.trim().toLowerCase());
  return Boolean(raw);
};
const booleanField = () => z.preprocess(toBooleanValue, z.boolean());

const jsonOrValue = (val: unknown) => {
  const raw = firstValue(val);
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
};

const rewardsSchema = z.preprocess(
  jsonOrValue,
  z
    .object({
      points: z.preprocess(firstValue, z.coerce.number().min(0, 'Reward points cannot be negative')).default(0),
      badgeName: z.preprocess(firstValue, z.string()).optional().or(z.literal('')).default(''),
      badgeImage: z.preprocess(firstValue, z.string()).optional().or(z.literal('')).default(''),
    })
    .strip()
).optional();

const objectIdSchema = z.string().refine(
  (val) => mongoose.Types.ObjectId.isValid(val),
  { message: 'Invalid MongoDB ObjectId' }
);

const optionalObjectIdSchema = z.preprocess(
  (val) => {
    const value = firstValue(val);
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (!normalized || normalized === 'null' || normalized === 'undefined') {
        return undefined;
      }
      return value;
    }
    return value;
  },
  objectIdSchema.optional()
);

// Like optionalObjectIdSchema, but an explicitly empty value becomes null so an
// update can clear the reference instead of leaving it untouched.
const clearableObjectIdSchema = z.preprocess(
  (val) => {
    const value = firstValue(val);
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (!normalized || normalized === 'null') return null;
      if (normalized === 'undefined') return undefined;
    }
    return value;
  },
  objectIdSchema.nullable().optional()
);

// Repeatable track rows of an internal event. Existing rows carry their _id so
// leads that reference them stay linked after an edit.
const raceTracksSchema = z.preprocess(
  jsonOrValue,
  z.array(
    z
      .object({
        _id: optionalObjectIdSchema,
        name: z.string().trim().min(1, 'Track name is required').max(200, 'Track name is too long'),
        date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Track date must be in YYYY-MM-DD format'),
        time: z.string().trim().regex(/^\d{2}:\d{2}$/, 'Track time must be in HH:mm format'),
      })
      .strip()
  )
);

// 24-hour "HH:mm" (what the dashboard time picker sends), e.g. "06:00", "21:30".
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const timeField = (requiredMessage?: string) =>
  z.preprocess(
    firstValue,
    requiredMessage
      ? z.string({ message: requiredMessage }).trim().regex(TIME_PATTERN, 'Use a 24-hour time like 06:00')
      : z.string().trim().regex(TIME_PATTERN, 'Use a 24-hour time like 06:00')
  );

export const createEventSchema = z
  .object({
    title: stringField('Event title is required'),
    titleAr: optionalStringField('Arabic event title is required'),
    description: stringField('Event description is required'),
    descriptionAr: optionalStringField('Arabic event description is required'),
    mainImage: z.preprocess(firstValue, z.string().url('Invalid image URL')).optional(),
    eventImage: z.preprocess(firstValue, z.string().url('Invalid image URL')).optional(),
    eventDate: z.preprocess(firstValue, z.string().or(z.date())).refine(
      (val) => {
        const date = val instanceof Date ? val : new Date(val);
        return !isNaN(date.getTime());
      },
      { message: 'Invalid event date' }
    ),
    eventTime: timeField('Event time is required'),
    address: stringField('Event address is required'),
    addressAr: optionalStringField('Arabic event address is required'),
    city: z.preprocess(firstValue, z.string()).optional(),
    country: z.preprocess(firstValue, z.string()).optional(),
    zipCode: z.preprocess(firstValue, z.string()).optional(),
    maxParticipants: z.preprocess(firstValue, z.coerce.number().int().min(0, 'Max participants cannot be negative')).optional(),
    registrationFeeType: z.preprocess(firstValue, z.enum(['free', 'paid'])).default('free'),
    registrationFeeAmount: z.preprocess(firstValue, z.coerce.number().min(0, 'Registration fee amount cannot be negative')).default(0),
    minAge: z.preprocess(firstValue, z.coerce.number().int().min(0, 'Min age cannot be negative')).optional(),
    maxAge: z.preprocess(firstValue, z.coerce.number().int().min(0, 'Max age cannot be negative')).optional(),
    youtubeLink: z.preprocess(firstValue, z.string().url('Invalid YouTube URL')).optional().or(z.literal('')),
    registrationLink: z.preprocess(firstValue, z.string().url('Invalid registration link URL')).optional().or(z.literal('')),
    locationLink: z.preprocess(firstValue, z.string().url('Invalid location link URL')).optional().or(z.literal('')),
    organizedBy: z.preprocess(firstValue, z.string().trim()).optional(),
    distance: optionalCoerceNumberField('Distance cannot be negative'),
    communityId: optionalObjectIdSchema,
    trackId: optionalObjectIdSchema,
    amenities: z.preprocess(
      jsonOrValue,
      z.array(z.string().trim().min(1))
    ).optional(),
    schedule: z.preprocess(
      jsonOrValue,
      z.array(
        z.object({
          time: z.string(),
          title: z.string(),
          titleAr: z.string().optional(),
          description: z.string().optional(),
          descriptionAr: z.string().optional(),
          order: z.coerce.number().optional(),
        })
      )
    ).optional(),
    eligibility: z.preprocess(
      jsonOrValue,
      z.union([
        z.object({
          helmetRequired: z.coerce.boolean().optional(),
          roadBikeOnly: z.coerce.boolean().optional(),
          experienceLevel: z.enum(['beginner', 'intermediate', 'advanced', 'all']).optional(),
          gender: z.enum(['male', 'female', 'other', 'all']).optional(),
          label: z.string().trim().min(1).optional(),
          text: z.string().trim().min(1).optional(),
          requirement: z.string().trim().min(1).optional(),
          value: z.string().trim().min(1).optional(),
        }),
        z.array(
          z.object({
            helmetRequired: z.coerce.boolean().optional(),
            roadBikeOnly: z.coerce.boolean().optional(),
            experienceLevel: z.enum(['beginner', 'intermediate', 'advanced', 'all']).optional(),
            gender: z.enum(['male', 'female', 'other', 'all']).optional(),
            label: z.string().trim().min(1).optional(),
            text: z.string().trim().min(1).optional(),
            requirement: z.string().trim().min(1).optional(),
            value: z.string().trim().min(1).optional(),
          })
        )
      ])
    ).optional(),

    status: z.preprocess(firstValue, z.enum(['Draft', 'Open', 'Full', 'Closed', 'Disabled', 'Cancelled', 'Postponed', 'Completed', 'Archived'])).default('Draft'),
    slug: z.preprocess(firstValue, z.string()).optional(),
    difficulty: z.preprocess(firstValue, z.string()).optional(),
    endTime: timeField().optional(),
    category: z.preprocess(firstValue, z.string()).optional(),
    isFeatured: booleanField().default(false),
    allowCancellation: booleanField().default(false),
    isPurposeBased: booleanField().default(false),
    isInternal: booleanField().default(false),
    raceTracks: raceTracksSchema.optional().default([]),
    rewards: rewardsSchema,
    galleryImages: z.preprocess(jsonOrValue, z.array(z.string().url('Invalid image URL'))).optional().default([]),
    // Repeat weekly: one event is created per matching weekday (0 = Sunday … 6 = Saturday)
    // from eventDate through repeatUntil, inclusive.
    repeatWeekdays: z.preprocess(
      jsonOrValue,
      z.array(z.coerce.number().int().min(0).max(6)).min(1, 'Pick at least one weekday')
    ).optional(),
    repeatUntil: z.preprocess(
      firstValue,
      z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Repeat end date must be in YYYY-MM-DD format')
    ).optional(),
  })
  .strip()
  // raceTracks is optional, internal events included: the dashboard no longer
  // asks for race tracks and lead registration accepts an empty selection.
  .refine((data) => !data.repeatWeekdays || !!data.repeatUntil, {
    message: 'Repeat end date is required for a repeating event',
    path: ['repeatUntil'],
  });

export const updateEventSchema = z
  .object({
    title: optionalStringField('Event title is required'),
    titleAr: optionalStringField('Arabic event title is required'),
    description: optionalStringField('Event description is required'),
    descriptionAr: optionalStringField('Arabic event description is required'),
    // An empty string clears the cover image (admin removed it without uploading a new one)
    mainImage: z.preprocess(firstValue, z.literal('').or(z.string().url('Invalid image URL'))).optional(),
    eventImage: z.preprocess(firstValue, z.literal('').or(z.string().url('Invalid image URL'))).optional(),
    eventDate: z.preprocess(firstValue, z.string().or(z.date()))
      .refine(
        (val) => {
          const date = val instanceof Date ? val : new Date(val);
          return !isNaN(date.getTime());
        },
        { message: 'Invalid event date' }
      )
      .optional(),
    eventTime: timeField().optional(),
    address: z.preprocess(firstValue, z.string().min(1, 'Event address is required')).optional(),
    addressAr: z.preprocess(firstValue, z.string().min(1, 'Arabic event address is required')).optional(),
    city: z.preprocess(firstValue, z.string()).optional(),
    country: z.preprocess(firstValue, z.string()).optional(),
    zipCode: z.preprocess(firstValue, z.string()).optional(),
    maxParticipants: z.preprocess(firstValue, z.coerce.number().int().min(0, 'Max participants cannot be negative')).optional(),
    registrationFeeType: z.preprocess(firstValue, z.enum(['free', 'paid'])).optional(),
    registrationFeeAmount: z.preprocess(firstValue, z.coerce.number().min(0, 'Registration fee amount cannot be negative')).optional(),
    minAge: z.preprocess(firstValue, z.coerce.number().int().min(0, 'Min age cannot be negative')).optional(),
    maxAge: z.preprocess(firstValue, z.coerce.number().int().min(0, 'Max age cannot be negative')).optional(),
    youtubeLink: z.preprocess(firstValue, z.string().url('Invalid YouTube URL')).optional().or(z.literal('')),
    registrationLink: z.preprocess(firstValue, z.string().url('Invalid registration link URL')).optional().or(z.literal('')),
    locationLink: z.preprocess(firstValue, z.string().url('Invalid location link URL')).optional().or(z.literal('')),
    // Empty string clears the organiser
    organizedBy: z.preprocess(firstValue, z.string().trim()).optional(),
    status: z.preprocess(firstValue, z.enum(['Draft', 'Open', 'Full', 'Closed', 'Disabled', 'Cancelled', 'Postponed', 'Completed', 'Archived'])).optional(),
    distance: optionalCoerceNumberField('Distance cannot be negative'),
    // Empty string clears the community (it is optional on an event)
    communityId: clearableObjectIdSchema,
    trackId: optionalObjectIdSchema,
    amenities: z.preprocess(
      jsonOrValue,
      z.array(z.string().trim().min(1))
    ).optional(),
    schedule: z.preprocess(
      jsonOrValue,
      z.array(
        z.object({
          time: z.string(),
          title: z.string(),
          titleAr: z.string().optional(),
          description: z.string().optional(),
          descriptionAr: z.string().optional(),
          order: z.coerce.number().optional(),
        })
      )
    ).optional(),
    eligibility: z.preprocess(
      jsonOrValue,
      z.union([
        z.object({
          helmetRequired: z.coerce.boolean().optional(),
          roadBikeOnly: z.coerce.boolean().optional(),
          experienceLevel: z.enum(['beginner', 'intermediate', 'advanced', 'all']).optional(),
          gender: z.enum(['male', 'female', 'other', 'all']).optional(),
          label: z.string().trim().min(1).optional(),
          text: z.string().trim().min(1).optional(),
          requirement: z.string().trim().min(1).optional(),
          value: z.string().trim().min(1).optional(),
        }),
        z.array(
          z.object({
            helmetRequired: z.coerce.boolean().optional(),
            roadBikeOnly: z.coerce.boolean().optional(),
            experienceLevel: z.enum(['beginner', 'intermediate', 'advanced', 'all']).optional(),
            gender: z.enum(['male', 'female', 'other', 'all']).optional(),
            label: z.string().trim().min(1).optional(),
            text: z.string().trim().min(1).optional(),
            requirement: z.string().trim().min(1).optional(),
            value: z.string().trim().min(1).optional(),
          })
        )
      ])
    ).optional(),
    slug: z.preprocess(firstValue, z.string()).optional(),
    difficulty: z.preprocess(firstValue, z.string()).optional(),
    endTime: timeField().optional(),
    category: z.preprocess(firstValue, z.string()).optional(),
    rewards: rewardsSchema,
    // No defaults on update: a partial edit (e.g. only the Arabic title) must
    // not switch these settings off.
    isFeatured: booleanField().optional(),
    allowCancellation: booleanField().optional(),
    isPurposeBased: booleanField().optional(),
    // No default: leaving it out of a PATCH must not flip an internal event back to external
    isInternal: booleanField().optional(),
    // Auto-create next week's copy when this occurrence's day arrives (no default, see above)
    repeatWeekly: booleanField().optional(),
    raceTracks: raceTracksSchema.optional(),
    galleryImages: z.preprocess(jsonOrValue, z.array(z.string().url('Invalid image URL'))).optional()

  })
  .strip();

export const getEventsQuerySchema = z.object({
  status: z
    .enum([
      'Draft',
      'Open',
      'Full',
      'Closed',
      'Disabled',
      'Cancelled',
      'Postponed',
      'Completed',
      'Archived',
      'Upcoming',
      'Ongoing',
      // Dashboard only: soft-deleted events (staff + includeUnpublished)
      'Trash',
    ])
    .optional(),
  city: z.string().trim().min(1).optional(),
  category: z.string().trim().min(1).optional(),
  level: z.string().trim().min(1).optional(),
  communityId: z
    .string()
    .refine((val) => mongoose.Types.ObjectId.isValid(val), {
      message: 'Invalid MongoDB ObjectId',
    })
    .optional(),
  search: z.string().trim().min(1).optional(),
  // Dashboard only: also list Draft/Disabled/Archived events (ignored for non-staff callers)
  includeUnpublished: z.enum(['true', 'false']).optional(),
  page: z.string().regex(/^\d+$/).transform(Number).optional(),
  limit: z.string().regex(/^\d+$/).transform(Number).optional(),
});

export type CreateEventInput = z.infer<typeof createEventSchema>;
export type UpdateEventInput = z.infer<typeof updateEventSchema>;
export type GetEventsQueryInput = z.infer<typeof getEventsQuerySchema>;
