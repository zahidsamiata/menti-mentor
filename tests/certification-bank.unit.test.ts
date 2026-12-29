/**
 * Sertifika senaryo bankasının değişmezleri (DB'siz).
 *
 * Banka canlıya elle yazıldığı için hata ancak mentör sınava girince görünür; yapı,
 * konu sayısı ve sahneyi başka konudan ayıran ifadeler burada kilitlenir.
 */
import { describe, expect, it } from 'vitest';
import { CERT_QUESTIONS } from '../prisma/certification-bank.js';
import { isFirstAttemptPass, requiredToPass } from '../src/services/certification.service.js';

const byCode = new Map(CERT_QUESTIONS.map((q) => [q.code, q]));

describe('sertifika senaryo bankası', () => {
  it('11 konu, her konuda A ve B varyantı; kodlar tekil', () => {
    const variantsByTopic = new Map<string, string[]>();
    for (const q of CERT_QUESTIONS) {
      variantsByTopic.set(q.topic, [...(variantsByTopic.get(q.topic) ?? []), q.variant]);
    }
    expect(CERT_QUESTIONS).toHaveLength(22);
    expect(variantsByTopic.size).toBe(11);
    for (const variants of variantsByTopic.values()) expect(variants).toEqual(['A', 'B']);
    expect(byCode.size).toBe(22);
    expect(requiredToPass(variantsByTopic.size)).toBe(9);
  });

  it('kritik konular: geri bildirim, sınır, gizlilik, kriz', () => {
    const redLine = new Set(CERT_QUESTIONS.filter((q) => q.isRedLine).map((q) => q.topic));
    expect([...redLine].sort()).toEqual(['gizlilik-guven', 'kriz-yonetimi', 'sinir-koyma', 'yapici-geri-bildirim']);
    for (const q of CERT_QUESTIONS) expect(q.isRedLine).toBe(redLine.has(q.topic));
  });

  it.each(CERT_QUESTIONS.map((q) => [q.code, q] as const))('%s: A-D şıkları beklenen puanları taşır, metinler dolu', (_code, q) => {
    expect(q.options.map((o) => o.key)).toEqual(['A', 'B', 'C', 'D']);
    // Kriz B'de kuruma haber vermeyen iki şık da geçmez (PO 2026-12-29); 2 puan yok.
    const expectedScores = q.code === 'CERT_V2_04_B' ? [0, 1, 1, 3] : [0, 1, 2, 3];
    expect(q.options.map((o) => o.competencyScore).sort()).toEqual(expectedScores);
    for (const text of [q.scenario, ...q.options.flatMap((o) => [o.label, o.explanation])]) {
      expect(text.length).toBeGreaterThan(20);
      // Belgeden kalan yer tutucu / işaret kullanıcıya görünmesin.
      expect(text).not.toMatch(/sert_|[{}*⚠→]|GEÇER|ELER|GEÇİLMEZ|kaynak doğrulanmadı/);
    }
  });

  it('kriz B: riski "aramızda" tutan şık geçmez', () => {
    const option = byCode.get('CERT_V2_04_B')!.options.find((o) => o.label.includes('aramızda kalsın'))!;
    expect(isFirstAttemptPass(option.competencyScore, true)).toBe(false);
  });

  it('doğru cevabın harfi sabit değil', () => {
    const bestKeys = new Set(CERT_QUESTIONS.map((q) => q.options.find((o) => o.competencyScore === 3)!.key));
    expect(bestKeys.size).toBe(4);
  });

  it('sahneyi başka konudan ayıran ifadeler korunur', () => {
    expect(byCode.get('CERT_V2_10_A')!.scenario).toContain('sonuçlar iyi');
    expect(byCode.get('CERT_V2_04_A')!.scenario).toContain('Son görüşmede zorlandığını söylemişti');
    expect(byCode.get('CERT_V2_05_A')!.scenario).toContain('sen o birkaç kişiden birisin');
    for (const code of ['CERT_V2_06_A', 'CERT_V2_06_B']) {
      expect(byCode.get(code)!.scenario).not.toMatch(/zorlan/); // risk sinyali eklenirse sahne krize kayar
    }
  });
});
