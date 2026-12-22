/**
 * Reddedilen kurumun kurucu yöneticisi AYNI e-postayla yeniden başvurduğunda, yeni hesap açılmaz
 * (e-posta tekildir): mevcut kurum yeni bilgilerle güncellenip yeniden platform incelemesine alınır.
 *
 * Kayıt ucu herkese açıktır; hesap sahipliği şifreyle kanıtlanmadan `reopenRejectedTenant` ÇAĞRILMAZ.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { logger } from './logger.js';
import { invalidateTenant } from './tenantCache.js';
import { recordSignupConsent } from './consentService.js';
import { releasedTenantSlug } from '../utils/tenantSlug.js';

/** Kayıt ucunun e-posta aramasında okuduğu alanlar: yeniden başvuru hakkı buradan belirlenir. */
export const REAPPLICANT_SELECT = {
  id: true, email: true, fullName: true, role: true, tenantId: true,
  password: true, authProvider: true, isActive: true, approvalStatus: true,
  tenant: { select: { isActive: true, verificationStatus: true, verificationNote: true } },
  memberships: { where: { role: 'ADMIN', isActive: true }, select: { tenantId: true } },
} satisfies Prisma.UserSelect;

export type RegisteredUser = Prisma.UserGetPayload<{ select: typeof REAPPLICANT_SELECT }>;

/**
 * Hesap, reddedilmiş kurumun etkin yöneticisi mi? (Şifre kontrolü çağıranda.) Saf fonksiyon.
 * Pasif kurum bu yoldan AÇILMAZ: dondurmayı yalnız platform kaldırabilir.
 */
export function canReapplyForTenant(user: RegisteredUser): user is RegisteredUser & { password: string } {
  return user.tenant.verificationStatus === 'REJECTED'
    && user.tenant.isActive
    && user.memberships.some((m) => m.tenantId === user.tenantId)
    && user.isActive
    && user.approvalStatus === 'APPROVED'
    && user.authProvider === 'LOCAL'
    && !!user.password;
}

/** Eski `verificationNote`'taki ret geçmişi. Düz metin = ret nedeni; JSON = eski başvuru kanıtı. Saf fonksiyon. */
function readRejectionNote(oldNote: string | null): string | undefined {
  if (!oldNote) return undefined;
  try {
    const old: unknown = JSON.parse(oldNote);
    if (old && typeof old === 'object') {
      const previous = (old as Record<string, unknown>)['previousRejectionNote'];
      return typeof previous === 'string' ? previous : undefined;
    }
  } catch {
    // düz metin
  }
  return oldNote;
}

/**
 * Yeniden başvurunun kanıtı. Ret nedeni aynı alanda tutulduğu için üzerine yazılırken kaybolmasın
 * diye taşınır; `reapplied`, nedensiz retten sonra da yeniden başvuruyu belli eder. Saf fonksiyon.
 */
export function buildReapplicationNote(
  application: { institutionRole?: string; proof?: string },
  oldNote: string | null,
): string {
  return JSON.stringify({ ...application, reapplied: true, previousRejectionNote: readRejectionNote(oldNote) });
}

/** Düzeltme sonrası tekrar gönderimin kanıtı: yeniden başvuruysa işareti ve ret nedenini korur. Saf fonksiyon. */
export function buildResubmissionNote(
  application: { institutionRole?: string; proof?: string },
  oldNote: string | null,
): string {
  let reapplied = false;
  try {
    reapplied = (JSON.parse(oldNote ?? 'null') as { reapplied?: unknown } | null)?.reapplied === true;
  } catch {
    // düz metin eski kanıt → yeniden başvuru değil
  }
  return reapplied ? buildReapplicationNote(application, oldNote) : JSON.stringify(application);
}

export interface ReapplicationInput {
  fullName: string;
  tenantName: string;
  slug: string;
  /** İstenen adresi tutan BAŞKA reddedilmiş kurum; adres ondan alınır (KR-20). */
  slugHolderId?: string;
  programTemplate: Prisma.TenantUpdateInput['programTemplate'];
  institutionRole?: string;
  proof?: string;
}

/**
 * Kurumu yeniden incelemeye alır. Kurum bu arada başka duruma geçtiyse (onay, dondurma, çift gönderim) `null`; istenen adresi eşzamanlı
 * başka başvuru aldıysa `'SLUG_TAKEN'` döner (hiçbir şey yazılmaz).
 */
export async function reopenRejectedTenant(user: RegisteredUser, input: ReapplicationInput) {
  const { fullName, tenantName, slug, slugHolderId, programTemplate, institutionRole, proof } = input;

  const reopened = await prisma.$transaction(async (tx) => {
    // Koşullu tek yazım: durum denetimi ile geçiş aynı anda olur, eşzamanlı ikinci istek 0 satır görür.
    const claimed = await tx.tenant.updateMany({
      where: { id: user.tenantId, verificationStatus: 'REJECTED', isActive: true },
      // Reddedilmiş kurum e-posta alan adına bakılmadan İNSAN incelemesine döner (otomatik onay yok).
      // Ortak havuz kapanır: incelemedeki kurum başka kurumların adaylarını görmemeli.
      data:  { verificationStatus: 'PENDING_REVIEW', verifiedAt: null, isSharedPoolActive: false },
    });
    if (claimed.count === 0) return null;

    if (slugHolderId) {
      await tx.tenant.updateMany({
        where: { id: slugHolderId, slug, verificationStatus: 'REJECTED' },
        data:  { slug: releasedTenantSlug(slug) },
      });
    }

    const tenant = await tx.tenant.update({
      where: { id: user.tenantId },
      data: {
        name: tenantName,
        slug,
        programTemplate,
        verificationNote: buildReapplicationNote({ institutionRole, proof }, user.tenant.verificationNote),
        kvkkConsentAt:    new Date(),
      },
    });
    const admin = await tx.user.update({
      where:  { id: user.id },
      data:   { fullName },
      select: { id: true, email: true, fullName: true, role: true, tenantId: true },
    });
    await recordSignupConsent({ tenantId: tenant.id }, 'SELF_SERVE', { db: tx });
    await recordSignupConsent({ userId: user.id }, 'SELF_SERVE', { db: tx });
    return { tenant, user: admin };
  }).catch((err: unknown) => {
    // Bu işlemde değişen tek tekil alan `slug`.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return 'SLUG_TAKEN' as const;
    throw err;
  });

  if (reopened && reopened !== 'SLUG_TAKEN') {
    void logger.info('AUDIT', 'TENANT_REAPPLIED', { userId: user.id, tenantId: user.tenantId });
    invalidateTenant(user.tenantId);
    if (slugHolderId) invalidateTenant(slugHolderId);
  }
  return reopened;
}
