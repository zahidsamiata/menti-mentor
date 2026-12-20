/**
 * BF-3 — eşleştirmenin kişilik payı: Big Five benzerlik formülü + DISC'e düşme + bayrak kapalı
 * regresyonu (computeTotalScore Big Five argümanları verilmezse BF-3 öncesiyle BİREBİR aynı).
 */
import { describe, it, expect } from 'vitest';
import {
  BIG_FIVE_SIMILARITY_WEIGHTS,
  computeBigFiveScore,
  computeDiscScore,
  computeTotalScore,
} from '../src/services/scoring.js';

const P = (o: number, c: number, e: number, a: number, n: number) => ({ o, c, e, a, n });

describe('BF-3 · computeBigFiveScore', () => {
  it('ağırlıklar toplamı 1', () => {
    const sum = Object.values(BIG_FIVE_SIMILARITY_WEIGHTS).reduce((x, y) => x + y, 0);
    expect(sum).toBeCloseTo(1, 10);
  });

  it('aynı profil → 100', () => {
    expect(computeBigFiveScore(P(30, 60, 70, 40, 55), P(30, 60, 70, 40, 55))).toBe(100);
  });

  it('tam zıt profil → 0', () => {
    expect(computeBigFiveScore(P(0, 0, 0, 0, 0), P(100, 100, 100, 100, 100))).toBe(0);
  });

  it('simetrik (mentör/menti yer değiştirince aynı)', () => {
    const a = P(20, 80, 50, 65, 30);
    const b = P(70, 40, 55, 20, 60);
    expect(computeBigFiveScore(a, b)).toBe(computeBigFiveScore(b, a));
  });

  it('sorumluluk farkı dışadönüklük farkından daha çok düşürür (ağırlık 0.25 > 0.15)', () => {
    const base = P(50, 50, 50, 50, 50);
    expect(computeBigFiveScore(base, P(50, 90, 50, 50, 50))).toBeLessThan(computeBigFiveScore(base, P(50, 50, 90, 50, 50)));
  });

  it('elle hesap: yalnız c 40 fark → 100 − 0.25×40 = 90', () => {
    expect(computeBigFiveScore(P(50, 50, 50, 50, 50), P(50, 90, 50, 50, 50))).toBe(90);
  });
});

describe('BF-3 · computeTotalScore kişilik kaynağı', () => {
  const base = { mentiTags: ['yazilim'], mentorTags: ['yazilim'], mentiDisc: 'D' as const, mentorDisc: 'S' as const };

  it('iki tarafta Big Five varsa kişilik payı Big Five\'tan', () => {
    const r = computeTotalScore({ ...base, mentiBigFive: P(50, 50, 50, 50, 50), mentorBigFive: P(50, 90, 50, 50, 50) });
    expect(r.personalitySource).toBe('BIG_FIVE');
    expect(r.discScore).toBe(90);
    expect(r.totalScore).toBe(Math.round((100 * 0.6 + 90 * 0.4) * 10) / 10);
  });

  it.each([
    ['menti eksik', null, P(1, 2, 3, 4, 5)],
    ['mentör eksik', P(1, 2, 3, 4, 5), null],
    ['ikisi de eksik', null, null],
  ])('%s → DISC skoruna düşer', (_label, mentiBigFive, mentorBigFive) => {
    const r = computeTotalScore({ ...base, mentiBigFive, mentorBigFive });
    expect(r.personalitySource).toBe('DISC');
    expect(r.discScore).toBe(computeDiscScore('D', 'S'));
  });

  it('bayrak kapalı regresyonu: Big Five argümanı yokken sonuç BF-3 öncesiyle birebir', () => {
    const cases = [
      { ...base },
      { mentiTags: [], mentorTags: ['x'], mentiDisc: null, mentorDisc: null },
      { mentiTags: ['a', 'b'], mentorTags: ['a'], mentiDisc: 'C' as const, mentorDisc: 'D' as const,
        mentiVector: { D: 0.1, I: 0.2, S: 0.3, C: 0.4, confidence: 0.5 }, qualityMultiplier: 1.1, sectorWeight: 0.7, discWeight: 0.3 },
    ];
    for (const c of cases) {
      const r = computeTotalScore(c);
      const sector = r.sectorScore;
      const disc = computeDiscScore(c.mentiDisc, c.mentorDisc, (c as { mentiVector?: never }).mentiVector);
      const expected = Math.min(100, Math.round((sector * (c.sectorWeight ?? 0.6) + disc * (c.discWeight ?? 0.4)) * (c.qualityMultiplier ?? 1) * 10) / 10);
      expect(r.discScore).toBe(disc);
      expect(r.totalScore).toBe(expected);
      expect(r.personalitySource).toBe('DISC');
    }
  });
});
