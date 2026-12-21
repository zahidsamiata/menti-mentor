/**
 * KARAR-79 A — zamanlanmış bakım işlerini (algoritma ağırlık ayarı + KVKK veri temizliği) ELLE
 * tetikleme yetkisi YALNIZ platform yöneticisindedir. Eskiden kurum yöneticisi kendi kurumu için
 * `POST /api/admin/cron/run-*` uçlarıyla tetikleyebiliyordu (AJ-17); veri silen temizlik işi kurum
 * yöneticisinin elinden alındı (arşiv: çatı `docs/arsiv/silinenler-2026-12-21.md` § KARAR-79).
 *
 * Kapsam: gövdede `tenantId` verilirse yalnız o kurum işlenir (AJ-17'deki kurum-kapsamlı servis
 * yolu aynen kullanılır; SystemLog bu yolda atlanır). Verilmezse haftalık otomatik cron ile aynı
 * platform-geneli çalışma yapılır.
 */
import { z } from 'zod';
import type { Request, Response } from 'express';
import { prisma } from '../db.js';
import { runWeeklyTuning, runWeeklyPurge } from '../services/cronScheduler.js';
import { logger } from '../services/logger.js';
import { validateRequest } from '../middleware/validate.js';

const ManualRunSchema = z.object({
  tenantId: z.string().min(1).max(64).optional(),
});

/** Gövdedeki isteğe bağlı kurum kimliğini doğrular; kurum yoksa 404 yazar ve null döner. */
async function resolveScope(req: Request, res: Response): Promise<{ tenantId?: string } | null> {
  const parsed = validateRequest(ManualRunSchema, req.body ?? {}, res);
  if (!parsed.success) return null;
  const { tenantId } = parsed.data;
  if (!tenantId) return {};
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true } });
  if (!tenant) {
    res.status(404).json({ error: 'TENANT_BULUNAMADI', message: 'Kurum bulunamadı.' });
    return null;
  }
  return { tenantId };
}

/** POST /api/platform/cron/run-tuning — algoritma ağırlık ayarlamasını elle çalıştırır. */
export async function platformRunTuning(req: Request, res: Response) {
  const scope = await resolveScope(req, res);
  if (!scope) return;
  void logger.info('AUDIT', 'Platform: manuel ağırlık ayarlaması tetiklendi', { tenantId: scope.tenantId ?? 'ALL' });
  const results = await runWeeklyTuning(scope);
  return res.json({
    message: scope.tenantId ? 'Ağırlık ayarlaması tamamlandı (yalnız seçilen kurum).' : 'Ağırlık ayarlaması tamamlandı (tüm kurumlar).',
    results,
  });
}

/** POST /api/platform/cron/run-purge — KVKK süresi dolmuş veri temizliğini elle çalıştırır. */
export async function platformRunPurge(req: Request, res: Response) {
  const scope = await resolveScope(req, res);
  if (!scope) return;
  void logger.info('AUDIT', 'Platform: manuel KVKK temizliği tetiklendi', { tenantId: scope.tenantId ?? 'ALL' });
  const result = await runWeeklyPurge(scope);
  return res.json({
    message: scope.tenantId
      ? 'KVKK veri temizliği tamamlandı (yalnız seçilen kurum; sistem günlüğü bu kapsamda atlanır).'
      : 'KVKK veri temizliği tamamlandı (tüm kurumlar).',
    result,
  });
}
