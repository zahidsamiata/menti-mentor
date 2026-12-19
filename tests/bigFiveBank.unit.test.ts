/**
 * Big Five senaryo bankası — yapı + sayım birim testleri (BF-1).
 *
 * Amaç: bankanın kaynak belgeyle (39 senaryo · 117 şık · 5 çekirdek) birebir
 * örtüştüğünü ve etiket → ağırlık çevirisinin tek sabitten tutarlı yapıldığını
 * DB'siz kanıtlamak. Kaynak belge sayımı dört kez yanlış yapılmıştı → sayım kodda.
 *
 *   npx vitest run tests/bigFiveBank.unit.test.ts
 */

import { describe, it, expect } from 'vitest';
import {
  BIG_FIVE_BANK,
  BIG_FIVE_CORE,
  BIG_FIVE_POOL,
  BIG_FIVE_TAG_WEIGHTS,
  tagToWeights,
  type BigFiveDimension,
} from '../src/data/bigFiveBank.js';

function countBy<T>(items: readonly T[], keyOf: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[keyOf(item)] = (out[keyOf(item)] ?? 0) + 1;
  return out;
}

describe('bigFiveBank — sayımlar', () => {
  it('39 senaryo · 117 şık · 5 çekirdek · 34 havuz', () => {
    expect(BIG_FIVE_BANK).toHaveLength(39);
    expect(BIG_FIVE_CORE).toHaveLength(5);
    expect(BIG_FIVE_POOL).toHaveLength(34);
    expect(BIG_FIVE_BANK.flatMap((s) => s.options)).toHaveLength(117);
    expect(BIG_FIVE_BANK.filter((s) => s.tier === 'CORE')).toHaveLength(5);
    expect(BIG_FIVE_BANK.filter((s) => s.tier === 'POOL')).toHaveLength(34);
  });

  it('her senaryoda tam 3 şık, anahtarlar benzersiz A/B/C; şık metinleri senaryo içinde benzersiz', () => {
    for (const s of BIG_FIVE_BANK) {
      expect(s.options.map((o) => o.key).sort()).toEqual(['A', 'B', 'C']);
      expect(new Set(s.options.map((o) => o.label)).size).toBe(3);
      expect(s.scenario.trim().length).toBeGreaterThan(0);
    }
  });

  it('kodlar benzersiz ve biçimli; sıra numaraları katman içinde benzersiz ve kesintisiz', () => {
    expect(new Set(BIG_FIVE_BANK.map((s) => s.code)).size).toBe(39);
    expect(BIG_FIVE_CORE.map((s) => s.code)).toEqual(['BF_CORE_1', 'BF_CORE_2', 'BF_CORE_3', 'BF_CORE_4', 'BF_CORE_5']);
    for (const s of BIG_FIVE_POOL) expect(s.code).toMatch(/^BF_P\d{2}$/);
    expect(BIG_FIVE_CORE.map((s) => s.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(BIG_FIVE_POOL.map((s) => s.sequence)).toEqual(Array.from({ length: 34 }, (_, i) => i + 1));
  });

  it('belgedeki boş/çıkarılmış numaralar (U5, A7) bankada yok; özgün etiketler benzersiz', () => {
    const refs = BIG_FIVE_POOL.map((s) => s.sourceRef);
    expect(refs).not.toContain('U5');
    expect(refs).not.toContain('A7');
    expect(new Set(refs).size).toBe(34);
  });

  it('havuz bölüm dağılımı belgeyle aynı: uyumluluk 8 · denge 7 · sorumluluk 7 · açıklık 6 · dışadönüklük 6', () => {
    expect(countBy(BIG_FIVE_POOL, (s) => s.dimension ?? 'none')).toEqual({
      agreeableness: 8,
      emotionalStability: 7,
      conscientiousness: 7,
      openness: 6,
      extraversion: 6,
    });
    for (const s of BIG_FIVE_CORE) expect(s.dimension).toBeUndefined();
  });

  it('havuzda yan sinyal olmayan her şık senaryonun bölüm boyutunu ölçer', () => {
    for (const s of BIG_FIVE_POOL) {
      for (const o of s.options.filter((opt) => !opt.tag.sideSignal)) {
        expect(o.tag.dimension, `${s.sourceRef} / ${o.key}`).toBe(s.dimension);
      }
    }
  });

  it('çekirdek dağılımı (15 şık) belgenin düzeltilmiş beyanıyla aynı: uyumluluk 5 · sorumluluk 4 · denge 2 · dışadönüklük 2 · açıklık 2', () => {
    const coreOptions = BIG_FIVE_CORE.flatMap((s) => s.options);
    expect(coreOptions).toHaveLength(15);
    expect(coreOptions.some((o) => o.tag.sideSignal)).toBe(false);
    expect(countBy(coreOptions, (o) => o.tag.dimension)).toEqual({
      agreeableness: 5,
      conscientiousness: 4,
      emotionalStability: 2,
      extraversion: 2,
      openness: 2,
    });
  });

  it('yan sinyal sayısı: 12 (belgedeki "(yan sinyal)" işaretleri)', () => {
    expect(BIG_FIVE_BANK.flatMap((s) => s.options).filter((o) => o.tag.sideSignal)).toHaveLength(12);
  });
});

describe('bigFiveBank — etiket → ağırlık', () => {
  const DIMS: BigFiveDimension[] = ['openness', 'conscientiousness', 'extraversion', 'agreeableness', 'emotionalStability'];

  it('önerilen değerler: yüksek +3 · orta +1 · düşük −3 · yan sinyal ×0.5', () => {
    expect(BIG_FIVE_TAG_WEIGHTS.level).toEqual({ HIGH: 3, MEDIUM: 1, LOW: -3 });
    expect(BIG_FIVE_TAG_WEIGHTS.sideSignalFactor).toBe(0.5);
    expect(tagToWeights({ dimension: 'agreeableness', level: 'HIGH', sideSignal: true }).a).toBe(1.5);
    expect(tagToWeights({ dimension: 'agreeableness', level: 'LOW', sideSignal: true }).a).toBe(-1.5);
  });

  it('boyut eşlemesi: açıklık→o, sorumluluk→c, dışadönüklük→e, uyumluluk→a; tek boyut dolu, diğerleri 0', () => {
    const expected: Record<string, string> = { openness: 'o', conscientiousness: 'c', extraversion: 'e', agreeableness: 'a' };
    for (const [dim, key] of Object.entries(expected)) {
      const w = tagToWeights({ dimension: dim as BigFiveDimension, level: 'HIGH', sideSignal: false });
      expect(w[key as keyof typeof w]).toBe(3);
      expect(Object.values(w).filter((v) => v !== 0)).toHaveLength(1);
    }
  });

  it('duygusal denge n kanalına TERS yazılır: yüksek denge = negatif n, düşük denge = pozitif n', () => {
    expect(tagToWeights({ dimension: 'emotionalStability', level: 'HIGH', sideSignal: false }).n).toBe(-3);
    expect(tagToWeights({ dimension: 'emotionalStability', level: 'LOW', sideSignal: false }).n).toBe(3);
    expect(tagToWeights({ dimension: 'emotionalStability', level: 'LOW', sideSignal: true }).n).toBe(1.5);
  });

  it('"orta" şıklar 0 ağırlık taşımaz (puanlayıcı 0\'ı atlar, sayılmazdı)', () => {
    for (const dim of DIMS) {
      const w = tagToWeights({ dimension: dim, level: 'MEDIUM', sideSignal: false });
      expect(Object.values(w).some((v) => v !== 0)).toBe(true);
    }
    const mediumOptions = BIG_FIVE_BANK.flatMap((s) => s.options).filter((o) => o.tag.level === 'MEDIUM');
    expect(mediumOptions.length).toBeGreaterThan(0);
    for (const o of mediumOptions) expect(Object.values(o.weights).some((v) => v !== 0)).toBe(true);
  });

  it('bankadaki her şıkkın ağırlığı etiketinden türetilir ve |ağırlık| ≤ 3', () => {
    for (const s of BIG_FIVE_BANK) {
      for (const o of s.options) {
        expect(o.weights).toEqual(tagToWeights(o.tag));
        for (const v of Object.values(o.weights)) expect(Math.abs(v)).toBeLessThanOrEqual(3);
      }
    }
  });
});
