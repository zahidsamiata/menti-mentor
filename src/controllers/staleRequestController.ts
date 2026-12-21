/**
 * PN-16 (KARAR-98 EVET) — yönetici paneli: yanıt bekleyen mesaj talepleri uyarı listesi.
 *
 * Güvenlik: route seviyesinde requireTenant (oturum + aktif üyelik) + requireRole('ADMIN')
 * (rol TenantMembership.role'den gelir). Her sorgu req.tenant.tenantId ile süzülür → başka kurumun
 * konuşması listelenmez, yoksayılamaz (404). Kimlik oturumdan (req.auth), istek gövdesinden değil.
 *
 * "Mentöre mesaj" eylemi yeni uç AÇMAZ: mevcut POST /api/admin/users/:id/nudge (mesajlı, spam-limitli,
 * denetim loglu, e-posta) kullanılır (PN-17).
 */

import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { validateRequest } from '../middleware/validate.js';
import {
  dismissStaleRequest, listStaleMeetingRequests, listStaleRequests, MENTOR_REMINDER_CONFIG,
} from '../services/mentorResponseReminder.js';

const StaleRequestParamsSchema = z.object({ conversationId: z.string().trim().min(1).max(64) });
const EmptyBodySchema = z.object({}).strict();

/** GET /api/admin/stale-requests */
export async function getStaleRequests(req: RequestWithTenant, res: Response) {
  // TT-03b: bekleyen görüşme (randevu) talepleri ayrı listede — `items` (mesaj talepleri) şekli korunur.
  const [items, meetingItems] = await Promise.all([
    listStaleRequests(req.tenant.tenantId),
    listStaleMeetingRequests(req.tenant.tenantId),
  ]);
  return res.json({ thresholdDays: MENTOR_REMINDER_CONFIG.escalateAfterDays, items, meetingItems });
}

/** POST /api/admin/stale-requests/:conversationId/dismiss — "yoksay" (idempotent). */
export async function postDismissStaleRequest(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const params = validateRequest(StaleRequestParamsSchema, req.params, res);
  if (!params.success) return params.response;
  const body = validateRequest(EmptyBodySchema, req.body ?? {}, res);
  if (!body.success) return body.response;

  const outcome = await dismissStaleRequest({
    tenantId:       req.tenant.tenantId,
    conversationId: params.data.conversationId,
    byUserId:       req.auth.userId,
  });
  if (outcome === 'not_found') {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Talep bulunamadı.' });
  }
  return res.json({ ok: true, conversationId: params.data.conversationId });
}
