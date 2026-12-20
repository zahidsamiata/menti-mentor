/**
 * OAuth CSRF koruması için stateless state yönetimi.
 *
 * Tasarım kararı: Session store veya Redis kullanmak yerine JWT imzası tercih edildi.
 * Bu yaklaşım yatay ölçeklemede sorunsuz çalışır (herhangi bir pod callback'i doğrulayabilir).
 * Trade-off: Token süresi dolmadan invalidate edilemez — 10 dakikalık kısa expiry bu riski sınırlar.
 */

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../../config.js';
import { TOKEN_TYPES } from '../../middleware/jwtAuth.js';
import type { OAuthStatePayload } from './oauthTypes.js';

export const STATE_EXPIRY_SECONDS = 600; // 10 dakika — authorization flow için yeterli

/** GUV-2: tarayıcı bağlama çerezi için rastgele değer (çereze yazılır, state'e yalnız özeti girer). */
export function generateBrowserBinding(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function hashBrowserBinding(binding: string): string {
  return crypto.createHash('sha256').update(binding).digest('hex');
}

/**
 * GUV-2: state, isteği getiren tarayıcının çereziyle eşleşiyor mu? Çerez yoksa, state bağlı
 * değilse ya da özet tutmazsa false. Karşılaştırma sabit sürelidir (özetler eşit uzunlukta).
 */
export function isStateBoundToBrowser(payload: OAuthStatePayload, cookieBinding: string | undefined): boolean {
  if (!cookieBinding || !payload.browserBindingHash) return false;
  const expected = Buffer.from(payload.browserBindingHash, 'utf8');
  const actual = Buffer.from(hashBrowserBinding(cookieBinding), 'utf8');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/**
 * Tenant, rol, (varsa) davet token'ı ve KVKK onayını imzalanmış bir state string'ine dönüştürür.
 * `kvkkConsent` yalnız kayıt sayfasında kutu işaretlendiyse true gelir (GUV).
 * `browserBinding` (GUV-2) başlangıç ucunun tarayıcıya çerezle verdiği değerdir; verilmezse state
 * hiçbir tarayıcıya bağlı olmaz ve dönüş ucu onu reddeder.
 */
export function createOAuthState(
  tenantSlug: string,
  role: 'MENTOR' | 'MENTI',
  inviteToken?: string,
  kvkkConsent = false,
  browserBinding?: string,
): string {
  const payload: OAuthStatePayload = {
    tenantSlug,
    role,
    nonce: crypto.randomBytes(16).toString('hex'),
    ...(inviteToken ? { inviteToken } : {}),
    ...(kvkkConsent ? { kvkkConsent: true as const } : {}),
    ...(browserBinding ? { browserBindingHash: hashBrowserBinding(browserBinding) } : {}),
  };
  // AJ-87: tür bilgisi — state anahtarı erişim anahtarı yerine (ya da tersi) kullanılamasın.
  return jwt.sign({ ...payload, typ: TOKEN_TYPES.OAUTH_STATE }, config.jwt.secret, { expiresIn: STATE_EXPIRY_SECONDS });
}

/**
 * Callback'ten dönen state string'ini doğrular ve içeriğini döner.
 * @returns Geçerliyse payload, değilse null (süre dolmuş veya imza bozuk)
 */
export function verifyOAuthState(state: string): OAuthStatePayload | null {
  try {
    const decoded = jwt.verify(state, config.jwt.secret) as OAuthStatePayload & jwt.JwtPayload & { typ?: string };
    // AJ-87: yalnız state türü. Tür-siz eski state'e geçiş YOK: ömrü 10 dk, reddedilen kullanıcı
    // girişi yeniden başlatır (erişim anahtarı state yerine verilirse de burada düşer).
    if (decoded.typ !== TOKEN_TYPES.OAUTH_STATE) return null;
    // jwt.verify zaten exp kontrolü yapıyor; tip guard olarak alanları kontrol et
    if (!decoded.tenantSlug || !decoded.role || !decoded.nonce) return null;
    return {
      tenantSlug: decoded.tenantSlug,
      role: decoded.role,
      nonce: decoded.nonce,
      ...(typeof decoded.inviteToken === 'string' ? { inviteToken: decoded.inviteToken } : {}),
      ...(decoded.kvkkConsent === true ? { kvkkConsent: true as const } : {}),
      ...(typeof decoded.browserBindingHash === 'string' ? { browserBindingHash: decoded.browserBindingHash } : {}),
    };
  } catch {
    return null;
  }
}
