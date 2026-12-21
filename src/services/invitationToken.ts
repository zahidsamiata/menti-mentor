/**
 * Davet token'ı doğrulama — paylaşılan yardımcı.
 *
 * Davet token'ı = imzalı JWT (`type: 'invitation'`), DB kaydı gerektirmez.
 * Kurum yöneticisi `POST /api/tenants/:id/invitations` ile üretir; token tenantId + role taşır.
 *
 * NEDEN AYRI MODÜL: `authController.register` davetliyi APPROVED yapabilmek için bu doğrulamayı
 * kullanır (PO kararı 2026-09-01, Seçenek A). `selfServeController.ts` aynı mantığın özel bir
 * kopyasını barındırır (sign + verify) — birleştirme ayrı bir refaktör; bu tur selfServeController
 * kapsam dışı tutuldu (PO). Buradaki `verifyInvitationToken` selfServeController'daki ile BİREBİR
 * aynı doğrulamadır (aynı secret, aynı `type` guard).
 */

import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { prisma, type PrismaExtended } from '../db.js';
import { TOKEN_TYPES } from '../middleware/jwtAuth.js';

export interface InvitationTokenClaims {
  tenantId:        string;
  role:            'MENTOR' | 'MENTI';
  type:            'invitation';
  typ?:            'invitation'; // AJ-87 — eski davetlerde yok
  invitedByName?:  string;
  invitedByTitle?: string;
  /** U-12B: InvitationLink kaydının id'si — iptal kontrolü için. Eski bağlantılarda yok. */
  lid?:            string;
  iat?:            number;
  exp?:            number;
}

/**
 * U-12 (KARAR-82 A): toplu davet bağlantısı 7 gün geçerli (önceden 30 gün).
 * Sızan bir bağlantının açık kaldığı süreyi kısaltır; iptal (U-12B) ve kişiye özel davet (U-12C) ayrı iş.
 */
export const INVITATION_TTL_DAYS = 7;
export const INVITATION_TTL_SECONDS = INVITATION_TTL_DAYS * 24 * 60 * 60;
/** İmzalarken ve istemciye dönerken kullanılan jsonwebtoken süre dizgesi. */
export const INVITATION_EXPIRES_IN = `${INVITATION_TTL_DAYS}d`;

/**
 * Token'ın yaşı 7 günü aşmış mı? `exp` tek başına yetmez: bu değişiklikten ÖNCE üretilmiş
 * bağlantılar 30 günlük `exp` taşır; yaş sınırı onları da 7. günde kapatır.
 * `iat` yoksa (jsonwebtoken her zaman koyar; elle üretilmiş token) güvenli tarafta kalıp reddeder.
 */
export function isInvitationTooOld(iat: number | undefined, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (typeof iat !== 'number') return true;
  return nowSeconds - iat > INVITATION_TTL_SECONDS;
}

/** Geçerli + `type: 'invitation'` ise claim'leri döndürür; aksi halde null (geçersiz/süresi dolmuş/yanlış tip). */
export function verifyInvitationToken(token: string): InvitationTokenClaims | null {
  try {
    const decoded = jwt.verify(token, config.jwt.secret) as InvitationTokenClaims;
    // type guard: normal auth token'larının davet gibi geçmesini engelle.
    // AJ-87: `typ` varsa davet olmalı; yoksa (eski davet) `type` yeter —
    // erişim/state anahtarları `type:'invitation'` taşımadığı için tür-siz eski davet ayrışır.
    const typOk = decoded.typ === undefined || decoded.typ === TOKEN_TYPES.INVITATION;
    if (decoded.type !== 'invitation' || !typOk) return null;
    return isInvitationTooOld(decoded.iat) ? null : decoded;
  } catch {
    return null;
  }
}

/** U-12B — iptal kararı için okunan kayıt alanları. U-12C: tek kullanım + süre alanları. */
export interface InvitationLinkState {
  tenantId:  string;
  revokedAt: Date | null;
  /** U-12C — kişiye özel davet kullanıldıysa dolu (tek kullanım). Toplu bağlantıda her zaman null. */
  usedAt?:   Date | null;
  /** Kayıttaki son geçerlilik anı (U-12B'den beri yazılıyor). */
  expiresAt?: Date;
}

/**
 * Saf karar (DB'siz birim testlenir): `lid` taşıyan token yalnız kaydı VARSA, aynı kuruma aitse,
 * İPTAL EDİLMEDİYSE, (U-12C) KULLANILMADIYSA ve kayıttaki süresi DOLMADIYSA geçerlidir. `lid`
 * taşımayan (U-12B öncesi) token kayıtsız kabul edilir — en geç 7 günde (INVITATION_TTL_DAYS) kapanır.
 */
export function isInvitationLinkUsable(
  claims: Pick<InvitationTokenClaims, 'tenantId' | 'lid'>,
  link: InvitationLinkState | null,
  now: Date = new Date(),
): boolean {
  if (!claims.lid) return true;
  if (!link) return false;
  if (link.tenantId !== claims.tenantId || link.revokedAt !== null) return false;
  if (link.usedAt) return false;
  if (link.expiresAt && link.expiresAt.getTime() <= now.getTime()) return false;
  return true;
}

/**
 * İmza + tür + yaş (verifyInvitationToken) VE iptal/kullanım kontrolü. Davet önizlemesi bunu kullanır;
 * kayıt yolları (form + OAuth) e-posta eşleşmesini de kontrol eden `evaluateSignupInvitation`'ı kullanır.
 */
export async function verifyActiveInvitationToken(token: string): Promise<InvitationTokenClaims | null> {
  const claims = verifyInvitationToken(token);
  if (!claims) return null;
  return (await isInvitationLinkActive(claims)) ? claims : null;
}

const LINK_STATE_SELECT = { tenantId: true, revokedAt: true, usedAt: true, expiresAt: true, email: true } as const;

/** İmzası doğrulanmış claim'lerin bağlantı kaydı hâlâ geçerli mi (iptal/kullanılmamış, süresi içinde, aynı kurum)? */
export async function isInvitationLinkActive(claims: Pick<InvitationTokenClaims, 'tenantId' | 'lid'>): Promise<boolean> {
  if (!claims.lid) return true;
  const link = await prisma.invitationLink.findUnique({ where: { id: claims.lid }, select: LINK_STATE_SELECT });
  return isInvitationLinkUsable(claims, link);
}

// ─── U-12C (KARAR-82 C): kişiye özel, e-postaya bağlı, tek kullanımlık davet ──────

/** Davet e-postası karşılaştırma biçimi: baş/son boşluk atılır, küçük harf (kayıt e-postası olduğu gibi saklanır). */
export function normalizeInviteEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Saf: kayıt e-postası daveti kullanabilir mi? Toplu bağlantı (`linkEmail` null) herkese açıktır;
 * kişiye özel bağlantı yalnız aynı e-postaya (büyük/küçük harf ve baş/son boşluk farkı yok sayılır).
 */
export function personalInviteEmailMatches(linkEmail: string | null, signupEmail: string): boolean {
  if (linkEmail === null) return true;
  return normalizeInviteEmail(linkEmail) === normalizeInviteEmail(signupEmail);
}

export interface SignupInvitationDecision {
  /** true → kayıt otomatik onaylı (davet = onay, PO kararı 2026-09-01). */
  approved: boolean;
  /** Kişiye özel davetse kaydı; kullanıcı oluşturulurken `consumePersonalInvitation` ile TÜKETİLMELİ. */
  personalLinkId: string | null;
}

const NOT_APPROVED: SignupInvitationDecision = { approved: false, personalLinkId: null };

/**
 * Kayıt (form + Google/LinkedIn) için TEK davet kararı. Onay için hepsi gerekir: imza/tür/yaş geçerli,
 * token'ın kurumu ve rolü kayıttakiyle aynı, bağlantı iptal edilmemiş/kullanılmamış/süresi içinde ve —
 * kişiye özelse — kayıt e-postası davet e-postasıyla aynı.
 * Herhangi biri tutmazsa kayıt REDDEDİLMEZ, yalnız onay verilmez (PENDING → yönetici onaylar): mevcut
 * "sahte/iptal token onay kazandırmaz" kuralıyla aynı. NEDEN reddetmiyoruz: e-posta uyuşmazlığına ayrı
 * hata dönmek, sızan bir bağlantıyı tutan kişiye "davet edilen adres bu değil" kâhinini verir (adresi
 * deneyerek bulabilir); ayrıca kurum slug'ı herkese açık olduğundan davetsiz PENDING kayıt zaten mümkündür.
 */
export async function evaluateSignupInvitation(
  token: string,
  signup: { tenantId: string; role: string; email: string },
): Promise<SignupInvitationDecision> {
  const claims = verifyInvitationToken(token);
  if (!claims || claims.tenantId !== signup.tenantId || claims.role !== signup.role) return NOT_APPROVED;
  if (!claims.lid) return { approved: true, personalLinkId: null };

  const link = await prisma.invitationLink.findUnique({ where: { id: claims.lid }, select: LINK_STATE_SELECT });
  if (!link || !isInvitationLinkUsable(claims, link)) return NOT_APPROVED;
  if (link.email === null) return { approved: true, personalLinkId: null };
  if (!personalInviteEmailMatches(link.email, signup.email)) return NOT_APPROVED;
  return { approved: true, personalLinkId: claims.lid };
}

/**
 * Kişiye özel daveti TEK SEFER tüketir — kullanıcıyı oluşturan transaction'ın İÇİNDE çağrılır.
 * Koşullu updateMany (kullanılmamış + iptal edilmemiş + süresi içinde + aynı e-posta): iki eşzamanlı
 * kayıttan yalnız biri 1 satır günceller. `false` → yarışı kaybetti / bu arada iptal edildi: çağıran
 * kaydı onaysız (PENDING) bırakır.
 */
export async function consumePersonalInvitation(
  tx: Pick<PrismaExtended, 'invitationLink'>,
  args: { linkId: string; userId: string; email: string },
): Promise<boolean> {
  const now = new Date();
  const result = await tx.invitationLink.updateMany({
    where: {
      id:        args.linkId,
      usedAt:    null,
      revokedAt: null,
      expiresAt: { gt: now },
      email:     normalizeInviteEmail(args.email),
    },
    data: { usedAt: now, usedById: args.userId },
  });
  return result.count === 1;
}
