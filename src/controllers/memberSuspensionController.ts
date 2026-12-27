import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { prisma } from '../db.js';
import { logger } from '../services/logger.js';
import { closeMeetingsOfInactiveMember } from '../services/adminMeetingClosure.js';
import { checkSuspensionAllowed } from '../services/memberSuspension.js';

/**
 * B-07 — POST /api/admin/users/:id/suspend · POST /api/admin/users/:id/reactivate
 *
 * Kurum yöneticisi onaylı bir üyeyi askıya alır (taciz şikâyeti vb.) ya da yeniden etkinleştirir.
 * - Yetki: `adminRoutes` → `requireTenant` + `requireRole('ADMIN')` (rol üyelikten, GV-10).
 * - Kapsam: hedef BU kurumun ev-sahibi üyesi olmalı (`tenantId` sorguda) — komşu uçlar
 *   (`demoteFromAdmin`, `rejectUser`, `PATCH /api/users/:id`) ile aynı; başka kurumun kişisi /
 *   misafir üye 404 (User.isActive kişi-genel alandır, başka kurumun yöneticisi değiştiremez).
 * - Kendini / son yöneticiyi askıya alma yok (`services/memberSuspension.ts`).
 * - Askıda oturum yenileme yolu kapanır (refresh token'lar silinir — `rejectUser` / `updateUser`
 *   ile aynı desen); elindeki erişim anahtarını `requireTenant` bir sonraki istekte reddeder.
 * - Denetim izi: SystemLog AUDIT (yalnız kim/kimi/hangi kurum — PII yok).
 * - İleri tarihli açık görüşmeleri iptal edilir, karşı tarafa haber gider (`services/adminMeetingClosure.ts`);
 *   yeniden etkinleştirme bunları geri getirmez.
 * - Geçmiş görüşme/mesaj/anlaşma verisi SİLİNMEZ: askı geri alınabilir bir erişim kapatmadır.
 */
async function setMemberActive(req: RequestWithTenant, res: Response, active: boolean) {
  const tenantId = req.tenant.tenantId;
  const actorId = req.auth?.userId;
  const targetId = req.params['id'] as string;

  const target = await prisma.user.findFirst({
    where:  { id: targetId, tenantId },
    select: { id: true, isActive: true, approvalStatus: true },
  });
  if (!target) {
    return res.status(404).json({ error: 'KULLANICI_BULUNAMADI', message: 'Kullanıcı bulunamadı.' });
  }
  if (target.approvalStatus === 'REJECTED') {
    return res.status(409).json({
      error:   'KULLANICI_REDDEDILDI',
      message: 'Reddedilmiş başvurular askıya alınamaz veya etkinleştirilemez; onay ekranını kullanın.',
    });
  }
  if (target.isActive === active) {
    return res.status(409).json({
      error:   'DURUM_AYNI',
      message: active ? 'Üye zaten etkin.' : 'Üye zaten askıda.',
    });
  }

  if (!active) {
    const check = await checkSuspensionAllowed(actorId, target.id, tenantId);
    if (!check.ok) return res.status(check.status).json({ error: check.error, message: check.message });
    await prisma.$transaction([
      prisma.user.update({ where: { id: target.id }, data: { isActive: false }, select: { id: true } }),
      prisma.refreshToken.deleteMany({ where: { userId: target.id } }),
    ]);
    await closeMeetingsOfInactiveMember(target.id, tenantId);
  } else {
    await prisma.user.update({ where: { id: target.id }, data: { isActive: true }, select: { id: true } });
  }

  void logger.info('AUDIT', active ? 'MEMBER_REACTIVATED' : 'MEMBER_SUSPENDED', {
    actorId,
    targetId: target.id,
    tenantId,
  });
  return res.json({ ok: true, isActive: active });
}

export function suspendMember(req: RequestWithTenant, res: Response) {
  return setMemberActive(req, res, false);
}

export function reactivateMember(req: RequestWithTenant, res: Response) {
  return setMemberActive(req, res, true);
}
