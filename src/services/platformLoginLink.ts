/**
 * Platform yöneticisi girişi — e-postaya gelen tek kullanımlık bağlantı.
 *
 * NEDEN: platform yöneticisinin DB'de hesabı yoktur; şifresi yalnız sunucu ortam değişkenindedir
 * (PLATFORM_ADMIN_KEY) ve "şifremi unuttum" yolu yoktu. Bağlantı YALNIZ ortam değişkenindeki
 * PLATFORM_ADMIN_EMAIL adresine gider: istekte adres ALINMAZ → istek sahibi alıcıyı seçemez,
 * yanıttan adres öğrenemez. Şifreyle giriş (platformLogin) yedek yol olarak aynen durur.
 *
 * MIGRATION YOK: bağlantı imzalı, kısa ömürlü bir anahtardır (kendi `typ` + `aud`'u; başka hiçbir
 * kapıda geçmez). Tek kullanımlık olması SystemLog'a kimliği `jti`den türetilen bir kayıt eklenerek
 * sağlanır: birincil anahtar tekil olduğundan eşzamanlı iki kullanımdan yalnız biri başarır.
 * Kayıt 90 gün sonra temizlenir (gdprService) — anahtar ömründen çok uzun.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { config } from '../config.js';
import { TOKEN_TYPES } from '../middleware/jwtAuth.js';
import { buildAppUrl, sendPlatformLoginLinkEmail } from './emailService.js';

export const LOGIN_LINK_TTL_MINUTES = 60;

/**
 * Uç herkese açık olduğundan gönderim IP'den bağımsız olarak da sınırlıdır (kutu doldurma).
 * Pencere bağlantı ömrüne eşittir: sınırı başkası doldursa bile yöneticinin kutusunda her zaman
 * geçerli bir bağlantı bulunur, yani bu sınır yöneticiyi dışarıda bırakamaz.
 */
export const LOGIN_LINK_MAX_PER_WINDOW = 5;
const WINDOW_MS = LOGIN_LINK_TTL_MINUTES * 60 * 1000;

const LOGIN_LINK_AUDIENCE = 'platform-login-link';

let sentAt: number[] = [];

/** Yalnız testler: gönderim sayacını sıfırlar. */
export function __resetLoginLinkQuotaForTests(): void {
  sentAt = [];
}

export function signLoginLinkToken(): string {
  return jwt.sign(
    { typ: TOKEN_TYPES.PLATFORM_LOGIN_LINK, jti: crypto.randomUUID() },
    config.jwt.secret,
    { audience: LOGIN_LINK_AUDIENCE, expiresIn: LOGIN_LINK_TTL_MINUTES * 60 },
  );
}

/** Anahtar `#` sonrasında taşınır: sunucu günlüklerine ve Referer başlığına düşmez. */
export function buildLoginLinkUrl(token: string): string {
  return buildAppUrl(`/platform/login#giris=${encodeURIComponent(token)}`);
}

export type LoginLinkRequestResult = 'SENT' | 'QUOTA_EXCEEDED' | 'NOT_SENT';

export async function sendLoginLink(now: number = Date.now()): Promise<LoginLinkRequestResult> {
  sentAt = sentAt.filter((t) => now - t < WINDOW_MS);
  if (sentAt.length >= LOGIN_LINK_MAX_PER_WINDOW) return 'QUOTA_EXCEEDED';
  // Hak gönderimden ÖNCE ayrılır (eşzamanlı istekler sınırı aşmasın), gönderilemezse geri verilir.
  sentAt.push(now);
  const sent = await sendPlatformLoginLinkEmail({
    toEmail:      config.platformAdminEmail,
    loginUrl:     buildLoginLinkUrl(signLoginLinkToken()),
    validMinutes: LOGIN_LINK_TTL_MINUTES,
  });
  if (sent) return 'SENT';
  const reserved = sentAt.indexOf(now);
  if (reserved !== -1) sentAt.splice(reserved, 1);
  return 'NOT_SENT';
}

function verifyLoginLinkToken(token: string): string | null {
  try {
    const payload = jwt.verify(token, config.jwt.secret, { audience: LOGIN_LINK_AUDIENCE }) as jwt.JwtPayload;
    return payload['typ'] === TOKEN_TYPES.PLATFORM_LOGIN_LINK && payload.jti ? payload.jti : null;
  } catch {
    return null;
  }
}

/** Bağlantıyı bir kez kullanır. Geçersiz, süresi dolmuş ya da kullanılmışsa `false`; DB hatası yukarı fırlar. */
export async function consumeLoginLink(token: string): Promise<boolean> {
  const jti = verifyLoginLinkToken(token);
  if (!jti) return false;
  try {
    await prisma.systemLog.create({
      data: {
        id:       `platform-login-link:${jti}`,
        level:    'INFO',
        category: 'AUTH',
        message:  'PLATFORM_LOGIN_LINK_USED',
      },
    });
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return false;
    throw err;
  }
}
