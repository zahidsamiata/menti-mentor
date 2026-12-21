import type { Response } from 'express';
import { prisma } from '../db.js';
import { isTenantVerified } from '../middleware/tenantSuspension.js';

/**
 * B-06 (bağımsız inceleme bulgusu) — platform onayı almamış kurumda (PENDING_REVIEW /
 * CORRECTION_REQUESTED) yönetici üye EKLEYEMEZ, ONAYLAYAMAZ ve rol ATAYAMAZ.
 *
 * Neden: davet ve kayıt kapısı (`isTenantVerified`) yalnız davet/kayıt uçlarındaydı; onaysız kurumun
 * yöneticisi `POST /api/users` ile doğrudan kullanıcı (ADMIN dahil) açıp şifre sıfırlama +
 * `POST /api/admin/users/:id/approve` ile onaylı üye üretebiliyordu. Bu kapı aynı kuralı yönetici
 * yazma uçlarına taşır: createUser · approveUser · promoteToAdmin · changeMemberRole.
 *
 * Döner: kapı yanıtı yazdıysa `true` (çağıran `return` etmeli), kurum onaylıysa `false`.
 * Askıdaki (dondurulmuş/reddedilmiş) kurum zaten `requireTenant` 4b'de 403 alır.
 */
export const TENANT_NOT_VERIFIED_FOR_MEMBERS_BODY = {
  error:   'TENANT_ONAY_BEKLENIYOR',
  message: 'Kurumunuzun başvurusu henüz onaylanmadı. Onay alındıktan sonra üye ekleyebilir ve onaylayabilirsiniz.',
} as const;

export async function rejectIfTenantUnverified(tenantId: string, res: Response): Promise<boolean> {
  const tenant = await prisma.tenant.findUnique({
    where:  { id: tenantId },
    select: { verificationStatus: true },
  });
  if (tenant && isTenantVerified(tenant.verificationStatus)) return false;
  res.status(403).json(TENANT_NOT_VERIFIED_FOR_MEMBERS_BODY);
  return true;
}
