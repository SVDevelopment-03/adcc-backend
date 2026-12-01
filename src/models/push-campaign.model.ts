import mongoose, { Schema, Document, Types } from 'mongoose';

/**
 * One campaign from the dashboard's Push Notifications page.
 * status 'sent' = a broadcast that went out (history); 'draft' = saved, not sent yet.
 * Records created before drafts existed have no status and count as sent.
 */
export interface IPushCampaign extends Document {
  status: 'draft' | 'sent';
  title: string;
  body: string;
  image?: string;
  url?: string;
  /** JSON string of [{ title, action }] */
  actions?: string;
  selectedUserIds: string[];
  externalEmails?: string;
  communityId?: string;
  scheduleDate?: string;
  scheduleTime?: string;
  sentAt?: Date;
  audienceType: string;
  deliveryType: 'app' | 'email' | 'both';
  /** Users who received an in-app inbox entry. */
  recipientCount: number;
  /** Device pushes FCM accepted / rejected. */
  pushSuccessCount: number;
  pushFailureCount: number;
  emailCount: number;
  createdBy?: Types.ObjectId;
  updatedBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const PushCampaignSchema = new Schema(
  {
    status: { type: String, enum: ['draft', 'sent'], default: 'sent' },
    // Drafts may be half-written, so title/body are only required once sent (enforced by the send endpoint).
    title: { type: String, default: '', trim: true },
    body: { type: String, default: '', trim: true },
    image: { type: String, trim: true },
    url: { type: String, trim: true },
    actions: { type: String },
    selectedUserIds: { type: [String], default: [] },
    externalEmails: { type: String, trim: true },
    communityId: { type: String, trim: true },
    scheduleDate: { type: String },
    scheduleTime: { type: String },
    sentAt: { type: Date },
    audienceType: { type: String, default: 'all' },
    deliveryType: { type: String, enum: ['app', 'email', 'both'], default: 'app' },
    recipientCount: { type: Number, default: 0 },
    pushSuccessCount: { type: Number, default: 0 },
    pushFailureCount: { type: Number, default: 0 },
    emailCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'users' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'users' },
  },
  { timestamps: true }
);

PushCampaignSchema.index({ createdAt: -1 });
PushCampaignSchema.index({ status: 1, updatedAt: -1 });

export default mongoose.model<IPushCampaign>('pushCampaigns', PushCampaignSchema);
