import { Request, Response } from 'express';
import sharp from 'sharp';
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
 * Downloads an image from an allowed host (our S3 bucket). Throws AppError
 * (400 not allowed, 404 not an image, 413 too large, 502 unreachable).
 */
const fetchAllowedImage = async (raw: string): Promise<{ buffer: Buffer; contentType: string }> => {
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
    return { buffer, contentType };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('Could not load the image', 502);
  } finally {
    clearTimeout(timeout);
  }
};

/**
 * Returns an event image so the website can attach it to a share (Web Share
 * API needs the image bytes, and the S3 bucket sends no CORS headers).
 * GET /v1/share/image?url=<https://bucket.s3.region.amazonaws.com/...>
 */
export const getShareImage = asyncHandler(async (req: Request, res: Response) => {
  const raw = typeof req.query.url === 'string' ? req.query.url : '';
  const { buffer, contentType } = await fetchAllowedImage(raw);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.send(buffer);
});

// ─── Small preview images (WhatsApp skips preview images that are too large) ──

/** WhatsApp drops link-preview images much above ~300 KB; stay well under. */
const PREVIEW_MAX_BYTES = 280 * 1024;
const PREVIEW_MAX_SIDE = 1200;

type PreviewImage = { buffer: Buffer; width: number; height: number };

// Small in-memory cache: source image URL -> resized JPEG. Event banners change
// rarely; a new upload gets a new S3 URL, so stale entries are never served.
const previewCache = new Map<string, Promise<PreviewImage>>();
const PREVIEW_CACHE_LIMIT = 100;

const buildPreviewImage = async (sourceUrl: string): Promise<PreviewImage> => {
  const { buffer } = await fetchAllowedImage(sourceUrl);

  // Shrink (never enlarge), keep the whole banner (no cropping), re-encode as
  // JPEG; step down quality/size until it fits under the WhatsApp limit.
  const attempts: Array<{ side: number; quality: number }> = [
    { side: PREVIEW_MAX_SIDE, quality: 78 },
    { side: PREVIEW_MAX_SIDE, quality: 65 },
    { side: 1000, quality: 60 },
    { side: 800, quality: 55 },
  ];
  let last: PreviewImage | null = null;
  for (const { side, quality } of attempts) {
    const { data, info } = await sharp(buffer)
      .rotate()
      .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality, mozjpeg: true, progressive: true })
      .toBuffer({ resolveWithObject: true });
    last = { buffer: data, width: info.width, height: info.height };
    if (data.length <= PREVIEW_MAX_BYTES) break;
  }
  return last!;
};

const getPreviewImage = (sourceUrl: string): Promise<PreviewImage> => {
  const cached = previewCache.get(sourceUrl);
  if (cached) return cached;
  const job = buildPreviewImage(sourceUrl).catch((error) => {
    previewCache.delete(sourceUrl); // allow a retry later
    throw error;
  });
  if (previewCache.size >= PREVIEW_CACHE_LIMIT) {
    const oldest = previewCache.keys().next().value;
    if (oldest !== undefined) previewCache.delete(oldest);
  }
  previewCache.set(sourceUrl, job);
  return job;
};

/** Public address of this API, used for absolute og:image URLs. */
const apiBaseUrl = (req: Request): string => {
  const configured = (process.env.PUBLIC_API_URL || '').replace(/\/$/, '');
  if (configured) return configured;
  const host = req.get('host') || '';
  const isLocal = /^(localhost|127\.0\.0\.1)(:|$)/i.test(host);
  // A local Host header is only trusted for requests made on this machine
  // (local development). Behind a proxy that drops the Host header, the
  // client is remote, so fall through to the public address below.
  const fromThisMachine = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip || '');
  if (host && isLocal && fromThisMachine) return `${req.protocol}://${host}`;
  if (host && isLocal) return 'https://api.adcyclingclub.ae';
  if (host && !/^\d+\.\d+\.\d+\.\d+(:\d+)?$/.test(host)) return `https://${host}`;
  return 'https://api.adcyclingclub.ae';
};

const eventImageSource = (event: any): string =>
  event?.mainImage || event?.eventImage || event?.galleryImages?.[0] || '';

const eventSelectFilter = (idOrSlug: string): Record<string, unknown> => ({
  ...idOrSlugFilter(idOrSlug),
  status: { $ne: 'Draft' },
  $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
});

/**
 * The event banner, resized for link previews (max 1200px, < 280 KB JPEG).
 * GET /v1/share/events/:idOrSlug/image.jpg
 */
export const getEventPreviewImage = asyncHandler(async (req: Request, res: Response) => {
  const idOrSlug = String(req.params.idOrSlug || '').trim();
  const event: any = idOrSlug
    ? await Event.findOne(eventSelectFilter(idOrSlug)).select('mainImage eventImage galleryImages').lean()
    : null;
  const source = eventImageSource(event);
  if (!source) throw new AppError('Image not found', 404);

  const preview = await getPreviewImage(source);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', String(preview.buffer.length));
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.send(preview.buffer);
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

  const event: any = idOrSlug
    ? await Event.findOne(eventSelectFilter(idOrSlug))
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
  const source = event ? eventImageSource(event) : '';

  // Point previews at the small copy (WhatsApp skips large images). Building it
  // here also tells us its size. On any failure, fall back to the original.
  let image = source;
  let imageMeta: string[][] = [];
  if (source) {
    try {
      const preview = await getPreviewImage(source);
      const key = encodeURIComponent(event.slug || String(event._id));
      image = `${apiBaseUrl(req)}/v1/share/events/${key}/image.jpg`;
      imageMeta = [
        ['og:image:type', 'image/jpeg'],
        ['og:image:width', String(preview.width)],
        ['og:image:height', String(preview.height)],
      ];
    } catch (error) {
      console.error('[share] preview image failed, using original', error);
    }
  }

  const meta = [
    ['og:type', 'website'],
    ['og:site_name', 'Abu Dhabi Cycling Club'],
    ['og:title', title],
    ['og:description', description],
    ['og:url', pageUrl],
    ['og:locale', lang === 'ar' ? 'ar_AE' : 'en_GB'],
    ...(image
      ? [['og:image', image], ['og:image:secure_url', image], ...imageMeta, ['og:image:alt', title]]
      : []),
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
