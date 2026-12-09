import mongoose from 'mongoose';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import User, { type IUser } from '@/models/user.model';
import EventResult from '@/models/eventResult.model';
import { AppError } from '@/utils/app-error';
import { getPhoneLookupVariants, normalizePhone } from '@/utils/phone.util';
import { incrementStatsOnJoin } from '@/services/user-stats.service';
import { ACTIVE_PARTICIPANT_STATUSES, generateParticipantCode } from '@/services/event-participants.service';
import { reserveEventSlot, releaseEventSlot } from '@/services/event-capacity.service';

/** Shown on the website form; the website matches on "event is full". */
export const EVENT_FULL_MESSAGE = 'Sorry, this event is full';

/** Profile details collected by the internal-event registration form. */
export interface WebsiteRegistrantDetails {
  firstName: string;
  lastName: string;
  mobileNumber: string;
  email: string;
  gender: 'Male' | 'Female';
  dateOfBirth: Date;
  nationality: string;
  city?: string;
}

/**
 * "+971 501234567" -> "+971501234567". E.164 is what Firebase phone auth puts
 * in the ID token, so the app's phone login finds this user.
 */
export const toE164 = (value: string): string =>
  parsePhoneNumberFromString(value)?.number ?? normalizePhone(value) ?? value.trim();

const phoneLookupFilter = (e164: string) => ({
  $or: Array.from(new Set([e164, ...getPhoneLookupVariants(e164)])).map((phone) => ({ phone })),
});

const isDuplicateKeyError = (error: unknown): error is { code: number; keyPattern?: Record<string, unknown> } =>
  typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;

/**
 * The mobile number is the user's identity: returns the existing user with this
 * number, or creates one so the registrant can log in to the app with it.
 * An existing profile is never overwritten, only its blank fields are filled.
 */
export const findOrCreateUserByPhone = async (details: WebsiteRegistrantDetails): Promise<IUser> => {
  const phone = toE164(details.mobileNumber);
  const existing = await User.findOne(phoneLookupFilter(phone));

  // The email is unique across users: only use it when no other account holds it
  const emailOwner = await User.findOne({ email: details.email }).select('_id').lean();
  const emailFor = (user?: IUser) =>
    !emailOwner || (user && String(emailOwner._id) === String(user._id)) ? details.email : undefined;

  if (existing) {
    let changed = false;
    const fill = (key: 'email' | 'gender' | 'dob' | 'country' | 'city', value: unknown) => {
      const current = existing.get(key);
      if (value !== undefined && (current === undefined || current === null || current === '')) {
        existing.set(key, value);
        changed = true;
      }
    };
    fill('email', emailFor(existing));
    fill('gender', details.gender);
    fill('dob', details.dateOfBirth);
    fill('country', details.nationality);
    fill('city', details.city);
    if (changed) await existing.save();
    return existing;
  }

  const profile = {
    fullName: `${details.firstName} ${details.lastName}`.trim(),
    phone,
    gender: details.gender,
    dob: details.dateOfBirth,
    country: details.nationality,
    city: details.city,
    provider: 'website',
    // Not verified until they log in with an OTP sent to this number
    isVerified: false,
  };

  try {
    return await User.create({ ...profile, email: emailFor() });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    // A parallel submission created the user for this number first
    const raced = await User.findOne(phoneLookupFilter(phone));
    if (raced) return raced;
    // The email was taken in the meantime: create the profile without it
    if (error.keyPattern?.email) return User.create(profile);
    // Any other unique index (e.g. a non-sparse firebaseUid index) is a server
    // fault, not "already registered": don't let it surface as a bare 409.
    console.error('[event-lead] could not create website user', error.keyPattern, error);
    throw new AppError('We could not complete your registration. Please try again later.', 500);
  }
};

/** True when the user already holds an active registration for the event. */
export const isRegisteredForEvent = async (
  eventId: mongoose.Types.ObjectId,
  userId: mongoose.Types.ObjectId
): Promise<boolean> =>
  !!(await EventResult.exists({ eventId, userId, status: { $in: [...ACTIVE_PARTICIPANT_STATUSES] } }));

/**
 * Registers the user for the event the same way the app's Join does, so the
 * app shows it as Registered. A cancelled registration is reactivated.
 */
export const registerUserForEvent = async (
  eventId: mongoose.Types.ObjectId,
  userId: mongoose.Types.ObjectId
): Promise<void> => {
  const existing = await EventResult.findOne({ eventId, userId });
  if (existing && (ACTIVE_PARTICIPANT_STATUSES as readonly string[]).includes(existing.status)) {
    throw new AppError('This mobile number is already registered for this event', 409);
  }

  // Take a slot first: refused when Max Participants is reached
  if (!(await reserveEventSlot(eventId))) {
    throw new AppError(EVENT_FULL_MESSAGE, 400);
  }
  try {
    if (existing) {
      existing.set({
        status: 'joined',
        checkedInAt: null,
        noShowAt: null,
        participantCode: existing.participantCode || (await generateParticipantCode(String(eventId))),
      });
      await existing.save();
    } else {
      await EventResult.create({
        eventId,
        userId,
        status: 'joined',
        participantCode: await generateParticipantCode(String(eventId)),
      });
    }
  } catch (error) {
    await releaseEventSlot(eventId);
    throw error;
  }

  await incrementStatsOnJoin(String(userId));
};
