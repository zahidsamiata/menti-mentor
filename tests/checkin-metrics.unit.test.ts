/**
 * AJ-38 — check-in'den beslenen metrikler (saf, DB'siz).
 * - Başarı oranı = overallRating ≥ 4 payı; 3 değerlendirmeden az → gizli (oran ve sayılar dönmez).
 * - Puan ortalaması: eşik altı gizli, hiç yoksa "veri yok" (gizli değil), tek ondalık.
 *
 * Tek başına koşum: npx vitest run tests/checkin-metrics.unit.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  buildCheckInSuccessRate,
  maskRatingAverage,
  CHECKIN_METRICS_CONFIG,
} from '../src/services/checkInMetrics.js';
import { K_ANONYMITY_THRESHOLD } from '../src/services/mask.js';

describe('buildCheckInSuccessRate', () => {
  it('hiç değerlendirme yoksa null, gizli değil', () => {
    expect(buildCheckInSuccessRate(0, 0)).toMatchObject({ percent: null, positive: 0, total: 0, suppressed: false });
  });

  it('negatif: eşik altı değerlendirmede oran ve sayılar dönmez', () => {
    const r = buildCheckInSuccessRate(2, K_ANONYMITY_THRESHOLD - 1);
    expect(r).toMatchObject({ percent: null, positive: 0, total: 0, suppressed: true });
  });

  it('eşik ve üstünde yuvarlı yüzde + pay/payda', () => {
    expect(buildCheckInSuccessRate(4, 7)).toMatchObject({ percent: 57, positive: 4, total: 7, suppressed: false });
  });

  it('KARAR-132 C: olumlu ya da olumsuz sayısı eşik altındaysa oran gizli (%100/%0 yok)', () => {
    expect(buildCheckInSuccessRate(2, 3)).toMatchObject({ percent: null, suppressed: true });
    expect(buildCheckInSuccessRate(0, 5)).toMatchObject({ percent: null, suppressed: true });
    expect(buildCheckInSuccessRate(5, 5)).toMatchObject({ percent: null, positive: 0, total: 0, suppressed: true });
  });

  it('eşikler yanıtta (ekran metni sabitten kurulsun)', () => {
    const r = buildCheckInSuccessRate(3, 4);
    expect(r.minSampleSize).toBe(K_ANONYMITY_THRESHOLD);
    expect(r.positiveRatingMin).toBe(CHECKIN_METRICS_CONFIG.positiveRatingMin);
  });
});

describe('maskRatingAverage', () => {
  it('hiç değerlendirme yoksa null, gizli değil', () => {
    expect(maskRatingAverage(null, 0)).toEqual({ average: null, suppressed: false, minSampleSize: K_ANONYMITY_THRESHOLD });
  });

  it('negatif: eşik altında ortalama dönmez', () => {
    expect(maskRatingAverage(5, K_ANONYMITY_THRESHOLD - 1)).toMatchObject({ average: null, suppressed: true });
  });

  it('eşikte tek ondalık', () => {
    expect(maskRatingAverage(3.666, K_ANONYMITY_THRESHOLD).average).toBe(3.7);
  });
});
