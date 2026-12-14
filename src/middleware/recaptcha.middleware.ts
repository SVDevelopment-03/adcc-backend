import { Request, Response, NextFunction } from 'express';
import { AppError } from '../utils/app-error';

const VERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';

/** Shown to the user (the website matches on "reCAPTCHA" to show its own translated text). */
export const RECAPTCHA_FAILED_MESSAGE = 'reCAPTCHA verification failed. Please try again.';

/**
 * Verifies a Google reCAPTCHA v2 ("I'm not a robot") token sent by a public
 * form as `recaptchaToken` in the body, then removes it so controllers never
 * see it.
 *
 * Needs RECAPTCHA_SECRET_KEY in the environment. Without it, production
 * refuses the request (so a missing key can't silently switch protection off),
 * while local development lets it through with a warning.
 */
export const verifyRecaptcha = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
  const token = typeof req.body?.recaptchaToken === 'string' ? req.body.recaptchaToken.trim() : '';
  if (req.body) delete req.body.recaptchaToken;

  const secret = process.env.RECAPTCHA_SECRET_KEY?.trim();
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[RECAPTCHA] RECAPTCHA_SECRET_KEY is not set; rejecting protected form submission.');
      return next(new AppError('Form protection is not configured. Please try again later.', 503));
    }
    console.warn('[RECAPTCHA] RECAPTCHA_SECRET_KEY is not set; skipping verification (non-production).');
    return next();
  }

  if (!token) return next(new AppError(RECAPTCHA_FAILED_MESSAGE, 400));

  try {
    const body = new URLSearchParams({ secret, response: token });
    if (req.ip) body.set('remoteip', req.ip);

    const response = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const result = (await response.json()) as { success?: boolean; 'error-codes'?: string[] };

    if (!result.success) {
      console.warn('[RECAPTCHA] Verification rejected:', result['error-codes']?.join(', ') || 'unknown');
      return next(new AppError(RECAPTCHA_FAILED_MESSAGE, 400));
    }
    return next();
  } catch (err) {
    console.error('[RECAPTCHA] Could not reach Google to verify token:', (err as Error)?.message);
    return next(new AppError(RECAPTCHA_FAILED_MESSAGE, 400));
  }
};
