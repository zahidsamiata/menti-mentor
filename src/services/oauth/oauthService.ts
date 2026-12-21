/**
 * Provider-agnostik OAuth iş mantığı.
 *
 * Bu servis, hangi OAuth provider'ı kullanıldığından bağımsız olarak
 * kullanıcı upsert ve token issuance işlemlerini yönetir.
 *
 * Upsert stratejisi:
 *  1. E-posta + aynı provider → mevcut kullanıcıya giriş yap (profil güncellemesi yok)
 *  2. E-posta + farklı provider / LOCAL / pasif hesap → tek tip OAUTH_GIRIS_YAPILAMADI (AJ-30;
 *     hesapları otomatik birleştirme güvenlik riski, durum ayırt ettirilmez)
 *  3. E-posta yok (yeni kullanıcı) → PENDING onay durumuyla kayıt yap
 *
 * Neden 2. senaryoda otomatik merge yok? Kullanıcı A, B'nin e-postasını bilerek
 * farklı bir provider üzerinden hesap devralabilir. Güvenli birleştirme ayrı
 * bir "hesap bağlama" akışı gerektirir.
 */

import crypto from 'node:crypto';
import { prisma } from '../../db.js';
import { consumePersonalInvitation, evaluateSignupInvitation } from '../invitationToken.js';
import { signToken } from '../../middleware/jwtAuth.js';
import { isTenantSuspended, isTenantVerified, TENANT_CLOSED_FOR_SIGNUP_BODY } from '../../middleware/tenantSuspension.js';
import { sendAdminNewUserNotification } from '../emailService.js';
import { notifyAdminsPendingUser } from '../notificationService.js';
import { ensureMembershipSafe, findTenantAdminUsers } from '../membership.js';
import { recordUserActivity } from '../activityService.js';
import { recordSignupConsent } from '../consentService.js';
import { hashRefreshToken } from '../refreshToken.js';
import type { OAuthCallbackResult, OAuthStatePayload, OAuthUserProfile } from './oauthTypes.js';
import { USER_CONTACT_SELECT } from '../../utils/userSelect.js';
import { logger } from '../logger.js';

const REFRESH_TOKEN_EXPIRY_DAYS = 7;

/**
 * AJ-30: mevcut hesapla eşleşmeyen sosyal giriş için tek tip hata kodu + mesaj.
 * Eski ayrı kodlar (HESAP_PASIF / PROVIDER_CATISMASI) hesabın varlığını ve durumunu
 * ayırt ettiriyordu; sağlayıcı adı da mesajda yer almaz.
 */
export const OAUTH_ACCOUNT_MISMATCH_CODE = 'OAUTH_GIRIS_YAPILAMADI';
const OAUTH_ACCOUNT_MISMATCH_MESSAGE = 'Bu yöntemle giriş yapılamadı.';
/** GUV: KVKK onayı olmadan sosyal girişle YENİ hesap açılmaz (dönüş kodu). */
export const OAUTH_CONSENT_REQUIRED_CODE = 'KVKK_ONAYI_GEREKLI';
const OAUTH_CONSENT_REQUIRED_MESSAGE = 'Google ile kayıt için önce KVKK onayını işaretle.';

/** Ana giriş noktası: profil + state → access/refresh token çifti */
export async function handleOAuthCallback(
  profile: OAuthUserProfile,
  state: OAuthStatePayload,
): Promise<OAuthCallbackResult> {
  // eslint-disable-next-line no-restricted-syntax -- bilinçli global e-posta araması: sağlayıcının doğruladığı e-posta tüm kurumlarda tekil; mevcut hesap kendi kurumuyla oturum açar
  const existingUser = await prisma.user.findUnique({
    where: { email: profile.email },
    select: { id: true, tenantId: true, role: true, fullName: true, authProvider: true, isActive: true },
  });

  if (existingUser) {
    return handleExistingUser(existingUser, profile);
  }

  return handleNewUser(profile, state);
}

// ─── Mevcut kullanıcı ────────────────────────────────────────────────────────

async function handleExistingUser(
  user: {
    id: string;
    tenantId: string;
    role: 'ADMIN' | 'MENTOR' | 'MENTI';
    fullName: string;
    authProvider: string;
    isActive: boolean;
  },
  profile: OAuthUserProfile,
): Promise<OAuthCallbackResult> {
  // AJ-30 (IC-06 kalanı): pasif/reddedilmiş hesap, şifreli (LOCAL) hesap ve farklı sağlayıcıyla
  // açılmış hesap → TEK TİP kod. Dönüş adresindeki ?error= kodu hesabın durumunu/açılış yöntemini
  // ayırt ettirmez (şifre girişindeki tek tip 401 ile aynı ilke — authController.login).
  if (!user.isActive || user.authProvider === 'LOCAL' || user.authProvider !== profile.provider) {
    throw new OAuthConflictError(OAUTH_ACCOUNT_MISMATCH_CODE, OAUTH_ACCOUNT_MISMATCH_MESSAGE);
  }

  const { accessToken, refreshToken } = await issueTokenPair(user.id, user.tenantId, user.role, user.fullName);
  return { accessToken, refreshToken, isNewUser: false };
}

// ─── Yeni kullanıcı ─────────────────────────────────────────────────────────

async function handleNewUser(
  profile: OAuthUserProfile,
  state: OAuthStatePayload,
): Promise<OAuthCallbackResult> {
  // GUV: açık rıza kayıt sayfasındaki KVKK kutusundan gelir (imzalı state'te). Giriş sayfasından ya
  // da doğrudan başlatılan akışta onay yok → hesap AÇILMAZ (mevcut hesabın girişi etkilenmez).
  if (state.kvkkConsent !== true) {
    throw new OAuthConflictError(OAUTH_CONSENT_REQUIRED_CODE, OAUTH_CONSENT_REQUIRED_MESSAGE);
  }

  const tenant = await prisma.tenant.findUnique({
    where: { slug: state.tenantSlug },
    select: { id: true, name: true, displayName: true, verificationStatus: true, isActive: true },
  });

  if (!tenant) {
    throw new OAuthConflictError('TENANT_BULUNAMADI', 'Kuruluş bulunamadı. Lütfen geçerli bir bağlantı kullanın.');
  }

  // Y1-B9: form kaydıyla (authController.register) aynı kapı — dondurulmuş / reddedilmiş kuruma
  // yeni üye alınmaz.
  if (isTenantSuspended(tenant)) {
    throw new OAuthConflictError(TENANT_CLOSED_FOR_SIGNUP_BODY.error, TENANT_CLOSED_FOR_SIGNUP_BODY.message);
  }

  // Form kaydıyla (authController.register) aynı kapı: onaylanmamış (inceleme / düzeltme bekleyen,
  // B-06) kuruma yeni üye kaydı yok.
  if (!isTenantVerified(tenant.verificationStatus)) {
    throw new OAuthConflictError(
      'TENANT_ONAY_BEKLENIYOR',
      'Kurumunuz henüz inceleme aşamasında. Onaylandıktan sonra kayıt olabilirsiniz.',
    );
  }

  // U-06: geçerli davet token'ı (doğru kurum + doğru rol) → davetli APPROVED; form kaydıyla
  // (authController.register) BİREBİR aynı kural. Token yok / geçersiz / uyuşmuyor → PENDING.
  // U-12B: iptal edilmiş bağlantı otomatik onay vermez (form kaydıyla aynı kural).
  // U-12C: kişiye özel davet yalnız sağlayıcının bildirdiği e-posta davet e-postasıyla aynıysa onay
  // verir (form kaydıyla TEK kural — evaluateSignupInvitation); tüketim aşağıda transaction içinde.
  const invitation = state.inviteToken
    ? await evaluateSignupInvitation(state.inviteToken, { tenantId: tenant.id, role: state.role, email: profile.email })
    : null;
  let approvalStatus: 'PENDING' | 'APPROVED' = invitation?.approved ? 'APPROVED' : 'PENDING';
  const personalLinkId = invitation?.approved ? invitation.personalLinkId : null;

  // KVKK: rızasız kayıt olmamalı → user.create + tipli rıza AYNI transaction'da atomik.
  // YALNIZ yeni kullanıcıda (bu fonksiyon mevcut kullanıcıda çağrılmaz) → tekrar rıza yazılmaz.
  const newUser = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        tenantId: tenant.id,
        email: profile.email,
        fullName: profile.fullName,
        role: state.role,
        authProvider: profile.provider,
        approvalStatus,
        avatarUrl: profile.avatarUrl ?? null,
        // password null — OAuth kullanıcıları şifre kullanmaz
        // KVKK Md.5 (ispat yükü): rıza anı. Buraya yalnız kayıt sayfasında KVKK kutusu
        // işaretlenip imzalı state'e `kvkkConsent` yazıldıysa gelinir (bkz. fonksiyon başı, GUV).
        // Local register (authController) new Date() deseniyle aynı; legacy dual-write.
        kvkkConsentAt: new Date(),
      },
      select: { id: true, tenantId: true, role: true, fullName: true },
    });
    // Tipli rıza (G1-07): AYDINLATMA + ACIK_RIZA, source=OAUTH.
    await recordSignupConsent({ userId: created.id }, 'OAUTH', { db: tx });
    // U-12C: kişiye özel davet tek kullanımlık — aynı transaction'da tüket; yarış kaybı → PENDING.
    if (personalLinkId) {
      const consumed = await consumePersonalInvitation(tx, { linkId: personalLinkId, userId: created.id, email: profile.email });
      if (!consumed) {
        await tx.user.update({ where: { id: created.id }, data: { approvalStatus: 'PENDING' } });
        approvalStatus = 'PENDING';
      }
    }
    return created;
  });

  // b3: Kurum üyeliğini garanti et. GÜVENLİK: non-fatal — OAuth girişini ASLA bozmaz.
  await ensureMembershipSafe(prisma, newUser.id, newUser.tenantId, newUser.role);

  // Admin "onaya bak" bildirimi yalnız onay bekleyen kayıtta (form kaydıyla aynı).
  // Arka planda — giriş akışını yavaşlatmamalı.
  if (approvalStatus === 'PENDING') {
    // Yakalanmayan ret (ör. DB kilitlenmesi) Node'da süreci düşürür → her zaman yakala.
    void notifyAdmins(tenant, newUser.fullName, state.role).catch((err) =>
      void logger.error('SYSTEM', 'OAuth kayıt yönetici bildirimi gönderilemedi', {
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  const { accessToken, refreshToken } = await issueTokenPair(
    newUser.id,
    newUser.tenantId,
    newUser.role,
    newUser.fullName,
  );
  return { accessToken, refreshToken, isNewUser: true };
}

// ─── Yardımcılar ─────────────────────────────────────────────────────────────

/** Access token + refresh token çifti üretir ve refresh token'ı DB'ye kaydeder. */
async function issueTokenPair(
  userId: string,
  tenantId: string,
  role: 'ADMIN' | 'MENTOR' | 'MENTI',
  fullName: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const refreshTokenValue = crypto.randomBytes(64).toString('hex');
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + REFRESH_TOKEN_EXPIRY_DAYS);

  // AJ-31: önce oturum kaydı, sonra id'sini `sid` olarak taşıyan anahtar (bkz. jwtAuth.ts).
  const session = await prisma.refreshToken.create({
    data: { token: hashRefreshToken(refreshTokenValue), userId, expiresAt },
    select: { id: true },
  });

  const accessToken = signToken({ sub: userId, tenantId, role, fullName, sid: session.id });

  // Retention: OAuth girişi de bir kimlik-doğrulama aktivitesidir → son aktiviteyi kaydet.
  void recordUserActivity(userId);

  return { accessToken, refreshToken: refreshTokenValue };
}

/** Admin bildirimlerini gönderir (e-posta + push). Fire-and-forget. */
async function notifyAdmins(
  tenant: { id: string; name: string; displayName: string | null },
  newUserFullName: string,
  role: string,
): Promise<void> {
  // AJ-105: alıcılar bu kurumun AKTİF ADMIN üyeleri (User.role + ana kurum değil).
  const admins = await findTenantAdminUsers(tenant.id, USER_CONTACT_SELECT);

  for (const admin of admins) {
    void sendAdminNewUserNotification({
      toEmail: admin.email,
      adminName: admin.fullName,
      newUserFullName,
      newUserRole: role,
      tenantName: tenant.displayName ?? tenant.name,
    });
  }

  void notifyAdminsPendingUser({ tenantId: tenant.id, newUserFullName, newUserRole: role });
}

// ─── Özel hata sınıfı ────────────────────────────────────────────────────────

/**
 * Çakışma veya tenant hataları için özel hata.
 * Controller katmanı bu hatayı yakalayıp uygun HTTP response'a dönüştürür.
 */
export class OAuthConflictError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OAuthConflictError';
  }
}
