/**
 * PN-06 (KARAR-63 A) — ana tip + yakın tip sınıflandırıcısı (DB bağımsız).
 *
 *   npx vitest run tests/archetype-classifier.unit.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  ARCHETYPE_CLOSE_GAP,
  ARCHETYPE_PROTOTYPES,
  MENTI_ARCHETYPE_CODES,
  MENTOR_ARCHETYPE_CODES,
  classifyArchetype,
  prototypeScore,
  type ArchetypeCode,
} from '../src/services/archetypeClassifier.js';
import { discToOcean, toOceanScale } from '../src/services/disc-to-ocean.adapter.js';
import type { OceanVector } from '../src/services/scoring.config.js';

const fromProto = (code: ArchetypeCode): OceanVector => {
  const p = ARCHETYPE_PROTOTYPES[code];
  return { o: p.o ?? 50, c: p.c ?? 50, e: p.e ?? 50, a: p.a ?? 50, n: p.n ?? 50 };
};

describe('classifyArchetype', () => {
  it.each(MENTOR_ARCHETYPE_CODES)('mentör prototipi %s kendini seçer, belirgin (şimdilik değil)', (code) => {
    const r = classifyArchetype(fromProto(code), 'MENTOR');
    expect(r.primary).toBe(code);
    expect(r.secondary).not.toBe(code);
    expect(MENTOR_ARCHETYPE_CODES).toContain(r.secondary);
    expect(r.isClose).toBe(false);
  });

  it.each(MENTI_ARCHETYPE_CODES)('menti prototipi %s kendini seçer, belirgin', (code) => {
    const r = classifyArchetype(fromProto(code), 'MENTI');
    expect(r.primary).toBe(code);
    expect(MENTI_ARCHETYPE_CODES).toContain(r.secondary);
    expect(r.isClose).toBe(false);
  });

  it('sinyal yok (hepsi 50): yine bir tip verilir ve "şimdilik" işaretlenir', () => {
    const flat = { o: 50, c: 50, e: 50, a: 50, n: 50 };
    expect(classifyArchetype(flat, 'MENTOR')).toEqual({ primary: 'M1', secondary: 'M2', isClose: true });
    expect(classifyArchetype(flat, 'MENTI')).toEqual({ primary: 'm1', secondary: 'm2', isClose: true });
  });

  it('yakınlık sınırı: fark tam ARCHETYPE_CLOSE_GAP ise belirgin, altındaysa şimdilik', () => {
    // M3 puanı = a; M4 puanı = 50 + (c-50)/2 - (a-50)/2. c=50 iken a=50+g → M3=50+g, diğerleri ≤ 50.
    const at = (g: number) => classifyArchetype({ o: 50, c: 50, e: 50, a: 50 + g, n: 50 }, 'MENTOR');
    expect(at(ARCHETYPE_CLOSE_GAP).isClose).toBe(false);
    expect(at(ARCHETYPE_CLOSE_GAP - 0.01).isClose).toBe(true);
  });

  it('MENTOR dışındaki roller (ADMIN, MENTI) menti ailesine düşer', () => {
    expect(MENTI_ARCHETYPE_CODES).toContain(classifyArchetype(fromProto('M1'), 'ADMIN').primary);
  });

  it('prototipin söz etmediği boyut puanı etkilemez', () => {
    const base = fromProto('M3');
    expect(prototypeScore({ ...base, o: 0 }, 'M3')).toBeCloseTo(prototypeScore({ ...base, o: 100 }, 'M3'));
  });

  it('DISC köşeleri tasarımdaki tiplere düşer (geriye dönük profil)', () => {
    const corner = (D: number, I: number, S: number, C: number) => discToOcean(toOceanScale({ D, I, S, C }));
    expect(classifyArchetype(corner(0, 0, 1, 0), 'MENTOR').primary).toBe('M3');
    expect(classifyArchetype(corner(0, 1, 0, 0), 'MENTOR').primary).toBe('M2');
    expect(classifyArchetype(corner(1, 0, 0, 0), 'MENTI').primary).toBe('m4');
    expect(classifyArchetype(corner(0, 0, 0, 1), 'MENTI').primary).toBe('m1');
  });
});
