/**
 * UserProfile etiket alanları (skillTags, goalTags, schools…) için tek temizleme kuralı.
 * Poison prevention: trim + küçük harf + izinli karakter + uzunluk + tekrar eleme.
 * Hata fırlatmaz: geçersiz ya da uzun girdiler ELENİR (kayıt akışı 400 ile kırılmaz).
 */
const TAG_SAFE_REGEX = /^[a-zğüşıöç0-9\s\-&\/\.,'()]+$/;
const DEFAULT_TAG_MAX_LENGTH = 80;
/** Beceri etiketinin en uzun hâli — kayıt akışı ve profil sayfası aynı sınırı kullanır. */
export const SKILL_TAG_MAX_LENGTH = 60;

// 'İ'.toLowerCase() iki karakter üretir: 'i' + birleşen nokta (U+0307). Nokta atılmazsa etiket izinli
// karakter süzgecine takılıp sessizce siliniyordu ("İletişim & PR", "İnsan Kaynakları").
const COMBINING_DOT_ABOVE = /\u0307/g;

export function sanitizeTags(raw: string[] | undefined, maxLen = DEFAULT_TAG_MAX_LENGTH): string[] {
  if (!Array.isArray(raw)) return [];
  const out = raw
    .map((t) => (typeof t === 'string' ? t.trim().toLowerCase().replace(COMBINING_DOT_ABOVE, '') : ''))
    .filter((t) => t.length > 0 && t.length <= maxLen && TAG_SAFE_REGEX.test(t));
  return [...new Set(out)];
}
