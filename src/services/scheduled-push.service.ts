import PushCampaign from '@/models/push-campaign.model';
import { performBroadcast } from '@/controllers/push-notification.controller';

const SWEEP_INTERVAL_MS = 30 * 1000;
const STARTED_FLAG = '__adccScheduledPushSchedulerStarted';

const withoutUndefined = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/**
 * Takes one due campaign. The status flip to 'sending' is atomic, so with several server
 * instances each campaign is still sent exactly once.
 */
const claimNextDue = () =>
  PushCampaign.findOneAndUpdate(
    { status: 'scheduled', scheduledAt: { $lte: new Date() } },
    { $set: { status: 'sending' } },
    { sort: { scheduledAt: 1 }, returnDocument: 'after' }
  ).lean();

const sendDueCampaigns = async () => {
  for (let c = await claimNextDue(); c; c = await claimNextDue()) {
    try {
      const outcome = await performBroadcast(
        {
          title: c.title,
          body: c.body,
          url: c.url,
          image: c.image,
          actions: c.actions,
          audienceType: c.audienceType,
          deliveryType: c.deliveryType,
          selectedUserIds: (c.selectedUserIds ?? []).join(','),
          externalEmails: c.externalEmails,
          communityId: c.communityId,
        },
        c._id as any
      );

      if (!outcome.delivered) {
        // Nobody to send to (e.g. the audience is empty now): hand it back to the admin
        await PushCampaign.updateOne(
          { _id: c._id },
          { $set: { status: 'draft', lastError: `Scheduled send skipped: ${outcome.message}` }, $unset: { scheduledAt: 1 } }
        );
        continue;
      }

      await PushCampaign.updateOne(
        { _id: c._id },
        {
          $set: { ...withoutUndefined(outcome.record ?? {}), status: 'sent', sentAt: new Date() },
          $unset: { lastError: 1 },
        }
      );
    } catch (err: any) {
      console.error('[push] scheduled send failed', String(c._id), err?.message ?? err);
      await PushCampaign.updateOne(
        { _id: c._id },
        {
          $set: { status: 'draft', lastError: `Scheduled send failed: ${err?.message || 'Unknown error'}` },
          $unset: { scheduledAt: 1 },
        }
      ).catch(() => undefined);
    }
  }
};

const STUCK_SENDING_MS = 15 * 60 * 1000;

/**
 * A campaign stuck in 'sending' means the server stopped mid-send. Some users may already have it,
 * so it isn't resent automatically; it goes back to drafts for an admin to check.
 */
const releaseInterruptedSends = () =>
  PushCampaign.updateMany(
    { status: 'sending', updatedAt: { $lt: new Date(Date.now() - STUCK_SENDING_MS) } },
    {
      $set: { status: 'draft', lastError: 'The server restarted while this was being sent. Some users may already have received it.' },
      $unset: { scheduledAt: 1 },
    }
  );

export function startScheduledPushScheduler(): void {
  if ((globalThis as any)[STARTED_FLAG]) return;
  (globalThis as any)[STARTED_FLAG] = true;

  let running = false;
  const runSweep = async () => {
    if (running) return; // a large send can take longer than the interval
    running = true;
    try {
      await releaseInterruptedSends();
      await sendDueCampaigns();
    } catch (error) {
      console.error('[push] scheduled send sweep failed', error);
    } finally {
      running = false;
    }
  };

  void runSweep();
  setInterval(runSweep, SWEEP_INTERVAL_MS);
}
