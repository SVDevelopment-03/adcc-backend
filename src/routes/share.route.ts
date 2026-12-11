import express from 'express';
import { getEventSharePage, getShareImage } from '@/controllers/share.controller';

const router = express.Router();

// Public: guests can share events too.
router.get('/image', getShareImage);
// Link-preview page for crawlers (nginx routes bots on /events/:slug here).
router.get('/events/:idOrSlug', getEventSharePage);

export default router;
