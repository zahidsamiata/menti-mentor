/**
 * Reddedilen kurumun kurucu yöneticisi AYNI e-postayla yeniden başvurduğunda, yeni hesap açılmaz
 * (e-posta tekildir): mevcut kurum yeni bilgilerle güncellenip yeniden platform incelemesine alınır.
 *
 * Kayıt ucu herkese açıktır; hesap sahipliği şifreyle kanıtlanmadan `reopenRejectedTenant` ÇAĞRILMAZ.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { invalidateTenant } from './tenantCache.js';
import { recordSignupConsent } from './consentService.js';
import { releasedTenantSlug } from '../utils/tenantSlug.js';

/** Kayıt ucunun e-posta aramasında okuduğu alanlar: yeniden başvuru hakkı buradan belirlenir. */
export const REAPPLICANT_SELECT = {
  id: true, email: true, fullName: true, role: true, tenantId: true,
  password: true, authProvider: true, isActive: true, approvalStatus: true,
  tenant: { select: { verificationStatus: true, verificationNote: true } },
  memberships: { where: { role: 'ADMIN', isActive: true }, select: { tenantId: true } },
} satisfies Prisma.UserSelect;

export type RegisteredUser = Prisma.UserGetPayload<{ select: typeof REAPPLICANT_SELECT }>;

/** Hesap, reddedilmiş kurumun etkin yöneticisi mi? (Şifre kontrolü çağıranda.) Saf fonksiyon. */
export function canReapplyForTenant(user: RegisteredUser): user is RegisteredUser & { password: string } {
  return user.tenant.verificationStatus === 'REJECTED'
    && user.memberships.some((m) => m.tenantId === user.tenantId)
    && user.isActive
    && user.approvalStatus === 'APPROVED'
    && user.authProvider === 'LOCAL'
    && !!user.password;
}

/**
 * Yeni başvuru kanıtı. Ret nedeni aynı alanda tutulduğu için üzerine yazılırken kaybolmasın diye
 * `previousRejectionNote` olarak taşınır. Saf fonksiyon.
 */
export function buildReapplicationNote(
  application: { institutionRole?: string; proof?: string },
  oldNote: string | null,
): string {
  let previousRejectionNote = oldNote ?? undefined;
  try {
    const old: unknown = oldNote ? JSON.parse(oldNote) : null;
    // JSON ise ret nedeni değil eski başvuru kanıtıdır (nedensiz ret) → taşınmaz.
    if (old && typeof old === 'object') previousRejectionNote = undefined;
  } catch {
    // düz metin = platform yöneticisinin yazdığı ret nedeni
  }
  return JSON.stringify({ ...application, previousRejectionNote });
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

/** Kurumu yeniden incelemeye alır. Kurum bu arada reddedilmiş olmaktan çıktıysa `null` döner. */
export async function reopenRejectedTenant(user: RegisteredUser, input: ReapplicationInput) {
  const { fullName, tenantName, slug, slugHolderId, programTemplate, institutionRole, proof } = input;

  const reopened = await prisma.$transaction(async (tx) => {
    const current = await tx.tenant.findUnique({ where: { id: user.tenantId }, select: { verificationStatus: true } });
    if (current?.verificationStatus !== 'REJECTED') return null;

    if (slugHolderId) {
      await tx.tenant.updateMany({
        where: { id: slugHolderId, slug, verificationStatus: 'REJECTED' },
        data:  { slug: releasedTenantSlug(slug) },
      });
    }

    const tenant = await tx.tenant.update({
      where: { id: user.tenantId, verificationStatus: 'REJECTED' },
      data: {
        name: tenantName,
        slug,
        programTemplate,
        // Reddedilmiş kurum e-posta alan adına bakılmadan İNSAN incelemesine döner (otomatik onay yok).
        verificationStatus: 'PENDING_REVIEW',
        verifiedAt:         null,
        verificationNote:   buildReapplicationNote({ institutionRole, proof }, user.tenant.verificationNote),
        isActive:           true, // super-admin reddi kurumu pasifleştirir
        kvkkConsentAt:      new Date(),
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
  });

  if (reopened) {
    invalidateTenant(user.tenantId);
    if (slugHolderId) invalidateTenant(slugHolderId);
  }
  return reopened;
}
