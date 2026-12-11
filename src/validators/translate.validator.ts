import { z } from 'zod';

export const translateTextsSchema = z
  .object({
    fields: z
      .record(z.string(), z.string().max(5000, 'Text is too long to translate'))
      .refine((value) => Object.keys(value).length > 0, 'Nothing to translate')
      .refine((value) => Object.keys(value).length <= 30, 'Too many fields'),
  })
  .strict();
