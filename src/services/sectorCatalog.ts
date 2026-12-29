import { z } from 'zod';

/**
 * Sektör listesi — TEK KAYNAK. Kayıt formu, profil seçimi, etiket önerisi ve eşleştirme bunu kullanır.
 * Ön yüzdeki kopyası (`frontend/src/lib/sectorCatalog.ts`) çatı repodaki testle bu dosyaya eşit tutulur.
 *
 * Karşılaştırma her zaman `sectorTagKey` ile yapılır: serbest yazıldığı dönemden kalan "YAZILIM",
 * "yazilim", "yazılım" gibi kayıtlar, veritabanı dönüştürülmeden aynı alan sayılır.
 */
interface CatalogSector {
  label: string;
  /** IndustryNode.code (taksonomi ağacı); karşılığı yoksa null → taksonomi bileşeni nötr kalır. */
  industryCode: string | null;
}

export const SECTOR_CATALOG: readonly CatalogSector[] = [
  { label: 'Teknoloji',        industryCode: 'TEK' },
  { label: 'Finans',           industryCode: 'FIN' },
  { label: 'Sağlık',           industryCode: 'SAG' },
  { label: 'Eğitim',           industryCode: 'EGT' },
  { label: 'Pazarlama',        industryCode: 'FIN.MRK' },
  { label: 'Hukuk',            industryCode: 'HUK' },
  { label: 'Danışmanlık',      industryCode: 'INS' },
  { label: 'Girişimcilik',     industryCode: 'FIN.GRS' },
  { label: 'Mühendislik',      industryCode: 'TEK' },
  { label: 'Tasarım & UX',     industryCode: 'TEK.URN' },
  { label: 'İnsan Kaynakları', industryCode: 'INS.IK' },
  { label: 'Akademi',          industryCode: 'EGT.AKD' },
  { label: 'Sivil Toplum',     industryCode: 'STK' },
  { label: 'Kamu',             industryCode: 'STK' },
  { label: 'Medya & İletişim', industryCode: 'YRT' },
  { label: 'Kültür & Sanat',   industryCode: 'YRT' },
  { label: 'Diğer',            industryCode: null },
];

// NFD ayrıştırması ş→s+çengel, i̇→i+nokta üretir; bu aralık o işaretleri atar.
const COMBINING_MARKS = /[\u0300-\u036f]/g;
const SEPARATORS = /[\s\-&/.]+/g;
// 'İ'.toLowerCase() → 'i' + birleşen nokta; saklanan değerde bu görünmez nokta kalmasın.
const COMBINING_DOT_ABOVE = /\u0307/g;

/** Karşılaştırma anahtarı: harf boyu, Türkçe harf (ı/i, ş/s…) ve ayraç (boşluk, -, &) farkı yok sayılır. */
export function sectorTagKey(tag: string): string {
  const lowered = tag.trim().toLowerCase();
  const key = lowered
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .replace(/ı/g, 'i')
    .replace(SEPARATORS, ' ')
    .trim();
  return key || lowered;
}

const CATALOG_BY_KEY = new Map(SECTOR_CATALOG.map((sector) => [sectorTagKey(sector.label), sector]));

/** Saklanacak ve gösterilecek yazım: listedeki alansa listenin yazımı, değilse küçük harfli hâli. */
export function canonicalSectorTag(tag: string): string {
  const known = CATALOG_BY_KEY.get(sectorTagKey(tag));
  if (known) return known.label.toLocaleLowerCase('tr-TR');
  return tag.trim().toLowerCase().replace(COMBINING_DOT_ABOVE, '').replace(/\s+/g, ' ');
}

/** Listeyi saklama yazımına çevirir; aynı alanın farklı yazımlarından ilkini tutar. */
export function canonicalSectorTags(tags: readonly string[]): string[] {
  const byKey = new Map<string, string>();
  for (const tag of tags) {
    const key = sectorTagKey(tag);
    if (key && !byKey.has(key)) byKey.set(key, canonicalSectorTag(tag));
  }
  return [...byKey.values()];
}

export function isCatalogSector(tag: string): boolean {
  return CATALOG_BY_KEY.has(sectorTagKey(tag));
}

/** Etiketlerdeki son liste sektörünün taksonomi kodu (kayıt formundaki "son seçim" kuralı). */
export function industryCodeOf(tags: readonly string[]): string | null {
  const last = tags.filter(isCatalogSector).at(-1);
  return last === undefined ? null : (CATALOG_BY_KEY.get(sectorTagKey(last))?.industryCode ?? null);
}

/**
 * Dışarıdan gelen sektör etiketi (poison prevention: izinli karakter + uzunluk). Birleşen nokta
 * süzgeçten ÖNCE atılır: eski kayıttaki "i̇nsan kaynakları" profil formundan geri gelince 400 almasın.
 */
export const sectorTagSchema = z
  .string()
  .transform((tag) => tag.replace(COMBINING_DOT_ABOVE, '').trim())
  .pipe(
    z.string().min(1).max(50).regex(
      /^[a-zA-Z0-9ğüşıöçĞÜŞİÖÇ\s\-&/.]+$/,
      'Etiket yalnızca harf, rakam, boşluk ve - & / . karakterlerini içerebilir.',
    ),
  )
  .transform(canonicalSectorTag);
