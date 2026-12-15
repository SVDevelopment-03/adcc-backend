import mongoose from 'mongoose';
import User from '@/models/user.model';
import { formatUaeDateTime } from '@/utils/event-date';
import { SupportedLanguage } from '@/utils/localization';

/** Notification text: a plain string (same for everyone) or English + Arabic. */
export type LocalizedText = string | { en: string; ar?: string };

/** The text for one recipient: Arabic when they use the app in Arabic and an Arabic text exists. */
export function pickText(text: LocalizedText, lang: SupportedLanguage): string {
  if (typeof text === 'string') return text;
  return lang === 'ar' && text.ar?.trim() ? text.ar : text.en;
}

/** Arabic name of a record when it has one, else its English name. */
export const arOr = (ar: unknown, en: unknown): string => {
  const value = typeof ar === 'string' ? ar.trim() : '';
  return value || String(en ?? '');
};

/** formatUaeDateTime in the recipient's language (UAE time). */
export function formatUaeDateTimeIn(date: Date, lang: SupportedLanguage): string {
  if (lang !== 'ar') return formatUaeDateTime(date);
  return date.toLocaleString('ar-AE', {
    timeZone: 'Asia/Dubai',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

// Last language saved per user in this process, so a request only writes when it changes.
const knownLanguage = new Map<string, SupportedLanguage>();

/**
 * Remember the language a signed-in user runs the app in (its x-language header),
 * so push notifications reach them in that language.
 */
export function rememberUserLanguage(userId: string | undefined, lang: SupportedLanguage): void {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) return;
  if (knownLanguage.get(userId) === lang) return;
  knownLanguage.set(userId, lang);
  User.updateOne({ _id: userId }, { $set: { language: lang } }).catch((error) => {
    knownLanguage.delete(userId);
    console.error('[notification-language] save failed', error?.message ?? error);
  });
}
