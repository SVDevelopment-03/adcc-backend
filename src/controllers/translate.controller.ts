import { Response } from 'express';
import { AuthRequest } from '@/middleware/auth.middleware';
import { asyncHandler } from '@/utils/async-handler';
import { sendSuccess } from '@/utils/response';
import { translateToArabic } from '@/services/translation.service';

/**
 * Translate English texts to Arabic for the dashboard "Translate to Arabic"
 * button. The admin reviews/edits the result before saving.
 * POST /v1/translate/arabic  { fields: { title: "...", description: "..." } }
 * -> { translations: { title: "...", description: "..." } }
 *
 * A field that can't be translated (empty, already Arabic, service down) is
 * omitted from `translations`.
 */
export const translateTextsToArabic = asyncHandler(async (req: AuthRequest, res: Response) => {
  // A translation preview changes no data, so keep it out of the admin audit log.
  (req as any).auditLogged = true;

  const fields = (req.body?.fields ?? {}) as Record<string, string>;
  const translations: Record<string, string> = {};

  await Promise.all(
    Object.entries(fields).map(async ([key, text]) => {
      const translated = await translateToArabic(text);
      if (translated) translations[key] = translated;
    })
  );

  sendSuccess(res, { translations }, 'Translated');
});
