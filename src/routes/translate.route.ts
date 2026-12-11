import express from 'express';
import { authenticate } from '@/middleware/auth.middleware';
import { requireStaffPermission } from '@/middleware/rbac.middleware';
import { validate } from '@/middleware/validate.middleware';
import { translateTextsToArabic } from '@/controllers/translate.controller';
import { translateTextsSchema } from '@/validators/translate.validator';

const router = express.Router();

router.post(
  '/arabic',
  authenticate,
  requireStaffPermission('manage_events', 'admin.panel'),
  validate(translateTextsSchema),
  translateTextsToArabic
);

export default router;
