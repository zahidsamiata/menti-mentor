/**
 * BF-3 — Big Five akışının saf parçaları (DB'siz): sabit sıra, ilerleme, profil hesabı,
 * profil okuma kapısı ve istemciye giden senaryonun etiket/ağırlık taşımaması.
 */
import { describe, it, expect } from 'vitest';
import {
  BIG_FIVE_CORE_TOTAL,
  BIG_FIVE_TOTAL,
  buildProgress,
  computeBigFiveProfile,
  findCoreCompletedAt,
  findNextScenario,
  parseBigFiveProfile,
  toPublicScenario,
  type BigFiveAnswer,
} from '../src/services/bigFiveProfileService.js';
import { BIG_FIVE_BANK, BIG_FIVE_CORE } from '../src/data/bigFiveBank.js';
import { BigFiveProfileWriteSchema } from '../src/services/jsonFieldSchemas.js';

const answer = (code: string, mostKey = 'A', leastKey = 'C'): BigFiveAnswer => ({ scenarioCode: code, mostKey, leastKey });
const coreAnswers = (most = 'A', least = 'C') => BIG_FIVE_CORE.map((s) => answer(s.code, most, least));

describe('BF-3 · sabit sıra (KARAR-62 C)', () => {
  it('hiç cevap yoksa ilk senaryo BF_CORE_1', () => {
    expect(findNextScenario(new Set())?.code).toBe('BF_CORE_1');
  });

  it('çekirdek bitince havuzun ilki BF_P01 gelir', () => {
    expect(findNextScenario(new Set(BIG_FIVE_CORE.map((s) => s.code)))?.code).toBe('BF_P01');
  });

  it('aradaki boşluk önce doldurulur (herkes aynı sırayı görür)', () => {
    expect(findNextScenario(new Set(['BF_CORE_1', 'BF_CORE_3']))?.code).toBe('BF_CORE_2');
  });

  it('tümü bitince null', () => {
    expect(findNextScenario(new Set(BIG_FIVE_BANK.map((s) => s.code)))).toBeNull();
  });
});

describe('BF-3 · ilerleme (cevaplanan / toplam)', () => {
  it('boş: %0, çekirdek eksik', () => {
    expect(buildProgress(new Set())).toEqual({
      answered: 0, total: BIG_FIVE_TOTAL, coreAnswered: 0, coreTotal: BIG_FIVE_CORE_TOTAL,
      coreComplete: false, completionPercent: 0,
    });
  });

  it('5 çekirdek: kilit açılır, yüzde = round(5/39*100) = 13', () => {
    const p = buildProgress(new Set(BIG_FIVE_CORE.map((s) => s.code)));
    expect(p.coreComplete).toBe(true);
    expect(p.completionPercent).toBe(13);
  });

  it('tümü: %100; bankada olmayan kod sayılmaz', () => {
    const p = buildProgress(new Set([...BIG_FIVE_BANK.map((s) => s.code), 'ESKI_KOD']));
    expect(p.answered).toBe(BIG_FIVE_TOTAL);
    expect(p.completionPercent).toBe(100);
  });
});

describe('BF-3 · profil hesabı', () => {
  it('çekirdek bitmeden profil YOK (null) → eşleştirme DISC\'e düşer', () => {
    expect(computeBigFiveProfile(coreAnswers().slice(0, 4))).toBeNull();
  });

  it('çekirdek bitince beş boyut da dolu, 0-100, yazım şemasına uyar', () => {
    const profile = computeBigFiveProfile(coreAnswers())!;
    expect(profile.answered).toBe(5);
    for (const k of ['o', 'c', 'e', 'a', 'n'] as const) {
      expect(profile[k]).toBeGreaterThanOrEqual(0);
      expect(profile[k]).toBeLessThanOrEqual(100);
    }
    expect(BigFiveProfileWriteSchema.safeParse(profile).success).toBe(true);
  });

  it('günlük (havuz) cevaplar aynı profile girer — tek formül', () => {
    const withPool = computeBigFiveProfile([...coreAnswers(), answer('BF_P01', 'A', 'C')])!;
    const coreOnly = computeBigFiveProfile(coreAnswers())!;
    expect(withPool.answered).toBe(6);
    expect(withPool).not.toEqual(coreOnly);
  });

  it('ters seçimler ters yönde profil verir (en çok ↔ en az)', () => {
    const forward = computeBigFiveProfile(coreAnswers('A', 'C'))!;
    const reverse = computeBigFiveProfile(coreAnswers('C', 'A'))!;
    expect(forward).not.toEqual(reverse);
  });

  it('sıra bağımsız ve belirlenimci', () => {
    const a = computeBigFiveProfile(coreAnswers());
    const b = computeBigFiveProfile([...coreAnswers()].reverse());
    expect(a).toEqual(b);
  });
});

describe('BF-3 · profil okuma kapısı', () => {
  it('geçerli profil okunur, answered alanı eşleştirmeye taşınmaz', () => {
    expect(parseBigFiveProfile({ o: 1, c: 2, e: 3, a: 4, n: 5, answered: 9 })).toEqual({ o: 1, c: 2, e: 3, a: 4, n: 5 });
  });

  it.each([null, undefined, [], 'x', { o: 1, c: 2, e: 3, a: 4 }, { o: 1, c: 2, e: 3, a: 4, n: Number.NaN }, { o: '1', c: 2, e: 3, a: 4, n: 5 }])(
    'bozuk değer → null (%j)',
    (raw) => { expect(parseBigFiveProfile(raw)).toBeNull(); },
  );
});

describe('BF-3 · istemciye giden senaryo', () => {
  it('yalnız kod/metin/şık etiketi — etiket (tag) ve ağırlık YOK', () => {
    const pub = toPublicScenario(BIG_FIVE_CORE[0]!);
    expect(Object.keys(pub).sort()).toEqual(['code', 'options', 'scenario', 'tier']);
    for (const o of pub.options) expect(Object.keys(o).sort()).toEqual(['key', 'label']);
  });
});

describe('SADE · çekirdeğin bittiği an (ilk gün günlük senaryo gösterilmez)', () => {
  const at = (iso: string) => new Date(iso);
  it('çekirdek eksikse null', () => {
    const partial = BIG_FIVE_CORE.slice(0, BIG_FIVE_CORE_TOTAL - 1).map((s) => ({ scenarioCode: s.code, createdAt: at('2026-12-20T10:00:00Z') }));
    expect(findCoreCompletedAt(partial)).toBeNull();
  });

  it('çekirdek tamamsa son ÇEKİRDEK cevabının zamanı (havuz cevapları sayılmaz)', () => {
    const answers = [
      ...BIG_FIVE_CORE.map((s, i) => ({ scenarioCode: s.code, createdAt: at(`2026-12-20T10:0${i}:00Z`) })),
      { scenarioCode: 'BF_P01', createdAt: at('2026-12-22T09:00:00Z') },
    ];
    expect(findCoreCompletedAt(answers)?.toISOString()).toBe(`2026-12-20T10:0${BIG_FIVE_CORE_TOTAL - 1}:00.000Z`);
  });
});
