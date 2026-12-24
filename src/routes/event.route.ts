import express from 'express';
import {
  createEvent,
  getAllEvents,
  getHomeEvents,
  getCompletedEventStats,
  getEventById,
  updateEvent,
  deleteEvent,
  restoreEvent,
  permanentlyDeleteEvent,
  joinEvent,
  cancelRegistration,
  getEventResults,
  getEventResultsList,
  getEventCompletedSummary,
  markParticipantCheckedIn,
  markParticipantNoShow,
  removeEventParticipant,
  exportEventResults,
  adminUpdateParticipantResult,
  checkInAllRegisteredParticipants,
  markAllParticipantsNoShow,
  addToCalendar,
  getMemberEventStatus,
  deleteGalleryImage,
  addEventGalleryImages,
  closeEventRegistration,
  closeEvent,
  reopenEventRegistration,
  completeEvent,
  disableEvent,
  cancelEvent,
  duplicateEvent,

} from '@/controllers/event.controller';
import {
  createEventLead,
  getEventLeads,
  exportEventLeads,
  trashEventLead,
  restoreEventLead,
  permanentlyDeleteEventLead,
} from '@/controllers/event-lead.controller';
import { createEventLeadSchema } from '@/validators/event-lead.validator';
import { validate, validateParams } from '@/middleware/validate.middleware';
import {
  createEventSchema,
  updateEventSchema,
  getEventsQuerySchema,
} from '@/validators/event.validator';
import { joinEventSchema } from '@/validators/event-result.validator';
import { authenticate, optionalAuthenticate } from '@/middleware/auth.middleware';
import { requireStaffPermission } from '@/middleware/rbac.middleware';
import { requireParsedMultipartBody, uploadEventImagesIfMultipart } from '@/middleware/upload.middleware';

const router = express.Router();


// Public routes – guest-accessible (no auth required)

// optionalAuthenticate lets staff see unpublished (Draft/Disabled/Archived) events.
router.get('/', optionalAuthenticate, validate(getEventsQuerySchema), getAllEvents);
router.get('/home', getHomeEvents);
router.get(
  '/completed-stats',
  authenticate,
  // requireStaffPermission('manage_events'),
  getCompletedEventStats
);
router.get('/:id', optionalAuthenticate, getEventById);
// Internal events: public registration form + dashboard leads list/export
router.post('/:eventId/leads', validate(createEventLeadSchema), createEventLead);
router.get('/:eventId/leads/export', authenticate, requireStaffPermission('manage_events'), exportEventLeads);
router.get('/:eventId/leads', authenticate, requireStaffPermission('manage_events'), getEventLeads);
// Leads Trash: move to Trash, restore, permanently delete (each recorded in the audit log)
router.delete('/:eventId/leads/:leadId/permanent', authenticate, requireStaffPermission('manage_events'), permanentlyDeleteEventLead);
router.patch('/:eventId/leads/:leadId/restore', authenticate, requireStaffPermission('manage_events'), restoreEventLead);
router.delete('/:eventId/leads/:leadId', authenticate, requireStaffPermission('manage_events'), trashEventLead);
router.post('/:eventId/results', authenticate, getEventResults);
router.get('/:eventId/completed-summary', authenticate, getEventCompletedSummary);
router.get('/:eventId/results',  authenticate, getEventResultsList);
router.get('/:eventId/results/export', authenticate, requireStaffPermission('manage_events'), exportEventResults);
router.post('/:eventId/joinEvent', authenticate, validateParams(joinEventSchema), joinEvent);
router.post('/:eventId/cancel', authenticate, cancelRegistration);
router.post('/:eventId/add-to-calendar', authenticate, addToCalendar);
router.get('/:eventId/member-status', authenticate, getMemberEventStatus);
router.post(
  '/:eventId/gallery',
  authenticate,
  requireStaffPermission('manage_events'),
  uploadEventImagesIfMultipart,
  requireParsedMultipartBody,
  addEventGalleryImages
);
router.delete(
  '/:eventId/gallery',
  authenticate,
  requireStaffPermission('manage_events'),
  uploadEventImagesIfMultipart,
  requireParsedMultipartBody,
  deleteGalleryImage
);
router.patch('/:eventId/participants/check-in-all', authenticate, requireStaffPermission('manage_events'), checkInAllRegisteredParticipants);
router.patch('/:eventId/participants/no-show-all', authenticate, requireStaffPermission('manage_events'), markAllParticipantsNoShow);
router.patch('/:eventId/participants/:userId/result', authenticate, requireStaffPermission('manage_events'), adminUpdateParticipantResult);
router.patch('/:eventId/participants/:userId/check-in', authenticate, requireStaffPermission('manage_events'), markParticipantCheckedIn);
router.patch('/:eventId/participants/:userId/no-show', authenticate, requireStaffPermission('manage_events'), markParticipantNoShow);
router.delete('/:eventId/participants/:userId', authenticate, requireStaffPermission('manage_events'), removeEventParticipant);


// Admin only routes

router.post(
  '/',
  authenticate,
  requireStaffPermission('manage_events'),
  uploadEventImagesIfMultipart,
  requireParsedMultipartBody,
  validate(createEventSchema),
  createEvent
);

router.patch(
  '/:id',
  authenticate,
  requireStaffPermission('manage_events'),
  uploadEventImagesIfMultipart,
  requireParsedMultipartBody,
  validate(updateEventSchema),
  updateEvent
);
// DELETE moves the event to the Trash; from there it can be restored or permanently deleted.
router.delete('/:id', authenticate, requireStaffPermission('manage_events'), deleteEvent);
router.patch('/:id/restore', authenticate, requireStaffPermission('manage_events'), restoreEvent);
router.delete('/:id/permanent', authenticate, requireStaffPermission('manage_events'), permanentlyDeleteEvent);
router.patch('/:eventId/close-event', authenticate, requireStaffPermission('manage_events'), closeEvent);
router.patch('/:eventId/close-registration', authenticate, requireStaffPermission('manage_events'), closeEventRegistration);
router.patch('/:eventId/reopen-registration', authenticate, requireStaffPermission('manage_events'), reopenEventRegistration);
router.patch('/:eventId/complete', authenticate, requireStaffPermission('manage_events'), completeEvent);
router.patch('/:eventId/disable', authenticate, requireStaffPermission('manage_events'), disableEvent);
router.patch('/:eventId/cancel-event', authenticate, requireStaffPermission('manage_events'), cancelEvent);
router.post('/:id/duplicate', authenticate, requireStaffPermission('manage_events'), duplicateEvent);

export default router;
