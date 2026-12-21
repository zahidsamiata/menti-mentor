import { z } from 'zod';

/**
 * K-08: profil sosyal bağlantıları yalnız ilgili platformun http(s) adresi olabilir
 * (LinkedIn alanına başka sitenin bağlantısı kaydedilemez). İki uç aynı kuralı kullanır:
 * `PATCH /api/users/me/profile` (userController) ve `PATCH /api/users/me/social`
 * (onboardingController). Boş dize ve null alanı temizler.
 */
const SOCIAL_PLATFORMS = {
  linkedin: { domain: 'linkedin.com', label: 'LinkedIn' },
  instagram: { domain: 'instagram.com', label: 'Instagram' },
} as const;

export type SocialPlatform = keyof typeof SOCIAL_PLATFORMS;

export function isPlatformUrl(value: string, platform: SocialPlatform): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  const { domain } = SOCIAL_PLATFORMS[platform];
  return host === domain || host.endsWith(`.${domain}`);
}

export function socialUrlSchema(platform: SocialPlatform) {
  const { domain, label } = SOCIAL_PLATFORMS[platform];
  return z.preprocess(
    (v) => (v === '' ? null : v),
    z
      .string()
      .trim()
      .max(300, 'Bağlantı en fazla 300 karakter olabilir.')
      .refine((v) => isPlatformUrl(v, platform), {
        message: `${label} alanına yalnız ${domain} adresi girilebilir (https://… ile başlamalı).`,
      })
      .nullable()
      .optional(),
  );
}

/**
 * KARAR-2 A: profildeki tek serbest bağlantı (kişisel site, portfolyo, YouTube…). Sosyal alanların
 * aksine alan adı serbesttir; ama mentör kartında başkasına tıklatılan bir bağlantı olduğu için:
 * yalnız `https:` (javascript:/data:/http: yok), kullanıcı adı/parola gömülü adres yok
 * (`https://kullanici:parola@…` — oltalama deseni), gerçek bir alan adı (nokta içeren host).
 */
export const WEBSITE_URL_MAX = 300;

export function isSafeWebsiteUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) return false;
  return true;
}

export function websiteUrlSchema() {
  return z.preprocess(
    (v) => (v === '' ? null : v),
    z
      .string()
      .trim()
      .max(WEBSITE_URL_MAX, `Bağlantı en fazla ${WEBSITE_URL_MAX} karakter olabilir.`)
      .refine(isSafeWebsiteUrl, {
        message: 'Bağlantı https:// ile başlayan geçerli bir web adresi olmalı.',
      })
      .nullable()
      .optional(),
  );
}
