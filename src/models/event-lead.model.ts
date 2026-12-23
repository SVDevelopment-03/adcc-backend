import mongoose, { Document, Schema } from 'mongoose';
import { softDeletePlugin } from '@/utils/soft-delete';

export const EVENT_LEAD_GENDERS = ['Male', 'Female'] as const;

export const EVENT_LEAD_CITIES = [
  'Abu Dhabi',
  'Dubai',
  'Sharjah',
  'Ajman',
  'Umm Al Quwain',
  'Ras Al Khaimah',
  'Fujairah',
  'Al Ain',
  'Al Dhafra',
] as const;

/** Snapshot of the picked event track, so the lead still reads correctly if the track is later edited or removed. */
export interface IEventLeadTrack {
  trackId: mongoose.Types.ObjectId;
  name: string;
  date: string;
  time: string;
}

export interface IEventLead extends Document {
  eventId: mongoose.Types.ObjectId;
  /** App user this registration belongs to (one user per mobile number). */
  userId?: mongoose.Types.ObjectId;
  firstName: string;
  lastName: string;
  dateOfBirth: Date;
  mobileNumber: string;
  email: string;
  gender: (typeof EVENT_LEAD_GENDERS)[number];
  nationality: string;
  /** Only asked for UAE nationals. */
  city?: (typeof EVENT_LEAD_CITIES)[number];
  emergencyContactName: string;
  emergencyContactNumber: string;
  raceTracks: IEventLeadTrack[];
  /** Set while the lead is in the Trash (softDeletePlugin). */
  deletedAt?: Date | null;
  deletedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const EventLeadSchema = new Schema(
  {
    eventId: {
      type: Schema.Types.ObjectId,
      ref: 'events',
      required: true,
    },
    userId: { type: Schema.Types.ObjectId, ref: 'users', index: true },
    firstName: { type: String, required: [true, 'First name is required'], trim: true, maxlength: 120 },
    lastName: { type: String, required: [true, 'Last name is required'], trim: true, maxlength: 120 },
    dateOfBirth: { type: Date, required: [true, 'Date of birth is required'] },
    mobileNumber: { type: String, required: [true, 'Mobile number is required'], trim: true },
    email: { type: String, required: [true, 'Email is required'], trim: true, lowercase: true },
    gender: { type: String, enum: EVENT_LEAD_GENDERS, required: [true, 'Gender is required'] },
    nationality: { type: String, required: [true, 'Nationality is required'], trim: true, maxlength: 120 },
    city: { type: String, enum: EVENT_LEAD_CITIES },
    emergencyContactName: {
      type: String,
      required: [true, 'Emergency contact name is required'],
      trim: true,
      maxlength: 120,
    },
    emergencyContactNumber: {
      type: String,
      required: [true, 'Emergency contact mobile number is required'],
      trim: true,
    },
    raceTracks: {
      type: [
        {
          _id: false,
          trackId: { type: Schema.Types.ObjectId, required: true },
          name: { type: String, required: true, trim: true },
          date: { type: String, required: true, trim: true },
          time: { type: String, required: true, trim: true },
        },
      ],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

EventLeadSchema.index({ eventId: 1, createdAt: -1 });
EventLeadSchema.index({ eventId: 1, 'raceTracks.trackId': 1 });
// Trashed leads drop out of the list, the CSV export and the website's participant count.
EventLeadSchema.plugin(softDeletePlugin);

export default mongoose.model<IEventLead>('event_leads', EventLeadSchema);
