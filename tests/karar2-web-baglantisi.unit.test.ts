/**
 * KARAR-2 A — profildeki tek serbest bağlantının doğrulaması (DB'siz).
 * Mentör kartında başkasına tıklatıldığı için yalnız https, gömülü kimlik bilgisi yok, gerçek alan adı.
 */
import { describe, it, expect } from 'vitest';
import { isSafeWebsiteUrl, websiteUrlSchema, WEBSITE_URL_MAX } from '../src/services/socialUrl.js';

describe('KARAR-2 A: isSafeWebsiteUrl', () => {
  it.each([
    'https://ornek.com',
    'https://www.youtube.com/@kanal',
    'https://ornek.com.tr/portfolyo?x=1#bolum',
  ])('kabul: %s', (url) => {
    expect(isSafeWebsiteUrl(url)).toBe(true);
  });

  it.each([
    'http://ornek.com',                // şifresiz bağlantı
    'javascript:alert(1)',             // betik
    'data:text/html,<b>x</b>',         // gömülü içerik
    'https://kullanici:parola@ornek.com', // oltalama deseni
    'https://kullanici@ornek.com',
    'https://localhost',               // alan adı değil
    'ornek.com',                       // şema yok
    'ftp://ornek.com',
    '',
  ])('red: %s', (url) => {
    expect(isSafeWebsiteUrl(url)).toBe(false);
  });
});

describe('KARAR-2 A: websiteUrlSchema', () => {
  const schema = websiteUrlSchema();

  it('boş dize ve null alanı temizler (null), alan yoksa dokunmaz (undefined)', () => {
    expect(schema.parse('')).toBeNull();
    expect(schema.parse(null)).toBeNull();
    expect(schema.parse(undefined)).toBeUndefined();
  });

  it('baştaki/sondaki boşluğu kırpar', () => {
    expect(schema.parse('  https://ornek.com  ')).toBe('https://ornek.com');
  });

  it('sınırı aşan uzunluk reddedilir', () => {
    const long = `https://ornek.com/${'a'.repeat(WEBSITE_URL_MAX)}`;
    expect(schema.safeParse(long).success).toBe(false);
  });

  it('http reddedilir; mesaj Türkçe', () => {
    const r = schema.safeParse('http://ornek.com');
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toMatch(/https:\/\//);
  });
});
