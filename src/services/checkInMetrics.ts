/**
 * AJ-38 (KARAR-44 C md.5 + KARAR-12): görüşme değerlendirmesinden (MeetingCheckIn) beslenen metrikler.
 *
 * Neden: mentör panelindeki ortalama kartı ve yönetici KPI'daki "başarı" göstergesi FeedbackLog'u
 * okuyordu; FeedbackLog'un tek yazıcısının ön yüzde çağıranı yok → iki kart sonsuza kadar boş kalıyordu.
 * Görüşme değerlendirmesinin kaynağı check-in'dir (KARAR-12).
 *
 * Eşleme (belgelenmiş tanım):
 * - "Başarı oranı" (yönetici KPI) = kurumdaki check-in'lerden `overallRating ≥ positiveRatingMin` (4)
 *   olanların yüzdesi. overallRating = "Bu görüşme ne kadar değerliydi?" (1-5). 4-5 "değerli" sayılır.
 *   Mentör ve menti değerlendirmeleri birlikte sayılır (ikisi de görüşmenin değerini puanlar).
 * - "Menti değerlendirmesi" (mentör paneli) = mentörün görüşmelerinde MENTİ rolüyle verilen
 *   check-in'lerin overallRating ortalaması (1-5, tek ondalık). Mentörün kendi değerlendirmesi girmez.
 * - NPS (0-10 tavsiye puanı) check-in'de yok; tek NPS alanı KARAR-89'a bağlı (PN-10) — NPS kartı ayrı kalır.
 *
 * k-anonimlik (KARAR-77 A, `mask.ts` K_ANONYMITY_THRESHOLD = 3): eşiğin altındaki değerlendirme
 * sayısına dayanan oran/ortalama dönmez (null) ve sayı 0'a indirgenir — mentör tek tek mentilerin
 * puanını ortalamadan okuyamasın. Eşik yalnız değerlendirme SAYISINA uygulanır (NPS ortalamasındaki
 * maskNpsSample ile aynı kural).
 */

import { applyKAnonymity, isCellSuppressed, K_ANONYMITY_THRESHOLD } from './mask.js';

export const CHECKIN_METRICS_CONFIG = {
  /** overallRating bu değer ve üstündeyse görüşme "değerli" (başarılı) sayılır (1-5 ölçeği). */
  positiveRatingMin: 4,
} as const;

export interface CheckInSuccessRate {
  /** Tam sayıya yuvarlı yüzde. Eşik altı ya da hiç değerlendirme yoksa null. */
  percent: number | null;
  /** Eşik altıysa 0 (gizli). */
  positive: number;
  /** Eşik altıysa 0 (gizli). */
  total: number;
  suppressed: boolean;
  minSampleSize: number;
  positiveRatingMin: number;
}

/** Başarı oranı (saf — DB yok). */
export function buildCheckInSuccessRate(rawPositive: number, rawTotal: number): CheckInSuccessRate {
  const base = { minSampleSize: K_ANONYMITY_THRESHOLD, positiveRatingMin: CHECKIN_METRICS_CONFIG.positiveRatingMin };
  if (rawTotal <= 0) return { ...base, percent: null, positive: 0, total: 0, suppressed: false };
  const total = applyKAnonymity(rawTotal);
  if (total.suppressed) return { ...base, percent: null, positive: 0, total: 0, suppressed: true };
  // KARAR-132 C: olumlu ya da olumsuz değerlendirme sayısı eşik altındaysa oran gizlenir —
  // "%100 olumlu" küçük grupta her kişinin verdiği puanı açığa vurur.
  if (isCellSuppressed(rawPositive, rawTotal)) return { ...base, percent: null, positive: 0, total: 0, suppressed: true };
  return {
    ...base,
    percent: Math.round((rawPositive * 100) / total.count),
    positive: rawPositive,
    total: total.count,
    suppressed: false,
  };
}

export interface MaskedRatingAverage {
  /** 1-5 ortalama, tek ondalık. Eşik altı ya da hiç değerlendirme yoksa null. */
  average: number | null;
  suppressed: boolean;
  minSampleSize: number;
}

/** Puan ortalamasını k-anonimlik eşiğine göre gösterime hazırlar (saf). */
export function maskRatingAverage(rawAverage: number | null, sampleSize: number): MaskedRatingAverage {
  if (sampleSize <= 0 || rawAverage === null) {
    return { average: null, suppressed: false, minSampleSize: K_ANONYMITY_THRESHOLD };
  }
  if (applyKAnonymity(sampleSize).suppressed) {
    return { average: null, suppressed: true, minSampleSize: K_ANONYMITY_THRESHOLD };
  }
  return { average: Math.round(rawAverage * 10) / 10, suppressed: false, minSampleSize: K_ANONYMITY_THRESHOLD };
}
