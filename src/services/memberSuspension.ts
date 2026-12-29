import { prisma } from '../db.js';
import { closeMeetingsOfInactiveMember } from './adminMeetingClosure.js';

/**
 * B-07 — kurum yöneticisinin üyeyi askıya alma (pasifleştirme) kuralları — TEK kaynak.
 *
 * Askı = mevcut `User.isActive=false` alanı (migration YOK). Bu alan zaten her yolda kapı:
 * giriş `HESAP_PASIF` (authController.login), oturum yenileme reddedilir (refresh), her kurum
 * isteği `requireTenant` → `membershipAccess.decideMembershipAccess` ile 401 alır. Bu yüzden
 * oturum koduna dokunmadan askı anında etkili olur.
 *
 * Neden iki koruma: yönetici kendini askıya alırsa paneli kilitlenir; son yönetici askıya
 * alınırsa kurumda kimse onay/davet yapamaz (komşu kural: `adminController.demoteFromAdmin`
 * SON_ADMIN). Aynı kural `PATCH /api/users/:id { isActive:false }` (userController.updateUser)
 * için de geçerli — iki uç ayrışmasın diye buradan okunur.
 */
export type SuspensionCheck =
  | { ok: true }
  | { ok: false; status: 400; error: 'KENDINI_ASKIYA_ALAMAZ' | 'SON_ADMIN'; message: string };

export async function checkSuspensionAllowed(
  actorId: string | undefined,
  targetId: string,
  tenantId: string,
): Promise<SuspensionCheck> {
  if (actorId && actorId === targetId) {
    return {
      ok: false,
      status: 400,
      error: 'KENDINI_ASKIYA_ALAMAZ',
      message: 'Kendi hesabınızı askıya alamazsınız.',
    };
  }

  const targetMembership = await prisma.tenantMembership.findUnique({
    where:  { userId_tenantId: { userId: targetId, tenantId } },
    select: { role: true, isActive: true },
  });
  if (targetMembership?.role === 'ADMIN' && targetMembership.isActive) {
    // demoteFromAdmin ile aynı sayım: üyelik rolü (User.role değil), REJECTED/pasif hariç.
    const adminCount = await prisma.tenantMembership.count({
      where: { tenantId, role: 'ADMIN', isActive: true, user: { isActive: true, approvalStatus: { not: 'REJECTED' } } },
    });
    if (adminCount <= 1) {
      return {
        ok: false,
        status: 400,
        error: 'SON_ADMIN',
        message: 'Kurumun son yöneticisini askıya alamazsınız. Önce başka bir yönetici ekleyin.',
      };
    }
  }
  return { ok: true };
}

/**
 * Askıyı yazar ya da kaldırır — kurum yöneticisi ve platform yöneticisi AYNI yolu kullanır, biri
 * oturumu kapatıp diğeri kapatmasın diye. Yetki ve `checkSuspensionAllowed` çağıranın işidir.
 */
export async function setUserActive(userId: string, homeTenantId: string, active: boolean): Promise<void> {
  if (active) {
    await prisma.user.update({ where: { id: userId }, data: { isActive: true }, select: { id: true } });
    return;
  }
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { isActive: false }, select: { id: true } }),
    prisma.refreshToken.deleteMany({ where: { userId } }),
  ]);
  await closeMeetingsOfInactiveMember(userId, homeTenantId);
}
