import { Router } from 'express';
import exampleRoutes from './example.route';
import authRoutes from './auth.route';
import communityRoutes from './community.route';
import communityPostRoutes from './community-post.module';
import communityRideRoutes from './community-ride.route';
import eventRoutes from './event.route';
import challengeRoutes from './challenge.route';
import badgeRoutes from './badge.route';
import trackRoutes from './track.route';
import uploadRoutes from './upload.route';
import storeRoutes from './store.route';
import merchandiseRoutes from './merchandise.route';
import storeCompatRoutes from './store-compat.route';
import userRoutes from './user.route';
import feedPostRoutes, { publicFeedRouter } from './feed-post.route';
import globalSettingRoutes from './global-setting.route';
import pushNotificationRoutes from './push-notification.route';
import rbacRoutes from './rbac.route';
import dashboardRoutes from './dashboard.route';
import adminNotificationRoutes from './admin-notification.route';
import appConfigRoutes from './app-config.route';
import newsletterSubscriptionRoutes from './newsletter-subscription.route';
import bannerRoutes from './banner.route';
import bannerArRoutes from './banner-ar.route';
import productBannerRoutes from './product-banner.route';
import productBannerArRoutes from './product-banner-ar.route';
import lookupRoutes from './lookup.route';
import otpRoutes from './otp.route';
import translateRoutes from './translate.route';
import shareRoutes from './share.route';
import { publicFormLimiter } from '@/middleware/rate-limit.middleware';
import debugRoutes from './debug.route';
import { getStaticData } from '@/controllers/lookup.controller';
import newsRoutes from './news.route';
import mediaRoutes from './media.route';
import contactMessageRoutes from './contact-message.route';
import laffahRideRegistrationRoutes from './laffah-ride-registration.route';
import auditLogRoutes from './audit-log.route';
import splashRoutes from './splash.route';
import partnerRoutes from './partner.route';
import pageSectionRoutes from './page-section.route';
import siteRoutes from './site.route';
import publicStatsRoutes from './public-stats.route';
const router = Router();

// Register all routes
router.use('/auth', authRoutes);
router.use('/examples', exampleRoutes);
router.use('/communities', communityRoutes);
router.use('/communities/:communityId/community-posts', communityPostRoutes);
router.use('/community-rides', communityRideRoutes);
router.use('/events', eventRoutes);
router.use('/translate', translateRoutes);
router.use('/share', shareRoutes);
router.use('/challenges', challengeRoutes);
router.use('/badges', badgeRoutes);
router.use('/tracks', trackRoutes);
router.use('/uploads', uploadRoutes);
router.use('/store', storeRoutes);
router.use('/merchandise', merchandiseRoutes);
router.use('/items', storeCompatRoutes);
router.use('/user', userRoutes);
router.use('/feed', publicFeedRouter);
router.use('/feed-posts', feedPostRoutes);
router.use('/settings', globalSettingRoutes);
router.use('/push-notifications', pushNotificationRoutes);
router.use('/otp', otpRoutes);
router.use('/debug', debugRoutes);
router.use('/rbac', rbacRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/admin-notifications', adminNotificationRoutes);
router.use('/app-config', appConfigRoutes);
router.use('/app-banners', bannerRoutes);
router.use('/app-banners-ar', bannerArRoutes);
// Backward-compatible aliases for older frontend bundles that call /banner
router.use('/banner', bannerRoutes);
router.use('/banner-ar', bannerArRoutes);
router.use('/product-banners', productBannerRoutes);
router.use('/product-banners-ar', productBannerArRoutes);
router.use('/newsletter-subscriptions', publicFormLimiter, newsletterSubscriptionRoutes);
router.use('/lookups', lookupRoutes);
// Consolidated static data endpoint used by clients to fetch all dashboard-managed
// lookup lists (cities, countries, event categories, etc.) with both English
// and Arabic labels. Example: GET /v1/static-data
router.get('/static-data', getStaticData);
router.use('/news', newsRoutes);
router.use('/media', mediaRoutes);
router.use('/contact', publicFormLimiter, contactMessageRoutes);
router.use('/laffah-ride-registrations', publicFormLimiter, laffahRideRegistrationRoutes);
router.use('/audit-logs', auditLogRoutes);
router.use('/splash', splashRoutes);
router.use('/partners', partnerRoutes);
router.use('/pages', pageSectionRoutes);
router.use('/site', siteRoutes);
// Live counts for the public site (About Us stats)
router.use('/public', publicStatsRoutes);

// Add more routes here as you create them
// router.use('/users', userRoutes);
// router.use('/vendors', vendorRoutes);

export default router;
