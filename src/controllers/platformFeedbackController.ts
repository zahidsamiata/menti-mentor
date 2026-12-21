/**
 * PN-12 (KARAR-44 C md.6) — genel öneri / hata bildirimi uçları.
 *
 *   POST /api/platform-feedback      → giriş yapmış her üye (requireTenant + requireAuth + hız sınırı)
 *   GET  /api/platform/feedback      → YALNIZ platform yöneticisi (platformRoutes: requirePlatformAdmin)
 *
 * Komşu uç karşılaştırması: kimlik + kurum OTURUMDAN (surveyController.respond ile aynı; gövdede
 * userId/tenantId gönderilse de `.strict()` reddeder). Liste şüphe bildirimi listesi gibi maskeli +
 * denetim izli (auditPlatformAction).
 */
import { z } from 'zod';
import type { Request, Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { validateRequest } from '../middleware/validate.js';
import { auditPlatformAction } from '../services/platformAudit.js';
import { parsePagination, REPORT_PAGE } from '../services/pagination.js';
import {
  createPlatformFeedback,
  listPlatformFeedback,
  PlatformFeedbackDailyLimitError,
  PLATFORM_FEEDBACK_DAILY_LIMIT,
  PLATFORM_FEEDBACK_MESSAGE_MAX,
  PLATFORM_FEEDBACK_MESSAGE_MIN,
} from '../services/platformFeedback.js';

const SubmitSchema = z.object({
  message: z
    .string()
    .trim()
    .min(PLATFORM_FEEDBACK_MESSAGE_MIN, `Lütfen en az ${PLATFORM_FEEDBACK_MESSAGE_MIN} karakter yazın.`)
    .max(PLATFORM_FEEDBACK_MESSAGE_MAX, `En fazla ${PLATFORM_FEEDBACK_MESSAGE_MAX} karakter yazabilirsiniz.`),
  // Yol serbest gelir; saklamadan önce sanitizePagePath süzer (sorgu dizesi atılır, geçersizse null).
  pagePath: z.string().max(2000).nullable().optional(),
}).strict();

export async function submitPlatformFeedback(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const parsed = validateRequest(SubmitSchema, req.body ?? {}, res);
  if (!parsed.success) return parsed.response;

  try {
    const created = await createPlatformFeedback({
      userId: req.auth.userId,
      tenantId: req.tenant.tenantId,
      message: parsed.data.message,
      pagePath: parsed.data.pagePath ?? null,
    });
    return res.status(201).json({ id: created.id, message: 'Teşekkürler, bildiriminiz platform ekibine iletildi.' });
  } catch (err) {
    if (err instanceof PlatformFeedbackDailyLimitError) {
      return res.status(429).json({
        error: 'GUNLUK_SINIR',
        message: `Bir günde en fazla ${PLATFORM_FEEDBACK_DAILY_LIMIT} bildirim gönderebilirsiniz. Lütfen yarın tekrar deneyin.`,
      });
    }
    throw err;
  }
}

export async function listPlatformFeedbackForAdmin(req: Request, res: Response) {
  const page = parsePagination(req.query['limit'], req.query['offset'], REPORT_PAGE);
  const { items, total } = await listPlatformFeedback(page);
  // KVKK: platform yöneticisi kişilerin yazdığı serbest metni görüntüledi → denetim izi (yalnız sayı).
  await auditPlatformAction('VIEW_PLATFORM_FEEDBACK', req, { count: items.length });
  return res.json({ items, total, limit: page.limit, offset: page.offset });
}
