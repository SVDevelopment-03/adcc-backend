import dayjs from 'dayjs';
import { createEvent as createIcsEvent } from 'ics';
import Challenge from '@/models/challenge.model';
import User from '@/models/user.model';
import Event from '@/models/event.model';
import EventResult from '@/models/eventResult.model';
import EventLead from '@/models/event-lead.model';
import emailService from '@/services/email.service';
import { announcementEmail } from '@/services/emailTemplates';

/**
 * Emails sent to a rider when they join or leave an event, community or challenge.
 * All of them use the announcement (push notification) layout and are best-effort:
 * a failed send is logged and never fails the request that triggered it.
 */

type MailVars = Parameters<typeof announcementEmail>[0];
type Attachment = { filename: string; content: string; contentType?: string };

const getSiteUrl = () => (process.env.FRONTEND_BASE_URL || 'https://adcyclingclub.ae').replace(/\/$/, '');

const formatDate = (d?: Date | string | null, format = 'dddd, D MMMM YYYY') => (d ? dayjs(d).format(format) : '');

/** Send to this address/name instead of the ones on the user's profile. */
type Recipient = { email?: string | null; name?: string | null };

async function sendToUser(
  tag: string,
  userId: string,
  build: (name: string) => { mail: MailVars; attachments?: Attachment[] },
  recipient?: Recipient
): Promise<void> {
  try {
    const user = await User.findById(userId).select('fullName email').lean();
    const email = recipient?.email?.trim() || ((user as any)?.email as string | undefined);
    if (!email) return;

    const name = recipient?.name?.trim() || (user as any)?.fullName?.trim() || 'Member';
    const { mail: vars, attachments } = build(name);
    const mail = announcementEmail(vars);
    await emailService.sendEmail({ to: [email], subject: mail.subject, text: mail.text, html: mail.html, attachments });
  } catch (err: any) {
    console.error(`[participation-email] ${tag} failed`, err?.message ?? err);
  }
}

function buildEventIcs(event: EventInfo): Attachment[] {
  if (!event.eventDate) return [];
  try {
    const d = new Date(event.eventDate);
    // The start time lives in eventTime ("HH:mm"); written as a floating local time so
    // calendars show it exactly as the club published it.
    const timeMatch = /^(\d{1,2}):(\d{2})/.exec(event.eventTime || '');
    const day = dayjs(event.eventDate);
    const start = timeMatch
      ? {
          start: [day.year(), day.month() + 1, day.date(), Number(timeMatch[1]), Number(timeMatch[2])],
          startInputType: 'local',
          startOutputType: 'local',
        }
      : { start: [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()] };
    const { error, value } = createIcsEvent({
      ...start,
      duration: { minutes: 180 },
      title: event.title || 'Event',
      description: event.description || '',
      location: event.address || '',
    } as any);
    if (error || !value) return [];
    return [
      {
        filename: `${(event.title || 'event').replace(/[^a-z0-9]/gi, '_')}.ics`,
        content: value,
        contentType: 'text/calendar',
      },
    ];
  } catch (e) {
    console.error('[participation-email] ICS generation failed', (e as Error).message);
    return [];
  }
}

type EventInfo = {
  _id: unknown;
  slug?: string | null;
  title?: string | null;
  eventDate?: Date | string | null;
  eventTime?: string | null;
  address?: string | null;
  description?: string | null;
};

const eventUrl = (event: EventInfo) => `${getSiteUrl()}/events/${encodeURIComponent(String(event.slug || event._id))}`;

export function sendEventRegistrationEmail(params: {
  userId: string;
  event: EventInfo;
  /** Website form: the address/name the registrant typed, which may differ from their profile. */
  recipient?: Recipient;
}): Promise<void> {
  const { event } = params;
  const title = event.title || 'Event';
  return sendToUser('event registration', params.userId, (name) => {
    const attachments = buildEventIcs(event);
    const details = [
      event.eventDate ? `Date: ${formatDate(event.eventDate)}${event.eventTime ? `, ${event.eventTime}` : ''}` : '',
      event.address ? `Location: ${event.address}` : '',
    ].filter(Boolean);
    return {
      attachments,
      mail: {
        label: 'Event registration',
        title: `You're registered: ${title}`,
        body: [
          `Hi ${name},`,
          `Thanks for registering for ${title}. Your place is confirmed.`,
          details.join('\n'),
          attachments.length
            ? 'A calendar file is attached to this email so you can add the event to your calendar.'
            : '',
          'If your plans change, please cancel your registration from the event page in the DARRAJA app so your place can go to another rider.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        actions: [{ title: 'View event', action: eventUrl(event) }],
      },
    };
  }, params.recipient);
}

/**
 * Email every participant of an event (alongside the app's push for reminders,
 * cancellation and results), so riders who registered on the website and don't
 * have the app hear about it too. One email per rider, best-effort.
 *
 * Address: the profile email, or else the one typed on the website registration
 * form (it isn't saved on the profile when another account already holds it).
 */
export async function sendEventParticipantsEmail(params: {
  tag: string;
  eventId: string;
  statuses?: Array<'joined' | 'checked_in' | 'no_show' | 'completed'>;
  build: (name: string, event: EventInfo) => MailVars;
  /** Files attached to every email, e.g. a calendar file. */
  attachments?: (event: EventInfo) => Attachment[];
}): Promise<number> {
  try {
    const event = (await Event.findById(params.eventId)
      .select('title slug eventDate eventTime address description')
      .lean()) as EventInfo | null;
    if (!event) return 0;

    const statuses = params.statuses ?? (['joined', 'checked_in', 'no_show', 'completed'] as const);
    const rows = await EventResult.find({ eventId: params.eventId, status: { $in: statuses } }).select('userId').lean();
    const userIds = Array.from(new Set(rows.map((r: any) => String(r.userId))));
    if (userIds.length === 0) return 0;

    const [users, leads] = await Promise.all([
      User.find({ _id: { $in: userIds } }).select('fullName email').lean(),
      EventLead.find({ eventId: params.eventId, userId: { $in: userIds } })
        .select('userId email firstName lastName createdAt')
        .sort({ createdAt: -1 })
        .lean(),
    ]);
    const leadByUser = new Map<string, any>();
    for (const lead of leads as any[]) {
      if (!leadByUser.has(String(lead.userId))) leadByUser.set(String(lead.userId), lead);
    }

    const attachments = params.attachments?.(event);
    let sent = 0;
    for (const user of users as any[]) {
      const lead = leadByUser.get(String(user._id));
      const email = (user.email || lead?.email || '').trim();
      if (!email) continue;
      const name =
        user.fullName?.trim() || [lead?.firstName, lead?.lastName].filter(Boolean).join(' ').trim() || 'Member';
      try {
        const mail = announcementEmail(params.build(name, event));
        await emailService.sendEmail({ to: [email], subject: mail.subject, text: mail.text, html: mail.html, attachments });
        sent += 1;
      } catch (err: any) {
        console.error(`[participation-email] ${params.tag} failed for ${String(user._id)}`, err?.message ?? err);
      }
    }
    return sent;
  } catch (err: any) {
    console.error(`[participation-email] ${params.tag} failed`, err?.message ?? err);
    return 0;
  }
}

const eventWhen = (event: EventInfo) =>
  event.eventDate ? `${formatDate(event.eventDate)}${event.eventTime ? `, ${event.eventTime}` : ''}` : '';

export const sendEventReminderEmails = (eventId: string, kind: '24h' | '1h') =>
  sendEventParticipantsEmail({
    tag: `event reminder ${kind}`,
    eventId,
    build: (name, event) => {
      const title = event.title || 'Event';
      return {
        label: 'Event reminder',
        title: kind === '24h' ? `Tomorrow: ${title}` : `Starting in 1 hour: ${title}`,
        body: [
          `Hi ${name},`,
          kind === '24h'
            ? `A reminder that ${title} is tomorrow. Don't forget your helmet and gear!`
            : `${title} starts in 1 hour. Please head to the check-in point now.`,
          [eventWhen(event) && `Date: ${eventWhen(event)}`, event.address && `Location: ${event.address}`]
            .filter(Boolean)
            .join('\n'),
          kind === '24h'
            ? "Can't make it? Please cancel your registration from the event page in the DARRAJA app so your place can go to another rider."
            : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        actions: [{ title: 'View event', action: eventUrl(event) }],
      };
    },
  });

export const sendEventCancelledByClubEmails = (eventId: string) =>
  sendEventParticipantsEmail({
    tag: 'event cancelled by club',
    eventId,
    statuses: ['joined', 'checked_in'],
    build: (name, event) => {
      const title = event.title || 'Event';
      return {
        label: 'Event update',
        title: `Event cancelled: ${title}`,
        body: [
          `Hi ${name},`,
          `We're sorry to let you know that ${title}${event.eventDate ? ` on ${formatDate(event.eventDate)}` : ''} has been cancelled. We apologise for the inconvenience.`,
          'Your registration has been closed automatically; there is nothing you need to do.',
        ].join('\n\n'),
        actions: [{ title: 'Browse other events', action: `${getSiteUrl()}/events` }],
      };
    },
  });

export const sendEventPostponedEmails = (eventId: string) =>
  sendEventParticipantsEmail({
    tag: 'event postponed',
    eventId,
    statuses: ['joined', 'checked_in'],
    build: (name, event) => {
      const title = event.title || 'Event';
      return {
        label: 'Event update',
        title: `Event postponed: ${title}`,
        body: [
          `Hi ${name},`,
          `We'd like to let you know that ${title}${event.eventDate ? ` on ${formatDate(event.eventDate)}` : ''} has been postponed. We apologise for the inconvenience.`,
          "Your registration is still active and your place is kept. We'll let you know as soon as a new date is confirmed.",
        ].join('\n\n'),
        actions: [{ title: 'View event', action: eventUrl(event) }],
      };
    },
  });

export const sendEventRescheduledEmails = (eventId: string) =>
  sendEventParticipantsEmail({
    tag: 'event rescheduled',
    eventId,
    statuses: ['joined', 'checked_in'],
    attachments: buildEventIcs,
    build: (name, event) => {
      const title = event.title || 'Event';
      return {
        label: 'Event update',
        title: `New date confirmed: ${title}`,
        body: [
          `Hi ${name},`,
          `Good news: ${title} has a new date.`,
          [eventWhen(event) && `New date: ${eventWhen(event)}`, event.address && `Location: ${event.address}`]
            .filter(Boolean)
            .join('\n'),
          'Your registration has been carried over, so there is nothing you need to do. We look forward to seeing you there!',
        ]
          .filter(Boolean)
          .join('\n\n'),
        actions: [{ title: 'View event', action: eventUrl(event) }],
      };
    },
  });

export const sendEventResultsEmails = (eventId: string) =>
  sendEventParticipantsEmail({
    tag: 'event results',
    eventId,
    build: (name, event) => {
      const title = event.title || 'Event';
      return {
        label: 'Event results',
        title: `Results are in: ${title}`,
        body: [
          `Hi ${name},`,
          `Thanks for riding ${title}! The results have been published. Check your ranking and time on the results page.`,
        ].join('\n\n'),
        actions: [{ title: 'View results', action: `${eventUrl(event)}/results` }],
      };
    },
  });

export function sendEventCancellationEmail(params: {
  userId: string;
  event: EventInfo;
  reason?: string;
}): Promise<void> {
  const { event } = params;
  const title = event.title || 'Event';
  const reason = params.reason?.trim();
  return sendToUser('event cancellation', params.userId, (name) => ({
    mail: {
      label: 'Event registration',
      title: `Registration cancelled: ${title}`,
      body: [
        `Hi ${name},`,
        `Your registration for ${title}${event.eventDate ? ` on ${formatDate(event.eventDate)}` : ''} has been cancelled and your place has been released.`,
        reason ? `Reason you gave: ${reason}` : '',
        'Changed your mind? You can register again from the event page in the DARRAJA app for as long as registration is open.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      actions: [
        { title: 'View event', action: eventUrl(event) },
        { title: 'Browse events', action: `${getSiteUrl()}/events` },
      ],
    },
  }));
}

export function sendCommunityJoinedEmail(params: {
  userId: string;
  communityId: string;
  communityTitle?: string | null;
}): Promise<void> {
  const title = params.communityTitle || 'the community';
  return sendToUser('community joined', params.userId, (name) => ({
    mail: {
      label: 'Community membership',
      title: `Welcome to ${title}`,
      body: [
        `Hi ${name},`,
        `You are now a member of ${title}.`,
        "You will find the community's rides, events and challenges in the DARRAJA app, and we will let you know when something new is announced.",
      ].join('\n\n'),
      actions: [{ title: 'View community', action: `${getSiteUrl()}/communities/${params.communityId}` }],
    },
  }));
}

export function sendCommunityLeftEmail(params: {
  userId: string;
  communityId: string;
  communityTitle?: string | null;
}): Promise<void> {
  const title = params.communityTitle || 'the community';
  return sendToUser('community left', params.userId, (name) => ({
    mail: {
      label: 'Community membership',
      title: `You have left ${title}`,
      body: [
        `Hi ${name},`,
        `This confirms that you have left ${title}. You will no longer receive updates from this community.`,
        'Your ADCC account, your event registrations and your other communities are not affected.',
        'You are welcome back at any time. You can rejoin from the community page.',
      ].join('\n\n'),
      actions: [
        { title: 'View community', action: `${getSiteUrl()}/communities/${params.communityId}` },
        { title: 'Explore communities', action: `${getSiteUrl()}/communities` },
      ],
    },
  }));
}

export async function sendChallengeLeftEmail(params: { userId: string; challengeId: string }): Promise<void> {
  const challenge = await Challenge.findById(params.challengeId)
    .select('title endDate')
    .lean()
    .catch(() => null);
  if (!challenge) return;

  const title = challenge.title;
  const stillOpen = challenge.endDate && new Date(challenge.endDate).getTime() > Date.now();
  return sendToUser('challenge left', params.userId, (name) => ({
    mail: {
      label: 'Challenge registration',
      title: `You have left: ${title}`,
      body: [
        `Hi ${name},`,
        `This confirms that you have left ${title}. Your progress in this challenge is no longer being tracked.`,
        stillOpen
          ? `If you join again before the challenge ends on ${formatDate(challenge.endDate, 'D MMMM YYYY')}, your progress will start again from zero.`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      actions: [
        { title: 'View challenge', action: `${getSiteUrl()}/challenges/${params.challengeId}` },
        { title: 'Browse challenges', action: `${getSiteUrl()}/challenges` },
      ],
    },
  }));
}
