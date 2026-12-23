/**
 * Mentör panel metrikleri — saf eşleme birim testi (DB gerektirmez).
 *
 * Kapsam:
 *  - P-11: totalMentoringHours = dakika toplamı / 60, yuvarlanmış; veri yoksa 0.
 *  - P-12: isCertified — üyelik yoksa false.
 *  - P-13: activeMentis sayısı ≡ activeMentees liste uzunluğu (sayı ↔ liste tutarlı).
 *  - AJ-99: NPS ortalaması k-anonimlik eşiğinin (3) altında dönmez (npsSuppressed=true).
 *
 * Tek başına koşum: npx vitest run tests/mentor-metrics.unit.test.ts --reporter=verbose
 */

import { describe, it, expect } from 'vitest';
import { buildMentorMetricsResponse } from '../src/controllers/mentorMetricsController.js';
import { K_ANONYMITY_THRESHOLD } from '../src/services/mask.js';

const base = {
  pendingRequests: 0,
  completedMeetings: 0,
  activeMentees: [] as { id: string; fullName: string }[],
  avgNpsRaw: null as number | null,
  npsSampleSize: 0,
  avgMenteeRatingRaw: null as number | null,
  menteeRatingSampleSize: 0,
  totalDurationMin: null as number | null,
  isCertified: false,
  missingProfileCore: null,
};

describe('buildMentorMetricsResponse — P-11 mentörlük saati', () => {
  it('dakika toplamını saate yuvarlar (150 dk → 3 saat)', () => {
    expect(buildMentorMetricsResponse({ ...base, totalDurationMin: 150 }).totalMentoringHours).toBe(3);
  });

  it('tam olmayan saati yuvarlar (100 dk → 2 saat)', () => {
    expect(buildMentorMetricsResponse({ ...base, totalDurationMin: 100 }).totalMentoringHours).toBe(2);
  });

  it('veri yoksa (null) 0 saat', () => {
    expect(buildMentorMetricsResponse({ ...base, totalDurationMin: null }).totalMentoringHours).toBe(0);
  });
});

describe('buildMentorMetricsResponse — P-12 sertifika durumu', () => {
  it('üyelik yoksa/sertifikasız false', () => {
    expect(buildMentorMetricsResponse({ ...base, isCertified: false }).isCertified).toBe(false);
  });

  it('sertifikalıysa true', () => {
    expect(buildMentorMetricsResponse({ ...base, isCertified: true }).isCertified).toBe(true);
  });
});

describe('buildMentorMetricsResponse — P-13 aktif menti listesi', () => {
  it('activeMentis sayısı liste uzunluğuna eşit (sayı ↔ liste tutarlı)', () => {
    const mentees = [
      { id: 'a', fullName: 'Birinci Menti' },
      { id: 'b', fullName: 'İkinci Menti' },
    ];
    const out = buildMentorMetricsResponse({ ...base, activeMentees: mentees });
    expect(out.activeMentis).toBe(2);
    expect(out.activeMentees).toEqual(mentees);
  });

  it('boş listede sayı 0', () => {
    const out = buildMentorMetricsResponse({ ...base, activeMentees: [] });
    expect(out.activeMentis).toBe(0);
    expect(out.activeMentees).toEqual([]);
  });
});

describe('buildMentorMetricsResponse — mevcut alanlar korunur', () => {
  it('avgNps yuvarlanır, null geçer', () => {
    expect(buildMentorMetricsResponse({ ...base, avgNpsRaw: 7.6, npsSampleSize: 3 }).avgNps).toBe(8);
    expect(buildMentorMetricsResponse({ ...base, avgNpsRaw: null }).avgNps).toBeNull();
  });

  it('pendingRequests/completedMeetings düz geçer', () => {
    const out = buildMentorMetricsResponse({ ...base, pendingRequests: 3, completedMeetings: 5 });
    expect(out.pendingRequests).toBe(3);
    expect(out.completedMeetings).toBe(5);
  });
});

describe('buildMentorMetricsResponse — AJ-99 NPS k-anonimlik maskesi', () => {
  it.each([1, 2])('n=%i yanıtta ortalama DÖNMEZ, gizli işaretlenir', (n) => {
    const out = buildMentorMetricsResponse({ ...base, avgNpsRaw: 9.4, npsSampleSize: n });
    expect(out.avgNps).toBeNull();
    expect(out.npsSuppressed).toBe(true);
    expect(out.npsMinSampleSize).toBe(K_ANONYMITY_THRESHOLD);
    // Ne ortalama ne de gerçek yanıt sayısı yanıta sızar.
    expect(JSON.stringify(out)).not.toContain('9');
  });

  it('n=3 yanıtta ortalama döner (eşik dahil)', () => {
    const out = buildMentorMetricsResponse({ ...base, avgNpsRaw: 7.6, npsSampleSize: 3 });
    expect(out.avgNps).toBe(8);
    expect(out.npsSuppressed).toBe(false);
  });

  it('hiç yanıt yoksa gizli değil, yalnız veri yok (null)', () => {
    const out = buildMentorMetricsResponse({ ...base, avgNpsRaw: null, npsSampleSize: 0 });
    expect(out.avgNps).toBeNull();
    expect(out.npsSuppressed).toBe(false);
  });
});

describe('buildMentorMetricsResponse — AJ-38 menti değerlendirmesi (check-in) k-anonim', () => {
  it('hiç değerlendirme yoksa null, gizli değil', () => {
    const out = buildMentorMetricsResponse(base);
    expect(out.avgMenteeRating).toBeNull();
    expect(out.menteeRatingSuppressed).toBe(false);
    expect(out.menteeRatingMinSampleSize).toBe(K_ANONYMITY_THRESHOLD);
  });

  it('negatif: eşik altı (2 değerlendirme) ortalama dönmez, gizli işaretlenir', () => {
    const out = buildMentorMetricsResponse({ ...base, avgMenteeRatingRaw: 5, menteeRatingSampleSize: K_ANONYMITY_THRESHOLD - 1 });
    expect(out.avgMenteeRating).toBeNull();
    expect(out.menteeRatingSuppressed).toBe(true);
  });

  it('eşik ve üstünde tek ondalığa yuvarlı ortalama döner', () => {
    const out = buildMentorMetricsResponse({ ...base, avgMenteeRatingRaw: 4.333333, menteeRatingSampleSize: K_ANONYMITY_THRESHOLD });
    expect(out.avgMenteeRating).toBe(4.3);
    expect(out.menteeRatingSuppressed).toBe(false);
  });
});
