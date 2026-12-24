import { Request, Response } from 'express';
import mongoose from 'mongoose';
import dayjs from 'dayjs';
import Event from '@/models/event.model';
import EventLead from '@/models/event-lead.model';
import { asyncHandler } from '@/utils/async-handler';
import { AppError } from '@/utils/app-error';
import { sendSuccess } from '@/utils/response';
import { buildCsv, sendCsv } from '@/utils/csv';
import { idOrSlugFilter } from '@/utils/slug';
import { getEffectiveEventStatus, getRegistrationClosedKey } from '@/utils/event-date';
import { t } from '@/utils/i18n';
import { SupportedLanguage } from '@/utils/localization';
import type { CreateEventLeadInput } from '@/validators/event-lead.validator';
import {
  findOrCreateUserByPhone,
  isRegisteredForEvent,
  registerUserForEvent,
  EVENT_FULL_MESSAGE,
} from '@/services/internal-event-registration.service';
import { isEventFull } from '@/services/event-capacity.service';
import { sendEventRegistrationEmail } from '@/services/participation-email.service';
import { notifyEventRegistrationConfirmed } from '@/services/event-notification.service';
import { recordAuditLog } from '@/services/audit-log.service';
import { AuthRequest } from '@/middleware/auth.middleware';
import { ONLY_TRASHED } from '@/utils/soft-delete';
import { escapeRegex } from '@/utils/regex.util';

// Same rule the public page uses: an Open event whose date has passed reads as Closed.
const REGISTRATION_CLOSED_STATUSES = ['Draft', 'Disabled', 'Cancelled', 'Postponed', 'Archived', 'Closed', 'Completed', 'Full'];

const paramValue = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? '';

const findInternalEvent = async (idOrSlug: string) => {
  const event = await Event.findOne(idOrSlugFilter(idOrSlug)).lean();
  if (!event || !event.isInternal) {
    throw new AppError('Event not found', 404);
  }
  return event;
};

const buildFilter = (eventId: mongoose.Types.ObjectId, trackId?: string, trashed = false) => {
  // Without a deletedAt key the soft-delete plugin limits queries to live leads
  const filter: Record<string, any> = trashed ? { eventId, ...ONLY_TRASHED } : { eventId };
  if (trackId && mongoose.Types.ObjectId.isValid(trackId)) {
    filter['raceTracks.trackId'] = new mongoose.Types.ObjectId(trackId);
  }
  return filter;
};

/**
 * Public: internal event registration form submission.
 * POST /v1/events/:eventId/leads
 */
export const createEventLead = asyncHandler(async (req: Request, res: Response) => {
  const event = await findInternalEvent(paramValue(req.params.eventId));

  const lang = ((req as any).lang || 'en') as SupportedLanguage;
  // Cancelled / postponed / completed / closed come first, with a message saying why
  const closedKey = getRegistrationClosedKey(event.eventDate, event.status, event.registrationClosed);
  if (closedKey) {
    throw new AppError(t(lang, closedKey), 400);
  }
  const status = getEffectiveEventStatus(event.eventDate, event.status) ?? '';
  // Full (by status or by count) is checked before any profile is created;
  // registerUserForEvent still takes the slot atomically.
  if (status === 'Full' || isEventFull(event)) {
    throw new AppError(EVENT_FULL_MESSAGE, 400);
  }
  if (REGISTRATION_CLOSED_STATUSES.includes(status)) {
    throw new AppError('Registration for this event is closed', 400);
  }

  const { dateOfBirth, raceTrackIds, ...rest } = req.body as CreateEventLeadInput;

  const tracksById = new Map((event.raceTracks ?? []).map((track) => [String(track._id), track]));
  const selectedTracks = raceTrackIds.map((id) => tracksById.get(id));
  if (selectedTracks.some((track) => !track)) {
    throw new AppError('Please select a valid race location', 400);
  }

  const eventId = event._id as mongoose.Types.ObjectId;
  const dob = new Date(`${dateOfBirth}T00:00:00.000Z`);

  // The mobile number identifies the app user: reuse their profile or create one
  // they can log in to the app with, then register them for this event there.
  const user = await findOrCreateUserByPhone({ ...rest, dateOfBirth: dob });
  const userId = user._id as mongoose.Types.ObjectId;
  if (await isRegisteredForEvent(eventId, userId)) {
    throw new AppError('This mobile number is already registered for this event', 409);
  }

  const lead = await EventLead.create({
    ...rest,
    eventId,
    userId,
    dateOfBirth: dob,
    raceTracks: selectedTracks.map((track) => ({
      trackId: track!._id,
      name: track!.name,
      date: track!.date,
      time: track!.time,
    })),
  });

  try {
    await registerUserForEvent(eventId, userId);
  } catch (error) {
    // Keep the form and the app in step: no lead without the app registration
    await EventLead.deleteOne({ _id: lead._id });
    throw error;
  }

  // Same confirmation email (with calendar file) the app's Join sends, to the
  // address typed on the form. Best-effort: never fails the registration.
  void notifyEventRegistrationConfirmed({ eventId: String(eventId), userId: String(userId) });
  void sendEventRegistrationEmail({
    userId: String(userId),
    event,
    recipient: { email: rest.email, name: `${rest.firstName} ${rest.lastName}` },
  });

  sendSuccess(res, { id: lead._id }, 'Your registration has been received.', 201);
});

/**
 * List an internal event's leads (dashboard).
 * GET /v1/events/:eventId/leads?trackId=&page=&limit=&trash=true&email=
 * `trash=true` lists the leads in the Trash instead of the live ones.
 * `email` matches any part of the lead's email, case-insensitive.
 * Admin only (route-gated)
 */
export const getEventLeads = asyncHandler(async (req: Request, res: Response) => {
  const event = await findInternalEvent(paramValue(req.params.eventId));
  const { trackId, page = 1, limit = 20, trash, email } = req.query as {
    trackId?: string;
    page?: string;
    limit?: string;
    trash?: string;
    email?: string;
  };

  const filter = buildFilter(event._id as mongoose.Types.ObjectId, trackId, trash === 'true');
  const emailSearch = typeof email === 'string' ? email.trim().slice(0, 120) : '';
  if (emailSearch) {
    filter.email = { $regex: escapeRegex(emailSearch), $options: 'i' };
  }

  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = (pageNum - 1) * limitNum;

  const [items, total] = await Promise.all([
    EventLead.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
    EventLead.countDocuments(filter),
  ]);

  sendSuccess(
    res,
    {
      items,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    },
    'Event leads loaded',
    200
  );
});

/**
 * Export an internal event's leads as CSV (same track filter as the list, no pagination).
 * GET /v1/events/:eventId/leads/export?trackId=
 * Admin only (route-gated)
 */
export const exportEventLeads = asyncHandler(async (req: Request, res: Response) => {
  const event = await findInternalEvent(paramValue(req.params.eventId));
  const { trackId } = req.query as { trackId?: string };

  const items = await EventLead.find(buildFilter(event._id as mongoose.Types.ObjectId, trackId))
    .sort({ createdAt: -1 })
    .lean();

  // One Yes/No column per track (in the event's track order) so the sheet can be filtered by location
  const trackColumns = (event.raceTracks ?? []).map((track) => ({
    id: String(track._id),
    name: track.name,
  }));

  const headers = [
    'FirstName',
    'LastName',
    'DateOfBirth',
    'MobileNumber',
    'Email',
    'Gender',
    'Nationality',
    'City',
    'EmergencyContactName',
    'EmergencyContactNumber',
    'RaceLocations',
    ...trackColumns.map((track) => track.name),
    'SubmittedAt',
  ];
  const rows = items.map((item) => {
    const pickedIds = new Set((item.raceTracks ?? []).map((track) => String(track.trackId)));
    return [
      item.firstName ?? '',
      item.lastName ?? '',
      item.dateOfBirth ? new Date(item.dateOfBirth).toISOString().slice(0, 10) : '',
      // Digits only, country code first (e.g. 971501051087)
      String(item.mobileNumber ?? '').replace(/\D/g, ''),
      item.email ?? '',
      item.gender ?? '',
      item.nationality ?? '',
      item.city ?? '',
      item.emergencyContactName ?? '',
      String(item.emergencyContactNumber ?? '').replace(/\D/g, ''),
      (item.raceTracks ?? []).map((track) => track.name).join('; '),
      ...trackColumns.map((track) => (pickedIds.has(track.id) ? 'Yes' : 'No')),
      item.createdAt ? new Date(item.createdAt).toISOString() : '',
    ];
  });

  const fileSlug = String(event.slug || event._id).replace(/[^a-z0-9-]+/gi, '_');
  sendCsv(res, `${fileSlug}_leads_${dayjs().format('YYYY-MM-DD')}.csv`, buildCsv(headers, rows));
});

// ─── Trash ──────────────────────────────────────────────────────────────────
// A lead only leaves the leads list: the rider's app registration for the
// event (EventResult) is not touched by trashing, restoring or deleting it.

/** The lead's event and id, checked: the lead must belong to the event in the URL. */
const resolveLeadParams = async (req: Request) => {
  const event = await findInternalEvent(paramValue(req.params.eventId));
  const leadId = paramValue(req.params.leadId);
  if (!mongoose.Types.ObjectId.isValid(leadId)) {
    throw new AppError('Lead not found', 404);
  }
  return { event, leadId, eventId: event._id as mongoose.Types.ObjectId };
};

const auditLead = (
  req: AuthRequest,
  action: string,
  lead: { _id: unknown; firstName?: string; lastName?: string; mobileNumber?: string; email?: string },
  event: { _id: unknown; title?: string }
) =>
  recordAuditLog({
    req,
    action,
    targetType: 'Event Lead',
    targetId: String(lead._id),
    targetLabel: `${lead.firstName ?? ''} ${lead.lastName ?? ''}`.trim() || lead.email,
    metadata: {
      eventId: String(event._id),
      event: event.title,
      mobileNumber: lead.mobileNumber,
      email: lead.email,
    },
  });

/**
 * Move a lead to the Trash.
 * DELETE /v1/events/:eventId/leads/:leadId
 * Admin only (route-gated)
 */
export const trashEventLead = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { event, eventId, leadId } = await resolveLeadParams(req);

  const lead = await EventLead.findOneAndUpdate(
    { _id: leadId, eventId },
    { $set: { deletedAt: new Date(), deletedBy: req.user?.id ?? null } },
    { returnDocument: 'after' }
  ).lean();
  if (!lead) {
    throw new AppError('Lead not found', 404);
  }

  void auditLead(req, 'event.lead.delete', lead, event);
  sendSuccess(res, null, 'Lead moved to Trash', 200);
});

/**
 * Take a lead back out of the Trash.
 * PATCH /v1/events/:eventId/leads/:leadId/restore
 * Admin only (route-gated)
 */
export const restoreEventLead = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { event, eventId, leadId } = await resolveLeadParams(req);

  const lead = await EventLead.findOneAndUpdate(
    { _id: leadId, eventId, ...ONLY_TRASHED },
    { $set: { deletedAt: null, deletedBy: null } },
    { returnDocument: 'after' }
  ).lean();
  if (!lead) {
    throw new AppError('Lead not found in Trash', 404);
  }

  void auditLead(req, 'event.lead.restore', lead, event);
  sendSuccess(res, null, 'Lead restored', 200);
});

/**
 * Permanently delete a lead — only allowed once it is in the Trash.
 * DELETE /v1/events/:eventId/leads/:leadId/permanent
 * Admin only (route-gated)
 */
export const permanentlyDeleteEventLead = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { event, eventId, leadId } = await resolveLeadParams(req);

  const lead = await EventLead.findOneAndDelete({ _id: leadId, eventId, ...ONLY_TRASHED }).lean();
  if (!lead) {
    throw new AppError('Lead not found in Trash', 404);
  }

  void auditLead(req, 'event.lead.delete.permanent', lead, event);
  sendSuccess(res, null, 'Lead permanently deleted', 200);
});
