import mongoose, { Schema, Document } from 'mongoose';
import { generateUniqueSlug } from '@/utils/slug';
import { softDeletePlugin } from '@/utils/soft-delete';

export interface IEventEligibility {
  helmetRequired?: boolean;
  roadBikeOnly?: boolean;
  experienceLevel?: 'beginner' | 'intermediate' | 'advanced' | 'all';
  gender?: 'male' | 'female' | 'other' | 'all';
  label?: string;
  text?: string;
  requirement?: string;
  value?: string;
}

export interface IEventSchedule {
  time: string;
  title: string;
  titleAr?: string;
  description?: string;
  descriptionAr?: string;
  order?: number;
}

export type IEventAmenity = string;

/** A track/location an internal event's riders can sign up for (e.g. "Al Dhafra Oasis Parking"). */
export interface IEventRaceTrack {
  _id?: mongoose.Types.ObjectId;
  name: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:mm (24h) */
  time: string;
}

/**
 * Event categories are dashboard-managed (see the `lookups` collection,
 * type "event_category") rather than a fixed enum, so admins can add/edit/
 * remove categories without a code change. The stored value is the entry's
 * English label (see lookup.model.ts for why value === label here).
 */
export type IEventCategory = string;

export interface IEvent {
  amenities?: IEventAmenity[];
}


export interface IEvent extends Document {
  communityId?: mongoose.Types.ObjectId;
  trackId?: mongoose.Types.ObjectId;
  title: string;
  titleAr?: string;
  description: string;
  descriptionAr?: string;
  mainImage?: string;
  eventImage?: string;
  eventDate: Date;
  eventTime: string;
  address: string;
  addressAr?: string;
  autoTranslatedFields?: string[];
  city?: string;
  country ?: string;
  zipCode?: string;
  maxParticipants?: number; // 0 means unlimited
  registrationFeeType?: 'free' | 'paid';
  registrationFeeAmount?: number;
  minAge?: number;
  maxAge?: number;
  distance?: number; // in kilometers
  amenities?: IEventAmenity[];
  schedule?: IEventSchedule[];
  eligibility?: IEventEligibility;
  youtubeLink?: string;
  registrationLink?: string;
  /** Optional map link (e.g. Google Maps) for the event location. */
  locationLink?: string;
  /** `value` of an "event_organizer" lookup entry; optional. */
  organizedBy?: string;
  category?: IEventCategory;
  currentParticipants: number;
  status: 'Open' | 'Draft' | 'Full' | 'Closed' | 'Disabled' | 'Cancelled' | 'Postponed' | 'Completed' | 'Archived';
  /** Admin "Close registration": the event stays Open (listed, viewable) but takes no registrations. */
  registrationClosed?: boolean;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  rewards: {
    points: number;
    badgeName: string;
    badgeImage?: string;
  };
  slug?: string;
  endTime?: string;
  difficulty?: string;
  isFeatured?: boolean;
  allowCancellation?: boolean;
  isPurposeBased?: boolean;
  /** Internal events collect leads through the public registration form instead of the app. */
  isInternal?: boolean;
  raceTracks?: IEventRaceTrack[];
  /** Shared by every occurrence of a repeating event (e.g. a weekly ride), created together. */
  seriesId?: mongoose.Types.ObjectId | null;
  /**
   * Auto-repeat weekly (e.g. "She Rides" every Thursday): once this occurrence's
   * day arrives, a copy is created for 7 days later and the flag moves to the copy.
   * Only the latest occurrence of a chain carries it; turn it off there to stop.
   */
  repeatWeekly?: boolean;
  galleryImages?: string[];
  publishedNotificationSentAt?: Date | null;
  resultsNotificationSentAt?: Date | null;
  cancelledNotificationSentAt?: Date | null;
  postponedNotificationSentAt?: Date | null;
  reminder24hSentAt?: Date | null;
  reminder1hSentAt?: Date | null;
  communityNotificationSentAt?: Date | null;
  /** Set while the document is in the Trash (soft-deleted). */
  deletedAt?: Date | null;
  deletedBy?: mongoose.Types.ObjectId | null;
}

const EventSchema = new Schema(
  {
    communityId: {
      type: Schema.Types.ObjectId,
      ref: 'communities',
      set: (value: unknown) => {
        if (value === null || value === undefined) return undefined;
        if (typeof value === 'string') {
          const normalized = value.trim().toLowerCase();
          if (!normalized || normalized === 'null' || normalized === 'undefined') {
            return undefined;
          }
        }
        return value;
      },
      // default: null,
      // required: [true, 'Community ID is required'],
    },
    trackId: {
      type: Schema.Types.ObjectId,
      ref: 'track',
      set: (value: unknown) => {
        if (value === null || value === undefined) return undefined;
        if (typeof value === 'string') {
          const normalized = value.trim().toLowerCase();
          if (!normalized || normalized === 'null' || normalized === 'undefined') {
            return undefined;
          }
        }
        return value;
      },
      // default: null,
      // required: [true, 'Track ID is required'],
    },
    title: {
      type: String,
      required: [true, 'Event title is required'],
      trim: true,
    },
    titleAr: {
      type: String,
      trim: true,
    },
    description: {
      type: String,
      required: [true, 'Event description is required'],
      trim: true,
    },
    descriptionAr: {
      type: String,
      trim: true,
    },
    mainImage: {
      type: String,
      trim: true,
    },
    eventImage: {
      type: String,
      trim: true,
    },
    eventDate: {
      type: Date,
      required: [true, 'Event date is required'],
    },
    eventTime: {
      type: String,
      required: [true, 'Event time is required'],
    },
    endTime: {
      type: String,
      required: [true, 'Event time end is required'],
    },
    address: {
      type: String,
      required: [true, 'Event address is required'],
      trim: true,
    },
    addressAr: {
      type: String,
      trim: true,
    },
    // English fields whose Arabic copy is a machine translation (so it may be
    // refreshed when the English changes). Arabic typed by an admin is not listed.
    autoTranslatedFields: {
      type: [String],
      default: [],
    },
    city: {
      type: String,
      trim: true,
    },
    country: {
      type: String,
      trim: true,
    },
    zipCode: {
      type: String,
      trim: true,
    },
    distance: {
      type: Number,
      min: [0, 'Distance cannot be negative'],
    },
    amenities: [
      {
        type: String,
        trim: true,
      },
    ],
    schedule: [
      {
        time: { type: String, required: true },
        title: { type: String, required: true },
        titleAr: { type: String },
        description: { type: String },
        descriptionAr: { type: String },
        order: { type: Number },
      },
    ],
    eligibility: [
      {
        helmetRequired: { type: Boolean, default: false },
        roadBikeOnly: { type: Boolean, default: false },
        experienceLevel: {
          type: String,
          enum: ['beginner', 'intermediate', 'advanced', 'all'],
          default: 'all',
        },
        gender: {
          type: String,
          enum: ['male', 'female', 'other', 'all'],
          default: 'all',
        },
        label: { type: String, trim: true },
        text: { type: String, trim: true },
        requirement: { type: String, trim: true },
        value: { type: String, trim: true },
      },
    ],
    maxParticipants: {
      type: Number,
      min: [0, 'Max participants cannot be negative'],
      // 0 means unlimited
    },
    registrationFeeType: {
      type: String,
      enum: ['free', 'paid'],
      default: 'free',
      trim: true,
    },
    registrationFeeAmount: {
      type: Number,
      min: [0, 'Registration fee amount cannot be negative'],
      default: 0,
    },
    minAge: {
      type: Number,
      min: [0, 'Min age cannot be negative'],
    },
    maxAge: {
      type: Number,
      min: [0, 'Max age cannot be negative'],
    },
    youtubeLink: {
      type: String,
      trim: true,
    },
    registrationLink: {
      type: String,
      trim: true,
    },
    locationLink: {
      type: String,
      trim: true,
    },
    organizedBy: {
      // Dashboard-managed via the `lookups` collection (type "event_organizer").
      type: String,
      trim: true,
    },
    category: {
      // Dashboard-managed via the `lookups` collection (type "event_category") —
      // intentionally not a Mongoose enum so new categories don't require a deploy.
      type: String,
      trim: true,
    },
    currentParticipants: {
      type: Number,
      default: 0,
      min: [0, 'Current participants cannot be negative'],
    },
    status: {
      type: String,
      enum: ['Draft', 'Open', 'Full', 'Closed', 'Disabled', 'Cancelled', 'Postponed', 'Completed', 'Archived'],
      default: 'Open',
    },
    registrationClosed: {
      type: Boolean,
      default: false,
    },
    galleryImages: {
      type: [String],
      default: [],
    },
    publishedNotificationSentAt: { type: Date, default: null },
    resultsNotificationSentAt: { type: Date, default: null },
    cancelledNotificationSentAt: { type: Date, default: null },
    postponedNotificationSentAt: { type: Date, default: null },
    reminder24hSentAt: { type: Date, default: null },
    reminder1hSentAt: { type: Date, default: null },
    communityNotificationSentAt: { type: Date, default: null },
    seriesId: { type: Schema.Types.ObjectId, default: null, index: true },
    repeatWeekly: { type: Boolean, default: false, index: true },
    difficulty: {
      type: String,
      trim: true,
    },
    slug: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },
    isFeatured:{
      type: Boolean,
      trim: true,
    },
    allowCancellation:{
      type: Boolean,
      trim: true,
    },
    isPurposeBased:{
      type: Boolean,
      trim: true,
    },
    isInternal: {
      type: Boolean,
      default: false,
    },
    raceTracks: [
      {
        name: { type: String, required: true, trim: true },
        date: { type: String, required: true, trim: true },
        time: { type: String, required: true, trim: true },
      },
    ],
    rewards: {
      points: {
        type: Number,
        default: 0,
        min: [0, 'Reward points cannot be negative'],
      },
      badgeName: {
        type: String,
        trim: true,
        default: '',
      },
      badgeImage: {
        type: String,
        trim: true,
        default: '',
      },
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'users',
      required: [true, 'Event creator is required'],
    },
  },
  {
    timestamps: true,
  }
);

EventSchema.plugin(softDeletePlugin);

// Index for filtering
EventSchema.index({ eventDate: 1, status: 1 });
EventSchema.index({ status: 1, eventDate: 1, createdAt: -1 });

// Auto-generate a URL-friendly slug from the title on first save, or make the
// slug the dashboard sent unique (a trashed event may still hold it). Existing
// events keep their slug forever once set — it's never regenerated on a
// later title edit, so shared/bookmarked links stay valid.
EventSchema.pre('save', async function () {
  const source = this.slug?.trim() || this.title;
  if ((this.isNew || this.isModified('slug')) && source) {
    this.slug = await generateUniqueSlug(
      this.constructor as mongoose.Model<IEvent>,
      source,
      (this._id as mongoose.Types.ObjectId | undefined)?.toString(),
    );
  }
});

export default mongoose.model<IEvent>('events', EventSchema);
