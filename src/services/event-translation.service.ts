import { translateToArabic } from '@/services/translation.service';

/**
 * Auto-fills the Arabic copies of an event's English text.
 *
 * Rules (per field):
 *  - Arabic empty, or just a copy of the English  -> machine-translate it.
 *  - English changed, Arabic untouched and it was machine-translated before
 *                                                 -> re-translate it.
 *  - Anything else (admin typed/edited Arabic)    -> keep the admin's Arabic.
 *
 * Fields that hold machine translations are listed in `autoTranslatedFields`
 * so a later English edit knows it may replace them. If translation fails the
 * English text is used, so saving an event never breaks.
 *
 * Events created before auto-translation existed have no
 * `autoTranslatedFields` at all. They are left as they were: editing them
 * keeps the old behaviour (empty Arabic falls back to a copy of the English)
 * and nothing is machine-translated. Admins can still use the dashboard's
 * "Translate to Arabic" button on them.
 */

export const EVENT_TRANSLATABLE_FIELDS = ['title', 'description', 'address'] as const;
type EventField = (typeof EVENT_TRANSLATABLE_FIELDS)[number];

const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const isCopyOrEmpty = (en: string, ar: string) => !ar || ar === en;

type PreviousEvent = Record<string, any> | null | undefined;

/** True for events saved before auto-translation (no marker list stored). */
export const isLegacyEvent = (previous?: PreviousEvent): boolean =>
  !!previous && !Array.isArray(previous.autoTranslatedFields);

/** Old behaviour: an empty Arabic field becomes a copy of the English. */
const applyLegacyArabicFallback = (data: Record<string, any>) => {
  for (const field of EVENT_TRANSLATABLE_FIELDS) {
    const arField = `${field}Ar`;
    if (data[field] && !data[arField]) data[arField] = data[field];
  }
  if (Array.isArray(data.schedule)) {
    data.schedule = data.schedule.map((item: Record<string, any>) => ({
      ...item,
      titleAr: item.titleAr || item.title,
      descriptionAr: item.descriptionAr || item.description,
    }));
  }
  delete data.autoTranslatedFields;
  return data;
};

/** Mutates `data` (the create/update payload). Returns it for convenience. */
export const applyEventArabicTranslations = async (
  data: Record<string, any>,
  previous?: PreviousEvent
): Promise<Record<string, any>> => {
  if (isLegacyEvent(previous)) return applyLegacyArabicFallback(data);

  const prevAuto = new Set<string>(
    Array.isArray(previous?.autoTranslatedFields) ? previous!.autoTranslatedFields : []
  );
  const nextAuto = new Set<string>(prevAuto);
  const jobs: Promise<void>[] = [];

  for (const field of EVENT_TRANSLATABLE_FIELDS) {
    const arField = `${field}Ar`;
    const touched = field in data || arField in data;
    if (previous && !touched) continue; // update that doesn't involve this field

    const prevEn = asText(previous?.[field]);
    const prevAr = asText(previous?.[arField]);
    const en = field in data ? asText(data[field]) : prevEn;
    const ar = arField in data ? asText(data[arField]) : prevAr;

    if (!en) continue;

    const englishChanged = !!previous && en !== prevEn;
    const arabicUntouched = !!previous && ar === prevAr;
    const needs =
      isCopyOrEmpty(en, ar) || (englishChanged && arabicUntouched && prevAuto.has(field));

    if (!needs) {
      // Admin-provided Arabic: never overwrite it later.
      if (!previous || ar !== prevAr) nextAuto.delete(field);
      continue;
    }

    jobs.push(
      translateToArabic(en).then((translated) => {
        data[arField] = translated || en;
        nextAuto.add(field as EventField);
      })
    );
  }

  if (Array.isArray(data.schedule)) {
    const prevSchedule: any[] = Array.isArray(previous?.schedule) ? previous!.schedule : [];
    data.schedule = data.schedule.map((item: Record<string, any>) => ({ ...item }));

    data.schedule.forEach((item: Record<string, any>, index: number) => {
      const prevItem = prevSchedule[index];
      for (const field of ['title', 'description'] as const) {
        const arField = `${field}Ar`;
        const en = asText(item[field]);
        const ar = asText(item[arField]);
        if (!en || !isCopyOrEmpty(en, ar)) continue;

        // Same text as before at this position: reuse the existing Arabic.
        const prevAr = asText(prevItem?.[arField]);
        if (prevItem && asText(prevItem[field]) === en && prevAr && prevAr !== en) {
          item[arField] = prevAr;
          continue;
        }

        jobs.push(
          translateToArabic(en).then((translated) => {
            item[arField] = translated || en;
          })
        );
      }
    });
  }

  await Promise.all(jobs);
  data.autoTranslatedFields = Array.from(nextAuto);
  return data;
};
