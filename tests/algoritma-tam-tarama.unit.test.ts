/**
 * Eşleştirme algoritması — tam tarama (saf fonksiyonlar, DB yok).
 *
 * Örnek vaka yerine girdi uzayının TAMAMI denenir: kişilik testinin olası her cevap kümesi ve
 * skor formülünün her parametre birleşimi. Beklenen değer burada AYRICA hesaplanır (uygulamadaki
 * yardımcılar çağrılmaz) — formül istemeden değişirse bu dosya kırılır.
 */
import { describe, expect, it } from 'vitest';
import type { DiscType } from '@prisma/client';
import { BIG_FIVE_CORE } from '../src/data/bigFiveBank.js';
import { classifyArchetype, MENTI_ARCHETYPE_CODES, MENTOR_ARCHETYPE_CODES } from '../src/services/archetypeClassifier.js';
import { computeBigFiveProfile, type BigFiveProfile } from '../src/services/bigFiveProfileService.js';
import { applyQualityMultiplier, compatibilityReason, computeBigFiveScore, computeTotalScore, type DiscVector } from '../src/services/scoring.js';
import type { OceanVector } from '../src/services/scoring.config.js';

const OCEAN = ['o', 'c', 'e', 'a', 'n'] as const;
const inRange = (n: number) => Number.isFinite(n) && n >= 0 && n <= 100;

/** 5 çekirdek senaryo × ("en çok ben", "en az ben") 6 geçerli seçim = 6^5 = 7.776 cevap kümesi. */
function everyCoreProfile(): BigFiveProfile[] {
  const keys = ['A', 'B', 'C'];
  const picks = keys.flatMap((most) => keys.filter((least) => least !== most).map((least) => ({ most, least })));
  return Array.from({ length: picks.length ** BIG_FIVE_CORE.length }, (_, index) => {
    let rest = index;
    const answers = BIG_FIVE_CORE.map((scenario) => {
      const pick = picks[rest % picks.length]!;
      rest = Math.floor(rest / picks.length);
      return { scenarioCode: scenario.code, mostKey: pick.most, leastKey: pick.least };
    });
    return computeBigFiveProfile(answers)!;
  });
}

describe('Kişilik testi: olası 7.776 cevap kümesinin tamamı', () => {
  const profiles = everyCoreProfile();

  it('her cevap kümesi geçerli bir profil üretir (beş boyut, 0-100)', () => {
    expect(profiles).toHaveLength(7776);
    const broken = profiles.filter((p) => !p || !OCEAN.every((k) => inRange(p[k])));
    expect(broken).toEqual([]);
  });

  it.each([
    ['MENTOR', MENTOR_ARCHETYPE_CODES],
    ['MENTI', MENTI_ARCHETYPE_CODES],
  ] as const)('%s: dört tipin hepsine ulaşılır, hiçbiri sonuçların yarısını geçmez', (role, codes) => {
    const counts = new Map<string, number>(codes.map((c) => [c, 0]));
    for (const p of profiles) {
      const { primary, secondary } = classifyArchetype(p, role);
      expect(primary).not.toBe(secondary);
      counts.set(primary, counts.get(primary)! + 1);
    }
    expect(counts.size).toBe(4);
    for (const [code, count] of counts) {
      expect(count / profiles.length, code).toBeGreaterThan(0.1);
      expect(count / profiles.length, code).toBeLessThan(0.5);
    }
  });

  it('kişilik uyumu: iki yönde aynı, kendisiyle 100, her zaman 0-100', () => {
    // Her profil sabit adımlarla seçilen 25 başka profille karşılaştırılır (194.400 çift).
    let failures = 0;
    profiles.forEach((p, i) => {
      if (computeBigFiveScore(p, p) !== 100) failures += 1;
      for (let step = 1; step <= 25; step++) {
        const other = profiles[(i + step * 311) % profiles.length]!;
        const score = computeBigFiveScore(p, other);
        if (!inRange(score) || score !== computeBigFiveScore(other, p)) failures += 1;
      }
    });
    expect(failures).toBe(0);
  });
});

describe('Toplam skor: bütün parametre birleşimleri', () => {
  const DISC: Array<DiscType | null> = [null, 'D', 'I', 'S', 'C'];
  // Bilerek kopya: kaynak tabloya dokunan değişiklik burada görünür (mentör → menti).
  const MATRIX: Record<DiscType, Record<DiscType, number>> = {
    D: { D: 60, I: 75, S: 30, C: 85 },
    I: { D: 70, I: 60, S: 70, C: 80 },
    S: { D: 35, I: 70, S: 75, C: 65 },
    C: { D: 85, I: 75, S: 65, C: 60 },
  };
  const VECTORS: Array<DiscVector | null> = [
    null,
    { D: 1, I: 0, S: 0, C: 0, confidence: 1 },
    { D: 0.25, I: 0.25, S: 0.25, C: 0.25, confidence: 0.5 },
    { D: 0, I: 0.5, S: 0.5, C: 0, confidence: 0 },
  ];
  const LOW: OceanVector = { o: 0, c: 0, e: 0, a: 0, n: 0 };
  const HIGH: OceanVector = { o: 100, c: 100, e: 100, a: 100, n: 100 };
  const BIG_FIVE: Array<{ menti: OceanVector | null; mentor: OceanVector | null; score: number | null }> = [
    { menti: null, mentor: null, score: null },
    { menti: LOW, mentor: null, score: null },
    { menti: null, mentor: LOW, score: null },
    { menti: LOW, mentor: LOW, score: 100 },
    { menti: LOW, mentor: HIGH, score: 0 },
    { menti: { ...LOW, c: 40 }, mentor: LOW, score: 90 }, // c ağırlığı 0,25 × fark 40
  ];
  const SECTOR_WEIGHTS = [0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7]; // yöneticinin seçebildiği 7 değer
  const QUALITY = [0.8, 0.9, 1, 1.1, 1.2];
  const TAGS = ['a', 'b', 'c', 'd'];

  const round1 = (n: number) => Math.round(n * 10) / 10;

  function expectedPersonality(menti: DiscType | null, mentor: DiscType | null, v: DiscVector | null): number {
    if (!mentor) return 50;
    const byType = menti ? MATRIX[mentor][menti] : 50;
    if (!v || v.confidence === 0) return byType;
    const row = MATRIX[mentor];
    const byVector = v.D * row.D + v.I * row.I + v.S * row.S + v.C * row.C;
    return round1(v.confidence * byVector + (1 - v.confidence) * byType);
  }

  it('beklenen değerle birebir, 0-100 içinde, kaynak doğru işaretli', () => {
    let checked = 0;
    const wrong: unknown[] = [];
    for (let own = 0; own <= TAGS.length; own++) {
      for (let shared = 0; shared <= own; shared++) {
        const mentiTags = TAGS.slice(0, own);
        // Fazladan "x" etiketi: mentörün başka sektörleri skoru değiştirmez.
        const mentorTags = [...TAGS.slice(0, shared), 'x'];
        const sector = shared === 0 ? 0 : round1(80 + 20 * (shared / own));
        for (const mentiDisc of DISC) for (const mentorDisc of DISC) for (const mentiVector of VECTORS)
          for (const bf of BIG_FIVE) for (const sectorWeight of SECTOR_WEIGHTS) for (const qualityMultiplier of QUALITY) {
            const discWeight = Math.round((1 - sectorWeight) * 100) / 100;
            const r = computeTotalScore({
              mentiTags, mentorTags, mentiDisc, mentorDisc, mentiVector, sectorWeight, discWeight,
              qualityMultiplier, mentiBigFive: bf.menti, mentorBigFive: bf.mentor,
            });
            const personality = bf.score ?? expectedPersonality(mentiDisc, mentorDisc, mentiVector);
            const total = Math.min(100, (sector * sectorWeight + personality * discWeight) * qualityMultiplier);
            const ok =
              Math.abs(r.sectorScore - sector) < 0.051 &&
              Math.abs(r.discScore - personality) < 0.051 &&
              Math.abs(r.totalScore - total) < 0.11 && inRange(r.totalScore) &&
              r.personalitySource === (bf.score === null ? 'DISC' : 'BIG_FIVE');
            if (!ok && wrong.length < 5) wrong.push({ own, shared, mentiDisc, mentorDisc, mentiVector, bf, sectorWeight, qualityMultiplier, r, total });
            checked += 1;
          }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBe(15 * 5 * 5 * 4 * 6 * 7 * 5);
  });

  it('ortak sektör arttıkça skor hiç düşmez', () => {
    for (const sectorWeight of SECTOR_WEIGHTS) {
      const totals = TAGS.map((_, i) => computeTotalScore({
        mentiTags: TAGS, mentorTags: TAGS.slice(0, i + 1), sectorWeight, discWeight: 1 - sectorWeight,
      }).totalScore);
      expect(totals).toEqual([...totals].sort((a, b) => a - b));
    }
  });
});

describe('Mentör kalite katsayısı: her ortalama ve değerlendirme sayısı', () => {
  it('3 değerlendirmeden önce nötr; sonra 0,8-1,2 arası ve ortalamayla birlikte artar', () => {
    for (let count = 0; count <= 10; count++) {
      let previous = 0;
      for (let tenths = 10; tenths <= 50; tenths++) {
        const value = applyQualityMultiplier(tenths / 10, count);
        if (count < 3) expect(value).toBe(1);
        else {
          expect(value).toBeGreaterThanOrEqual(0.8);
          expect(value).toBeLessThanOrEqual(1.2);
          expect(value).toBeGreaterThanOrEqual(previous);
        }
        previous = value;
      }
    }
  });
});

describe('Karttaki "neden uyumlu" cümlesi: her birleşim', () => {
  const SECTOR = 'Ortak sektör ve ilgi alanları';
  const PERSONALITY = 'İletişim tarzları uyumlu';

  it.each([
    [0, 100, true, PERSONALITY],
    [0, 60, true, PERSONALITY],
    [0, 59.9, true, 'Genel profil uyumu'],
    [0, 100, false, 'Genel profil uyumu'],
    [0.1, 59.9, true, SECTOR],
    [100, 100, false, SECTOR],
    [100, 60, true, `${SECTOR} · ${PERSONALITY}`],
  ])('sektör %s, kişilik %s, kişilik biliniyor: %s → %s', (sectorScore, discScore, personalityKnown, expected) => {
    expect(compatibilityReason({ sectorScore, discScore, personalityKnown })).toBe(expected);
  });

  const vector = (confidence: number): DiscVector => ({ D: 0.25, I: 0.25, S: 0.25, C: 0.25, confidence });
  it.each([
    ['iki tip de var', 'D', 'I', null, true],
    ['mentörün tipi yok', 'D', null, null, false],
    ['mentinin tipi yok', null, 'I', null, false],
    ['mentinin yalnız güvenilir vektörü var', null, 'I', vector(0.5), true],
    ['mentinin vektörünün güveni sıfır', null, 'I', vector(0), false],
  ] as const)('kişilik bilgisi: %s', (_label, mentiDisc, mentorDisc, mentiVector, known) => {
    const result = computeTotalScore({ mentiTags: [], mentorTags: [], mentiDisc, mentorDisc, mentiVector });
    expect(result.personalityKnown).toBe(known);
  });
});
