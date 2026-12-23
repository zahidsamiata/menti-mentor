import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { isAccessTokenRevoked } from '../services/accessTokenRevocation.js';

export interface JwtPayload {
  sub: string;
  tenantId: string;
  role: 'ADMIN' | 'MENTOR' | 'MENTI';
  fullName: string;
  isPlatformAdmin?: boolean;
  // Token domain ayrımı (güvenlik): platform token'ları aud:'platform' taşır.
  // Tenant/kullanıcı token'larında bu claim YOKTUR — böylece bir kullanıcı token'ı
  // yanlışlıkla platform endpoint'inde geçerli sayılamaz (bkz. requirePlatformAdmin).
  aud?: string;
  iat?: number;
  exp?: number;
  // AJ-03: her anahtar için rastgele, tahmin edilemez kimlik — logout bu kimliği bellek-içi
  // iptal listesine yazar (bkz. services/accessTokenRevocation.ts). Bu alandan ÖNCE
  // imzalanmış anahtarlarda jti YOKTUR (geriye uyumluluk — bkz. o dosyanın başlık yorumu).
  jti?: string;
  // AJ-31: anahtarın ait olduğu oturum = o oturumun RefreshToken kaydının id'si. Yenilemede kayıt
  // YERİNDE güncellenir (id sabit kalır), çıkışta silinir → requireTenant / authenticateTenantAdmin
  // kayıt yoksa anahtarı reddeder (bkz. membershipAccess.ts). Bellek-içi jti listesinden farkı:
  // DB'de durduğu için sunucu yeniden başlasa da geçerli. Platform anahtarında YOKTUR (oturum
  // kaydı yok). Bu alandan önce imzalanmış anahtarlarda da yoktur (geçiş: ≤ bir anahtar ömrü).
  sid?: string;
  // AJ-87: anahtarın türü (bkz. TOKEN_TYPES). AJ-98: türü yazmayan anahtar hiçbir kapıda geçmez.
  typ?: TokenType;
}

export const PLATFORM_AUDIENCE = 'platform';

/**
 * AJ-87 — anahtar türleri. Erişim, platform, OAuth durum (state) ve davet anahtarları AYNI sırla
 * (config.jwt.secret) imzalanır; imza tek başına "bu hangi anahtar?" sorusunu cevaplamaz. Her
 * imzalayıcı `typ` yazar, her doğrulayıcı YALNIZ kendi türünü kabul eder — böylece bir türün
 * anahtarı başka türün kapısında geçerli sayılamaz (eskiden yalnız kurum uyuşmazlığı durduruyordu).
 */
export const TOKEN_TYPES = {
  ACCESS:      'access',
  PLATFORM:    'platform',
  OAUTH_STATE: 'oauth_state',
  INVITATION:  'invitation',
  PLATFORM_LOGIN_LINK: 'platform_login_link', // yalnız services/platformLoginLink.ts
} as const;
export type TokenType = (typeof TOKEN_TYPES)[keyof typeof TOKEN_TYPES];

export function signToken(
  payload: Omit<JwtPayload, 'iat' | 'exp' | 'aud' | 'jti' | 'typ'>,
  options?: { audience?: string },
): string {
  // `as jwt.SignOptions`: config.jwt.expiresIn string'tir; ms-StringValue tipini karşılamak için cast.
  const signOptions = { expiresIn: config.jwt.expiresIn } as jwt.SignOptions;
  if (options?.audience) signOptions.audience = options.audience;
  // AJ-87: platform anahtarı (aud:'platform') ayrı tür; geri kalan her şey erişim anahtarıdır.
  const typ = options?.audience === PLATFORM_AUDIENCE ? TOKEN_TYPES.PLATFORM : TOKEN_TYPES.ACCESS;
  return jwt.sign({ ...payload, typ, jti: crypto.randomUUID() }, config.jwt.secret, signOptions);
}

/**
 * Kurum/kullanıcı ERİŞİM anahtarını doğrular. Yalnız `typ:'access'` kabul edilir; tür-siz, platform,
 * OAuth durum ve davet anahtarları imzası geçerli olsa da null döner (AJ-87, AJ-98).
 * Platform anahtarı için: verifyPlatformToken.
 */
export function verifyToken(token: string): JwtPayload | null {
  try {
    const payload = jwt.verify(token, config.jwt.secret) as JwtPayload;
    if (payload.aud !== undefined || payload.typ !== TOKEN_TYPES.ACCESS) return null;
    // AJ-03: imza geçerli olsa bile, sahibi çıkış yaptıysa (jti iptal listesindeyse) reddedilir.
    if (isAccessTokenRevoked(payload.jti)) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Platform yöneticisi anahtarını doğrular: `aud:'platform'` (jsonwebtoken denetler) + `typ:'platform'`.
 * Erişim anahtarı ve tür-siz anahtar burada geçmez (AJ-87, AJ-98).
 */
export function verifyPlatformToken(token: string): JwtPayload | null {
  try {
    const payload = jwt.verify(token, config.jwt.secret, { audience: PLATFORM_AUDIENCE }) as JwtPayload;
    if (payload.typ !== TOKEN_TYPES.PLATFORM) return null;
    if (isAccessTokenRevoked(payload.jti)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token || null;
}
