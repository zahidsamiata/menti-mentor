/**
 * scoreMostLeast — saf SJT puanlayıcı birim testleri (BF-1).
 *
 * Amaç: "en çok ben / en az ben" puanlamasının yönünü, 0-100 sınırını, "orta"
 * şıkların sayıldığını ve belirlenimciliği DB'siz kanıtlamak. Big Five bankası
 * (`src/data/bigFiveBank.ts`) doğrudan girdi olarak kullanılır.
 *
 *   npx vitest run tests/sjtScoreMostLeast.unit.test.ts
 */

import { describe, it, expect } from 'vitest';
import { scoreMostLeast, type ScorableSjtQuestion, type SjtAnswer } from '../src/services/sjt-scorer.js';
import { BIG_FIVE_BANK, BIG_FIVE_CORE, BIG_FIVE_POOL } from '../src/data/bigFiveBank.js';

const BANK: ScorableSjtQuestion[] = BIG_FIVE_BANK.map((s) => ({ code: s.code, options: s.options }));

function byRef(ref: string) {
  const s = BIG_FIVE_BANK.find((x) => x.sourceRef === ref);
  if (!s) throw new Error(`senaryo yok: ${ref}`);
  return s;
}

/** Bir senaryoda etiket seviyesine göre şık anahtarı. */
function keyOf(ref: string, level: 'HIGH' | 'MEDIUM' | 'LOW', sideSignal = false): string {
  const opt = byRef(ref).options.find((o) => o.tag.level === level && o.tag.sideSignal === sideSignal);
  if (!opt) throw new Error(`şık yok: ${ref} ${level}`);
  return opt.key;
}

describe('scoreMostLeast — yön', () => {
  it('"en çok ben" yüksek uyumluluk şıkkı → a > 50', () => {
    const r = scoreMostLeast(BANK, [{ questionCode: byRef('U1').code, mostKey: keyOf('U1', 'HIGH') }]);
    expect(r.a).toBeGreaterThan(50);
  });

  it('"en az ben" yüksek uyumluluk şıkkı → a < 50 (en az, ters yönde sayılır)', () => {
    const u1 = byRef('U1');
    const r = scoreMostLeast(BANK, [{ questionCode: u1.code, mostKey: keyOf('U1', 'MEDIUM'), leastKey: keyOf('U1', 'HIGH') }]);
    // most orta (+1) ×1, least yüksek (+3) ×−0.5 → ortalama (1 − 1.5)/2 < 0
    expect(r.a).toBeLessThan(50);
  });

  it('"en az ben" düşük uyumluluk şıkkı tek başına a > 50 verir', () => {
    // U2: least = düşük uyumluluk (−3 ×−0.5 = +1.5), most = yan sinyal sorumluluk (a'ya dokunmaz)
    const r = scoreMostLeast(BANK, [
      { questionCode: byRef('U2').code, mostKey: keyOf('U2', 'HIGH', true), leastKey: keyOf('U2', 'LOW') },
    ]);
    expect(r.a).toBeGreaterThan(50);
    expect(r.c).toBeGreaterThan(50);
  });

  it('yüksek duygusal denge seçimi n\'i DÜŞÜRÜR (n = nevrotiklik)', () => {
    const calm = scoreMostLeast(BANK, [{ questionCode: byRef('D3').code, mostKey: keyOf('D3', 'HIGH') }]);
    const anxious = scoreMostLeast(BANK, [{ questionCode: byRef('D3').code, mostKey: keyOf('D3', 'LOW') }]);
    expect(calm.n).toBeLessThan(50);
    expect(anxious.n).toBeGreaterThan(50);
  });

  it('most === least ise "en az" yok sayılır', () => {
    const code = byRef('S1').code;
    const k = keyOf('S1', 'HIGH');
    expect(scoreMostLeast(BANK, [{ questionCode: code, mostKey: k, leastKey: k }])).toEqual(
      scoreMostLeast(BANK, [{ questionCode: code, mostKey: k }]),
    );
  });

  it('yalnız sinyal gelen boyutlar döner; bilinmeyen kod ve boş yanıt yok sayılır', () => {
    const r = scoreMostLeast(BANK, [
      { questionCode: byRef('E1').code, mostKey: keyOf('E1', 'HIGH') },
      { questionCode: 'YOK_BOYLE_KOD', mostKey: 'A' },
    ]);
    expect(Object.keys(r)).toEqual(['e']);
    expect(scoreMostLeast(BANK, [])).toEqual({});
  });
});

describe('scoreMostLeast — "orta" şıklar sayılır', () => {
  it('yalnız "orta" seçen kişi boyutta sinyal üretir (50\'nin hafif üstü)', () => {
    const r = scoreMostLeast(BANK, [{ questionCode: byRef('A4').code, mostKey: keyOf('A4', 'MEDIUM') }]);
    expect(r.o).toBeDefined();
    expect(r.o).toBeGreaterThan(50);
    expect(r.o).toBeLessThan(scoreMostLeast(BANK, [{ questionCode: byRef('A4').code, mostKey: keyOf('A4', 'HIGH') }]).o!);
  });
});

describe('scoreMostLeast — sınırlar ve belirlenimcilik', () => {
  /** Tüm bankayı, her senaryoda verilen stratejiyle yanıtlar. */
  function answerAll(pick: (s: (typeof BIG_FIVE_BANK)[number]) => { mostKey: string; leastKey?: string }): SjtAnswer[] {
    return BIG_FIVE_BANK.map((s) => ({ questionCode: s.code, ...pick(s) }));
  }

  function maxFor(s: (typeof BIG_FIVE_BANK)[number]) {
    const sorted = [...s.options].sort((x, y) => sumW(y.weights) - sumW(x.weights));
    return { mostKey: sorted[0].key, leastKey: sorted[2].key };
  }
  function minFor(s: (typeof BIG_FIVE_BANK)[number]) {
    const { mostKey, leastKey } = maxFor(s);
    return { mostKey: leastKey, leastKey: mostKey };
  }
  function sumW(w: Record<string, number>) {
    return Object.values(w).reduce((acc, v) => acc + v, 0);
  }

  it('uç stratejilerde de her boyut 0-100 arasında; beş boyutun hepsi döner', () => {
    for (const strategy of [maxFor, minFor]) {
      const r = scoreMostLeast(BANK, answerAll(strategy));
      expect(Object.keys(r).sort()).toEqual(['a', 'c', 'e', 'n', 'o']);
      for (const v of Object.values(r)) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(100);
      }
    }
  });

  it('aynı girdi → aynı çıktı; yanıt sırası sonucu değiştirmez', () => {
    const answers = answerAll(maxFor);
    const first = scoreMostLeast(BANK, answers);
    expect(scoreMostLeast(BANK, answers)).toEqual(first);
    expect(scoreMostLeast(BANK, [...answers].reverse())).toEqual(first);
  });

  it('çekirdek + havuz ayrı ayrı puanlanabilir (DB gerekmez)', () => {
    const core = scoreMostLeast(BANK, BIG_FIVE_CORE.map((s) => ({ questionCode: s.code, mostKey: 'A', leastKey: 'C' })));
    const pool = scoreMostLeast(BANK, BIG_FIVE_POOL.map((s) => ({ questionCode: s.code, mostKey: 'A', leastKey: 'C' })));
    expect(Object.keys(core).length).toBeGreaterThan(0);
    expect(Object.keys(pool).length).toBeGreaterThan(0);
  });
});

describe('scoreMostLeast — SINGLE biçimi (mevcut scoreSjtAnswers davranışı korunur)', () => {
  it('SINGLE soruda optionKey ×1.0 sayılır, mostKey/leastKey yok sayılır', () => {
    const q: ScorableSjtQuestion = {
      code: 'Q_SINGLE',
      answerFormat: 'SINGLE',
      options: [
        { key: 'A', weights: { a: 3 } },
        { key: 'B', weights: { a: -3 } },
      ],
    };
    expect(scoreMostLeast([q], [{ questionCode: 'Q_SINGLE', optionKey: 'A' }])).toEqual({ a: 100 });
    expect(scoreMostLeast([q], [{ questionCode: 'Q_SINGLE', mostKey: 'A', leastKey: 'B' }])).toEqual({});
  });
});
