import { Request, Response } from 'express';
import { asyncHandler } from '@/utils/async-handler';
import { AppError } from '@/utils/app-error';
import Event from '@/models/event.model';
import { idOrSlugFilter } from '@/utils/slug';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

/**
 * Hosts we are willing to fetch from: only our own S3 bucket (plus any extra
 * hosts, e.g. a CDN, listed in SHARE_IMAGE_EXTRA_HOSTS). This keeps the
 * endpoint from being usable as an open proxy.
 */
const allowedHosts = (): Set<string> => {
  const hosts = new Set<string>();
  const bucket = process.env.AWS_S3_BUCKET || process.env.AWS_BUCKET_NAME;
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (bucket) {
    hosts.add(`${bucket}.s3.amazonaws.com`.toLowerCase());
    if (region) hosts.add(`${bucket}.s3.${region}.amazonaws.com`.toLowerCase());
  }
  (process.env.SHARE_IMAGE_EXTRA_HOSTS || '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
    .forEach((host) => hosts.add(host));
  return hosts;
};

/**
 * Returns an event image so the website can attach it to a share (Web Share
 * API needs the image bytes, and the S3 bucket sends no CORS headers).
 * GET /v1/share/image?url=<https://bucket.s3.region.amazonaws.com/...>
 */
export const getShareImage = asyncHandler(async (req: Request, res: Response) => {
  const raw = typeof req.query.url === 'string' ? req.query.url : '';
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    throw new AppError('A valid image url is required', 400);
  }
  if (target.protocol !== 'https:' || !allowedHosts().has(target.hostname.toLowerCase())) {
    throw new AppError('This image cannot be shared', 400);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const upstream = await fetch(target, { signal: controller.signal, redirect: 'error' });
    const contentType = upstream.headers.get('content-type') || '';
    if (!upstream.ok || !contentType.startsWith('image/')) {
      throw new AppError('Image not found', 404);
    }
    const declared = Number(upstream.headers.get('content-length') || 0);
    if (declared > MAX_IMAGE_BYTES) throw new AppError('Image is too large to share', 413);

    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (buffer.length > MAX_IMAGE_BYTES) throw new AppError('Image is too large to share', 413);

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.send(buffer);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('Could not load the image', 502);
  } finally {
    clearTimeout(timeout);
  }
});

// ─── Link previews (WhatsApp, Facebook, X, LinkedIn, Telegram, Slack...) ─────

const siteUrl = () => (process.env.FRONTEND_BASE_URL || 'https://adcyclingclub.ae').replace(/\/$/, '');

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const intlLocale = (lang: string) => (lang === 'ar' ? 'ar-AE-u-nu-latn' : 'en-GB');

const formatPreviewDate = (value: unknown, lang: string) => {
  if (!value) return '';
  const date = new Date(value as string);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(intlLocale(lang), {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Dubai',
  }).format(date);
};

const formatPreviewTime = (value: unknown, lang: string) => {
  const raw = typeof value === 'string' ? value.trim() : '';
  const match = raw.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return raw;
  const date = new Date(Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])));
  return new Intl.DateTimeFormat(intlLocale(lang), {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'UTC',
  }).format(date);
};

/**
 * HTML page with Open Graph tags for one event, so a shared event link shows
 * a preview card (image, title, date & time). Crawlers are routed here by the
 * web server (nginx) for /events/:slug; people who open it are sent on to the
 * real event page.
 * GET /v1/share/events/:idOrSlug[?lang=ar]
 */
export const getEventSharePage = asyncHandler(async (req: Request, res: Response) => {
  const idOrSlug = String(req.params.idOrSlug || '').trim();
  const lang = String(req.query.lang || '').toLowerCase() === 'ar' ? 'ar' : 'en';
  const base = siteUrl();

  const filter: Record<string, unknown> = {
    ...idOrSlugFilter(idOrSlug),
    status: { $ne: 'Draft' },
    $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
  };
  const event: any = idOrSlug
    ? await Event.findOne(filter)
        .select('title titleAr slug eventDate eventTime endTime city address addressAr mainImage eventImage galleryImages')
        .lean()
    : null;

  const pageUrl = event
    ? `${base}/events/${encodeURIComponent(event.slug || String(event._id))}`
    : `${base}/events`;

  const title =
    (event && ((lang === 'ar' && event.titleAr) || event.title)) || 'Abu Dhabi Cycling Club';
  const date = event ? formatPreviewDate(event.eventDate, lang) : '';
  const start = event ? formatPreviewTime(event.eventTime, lang) : '';
  const end = event ? formatPreviewTime(event.endTime, lang) : '';
  const time = start && end ? `${start} – ${end}` : start;
  const place = event ? (lang === 'ar' && event.addressAr) || event.city || event.address || '' : '';
  const description = [date, time, place].filter(Boolean).join(' · ');
  const image = event ? event.mainImage || event.eventImage || event.galleryImages?.[0] || '' : '';

  const meta = [
    ['og:type', 'website'],
    ['og:site_name', 'Abu Dhabi Cycling Club'],
    ['og:title', title],
    ['og:description', description],
    ['og:url', pageUrl],
    ['og:locale', lang === 'ar' ? 'ar_AE' : 'en_GB'],
    ...(image ? [['og:image', image], ['og:image:secure_url', image], ['og:image:alt', title]] : []),
  ]
    .map(([property, content]) => `<meta property="${property}" content="${escapeHtml(content)}">`)
    .join('\n    ');

  const html = `<!DOCTYPE html>
<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">
  <head>
    <meta charset="utf-8">
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}">
    ${meta}
    <meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
    <meta name="twitter:title" content="${escapeHtml(title)}">
    <meta name="twitter:description" content="${escapeHtml(description)}">
    ${image ? `<meta name="twitter:image" content="${escapeHtml(image)}">` : ''}
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
    <meta http-equiv="refresh" content="0; url=${escapeHtml(pageUrl)}">
  </head>
  <body>
    <p><a href="${escapeHtml(pageUrl)}">${escapeHtml(title)}</a></p>
  </body>
</html>`;

  res.status(event ? 200 : 404);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=600');
  res.send(html);
});
