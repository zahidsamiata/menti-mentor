/**
 * AJ-29 — vekil (reverse proxy) arkasında gerçek istemci IP'si.
 *
 * Canlıda backend Traefik'in arkasında çalışır: Express `trust proxy` ayarı olmadan `req.ip`
 * her istekte vekilin kendi adresidir → IP bazlı sınırlar (giriş, şifre sıfırlama, kayıt,
 * platform girişi) bütün kullanıcıları TEK kovada sayar; bir kişinin denemeleri herkesi kilitler.
 *
 * `TRUST_PROXY` ortam değişkeni: güvenilen vekil "atlama" sayısı (tam sayı) ya da `false`.
 * Varsayılan: production'da 1 (tek vekil: Traefik), diğer ortamlarda kapalı — yerelde istemcinin
 * gönderdiği X-Forwarded-For başlığına güvenilmez. Sayıdan fazlası güvenilmez: istemci başlığa
 * sahte adres eklese bile Express yalnız vekilin eklediği son girdiyi kullanır.
 */
import type { Express } from 'express';

export type TrustProxySetting = number | false;

export function resolveTrustProxy(raw: string | undefined, nodeEnv: string | undefined): TrustProxySetting {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value === '') return nodeEnv === 'production' ? 1 : false;
  if (value === 'false' || value === '0') return false;
  const hops = Number(value);
  if (Number.isInteger(hops) && hops > 0 && hops <= 5) return hops;
  // Geçersiz değer: güvenli tarafta kal (başlığa güvenme) — yanlış yazım sınırları açmasın.
  return false;
}

export function applyTrustProxy(app: Express, setting: TrustProxySetting = resolveTrustProxy(process.env['TRUST_PROXY'], process.env['NODE_ENV'])): void {
  app.set('trust proxy', setting);
}
