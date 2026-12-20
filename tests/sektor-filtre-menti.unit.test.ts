/**
 * SEKTÖR filtresi (KARAR-103) — menti mentör listesi, DB'siz birim.
 * Filtre eşik/sıralama hesabından SONRA uygulanır: filtreli liste filtresiz listenin birebir alt
 * kümesidir (aynı sıra); total filtreli sayıdır; boş sonuçta noMentorsInSector bayrağı döner.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const userFindMany = vi.fn();

vi.mock('../src/db.js', () => ({
  prisma: {
    user: {
      findFirst: vi.fn(async (args: { where: { id: string } }) => ({
        id: args.where.id,
        tenantId: 't1',
        sectorTags: ['teknoloji'],
        discType: 'C',
        discVector: null,
      })),
      findMany: (...a: unknown[]) => userFindMany(...a),
    },
    tenant: {
      findUnique: vi.fn().mockResolvedValue({ minMatchScoreThreshold: 0, blockedPairs: [] }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    availabilityBlock: { groupBy: vi.fn().mockResolvedValue([]) },
    userProfile: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock('../src/services/algorithmTuner.js', () => ({
  getAlgorithmWeights: vi.fn().mockResolvedValue({ sectorWeight: 0.6, discWeight: 0.4 }),
}));

import { rankMentorsForMenti, matchesSector, summarizeAvailableSectors } from '../src/services/matching.js';
import { normalizeSectorTag } from '../src/services/mask.js';

function mentor(id: string, sectorTags: string[]) {
  return {
    id, fullName: `Kişi ${id}`, tenantId: 't1', sectorTags, discType: 'D', discVector: null,
    skills: [], avatarUrl: null, mentorVisibilityEnabled: true, memberships: [],
  };
}

const pool = [
  mentor('m1', ['teknoloji']),
  mentor('m2', ['Finans ']),
  mentor('m3', ['saglik', 'finans']),
  mentor('m4', ['teknoloji', 'finans']),
  mentor('m5', ['egitim']),
];

describe('SEKTÖR · matchesSector / normalizeSectorTag (saf)', () => {
  it('büyük/küçük harf ve boşluk farkını yok sayar', () => {
    expect(normalizeSectorTag('  Finans ')).toBe('finans');
    expect(matchesSector(['Finans '], 'finans')).toBe(true);
    expect(matchesSector(['saglik'], 'finans')).toBe(false);
  });
  it('boş/undefined/null sektör = filtre yok', () => {
    expect(matchesSector([], undefined)).toBe(true);
    expect(matchesSector([], null)).toBe(true);
    expect(matchesSector([], '')).toBe(true);
  });
});

describe('SEKTÖR · rankMentorsForMenti sektör filtresi (birim)', () => {
  beforeEach(() => {
    userFindMany.mockReset();
    userFindMany.mockResolvedValue(pool);
  });

  it('filtre yok → tümü, sector null, bayrak false (geriye uyum)', async () => {
    const r = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 50 });
    expect(r.total).toBe(5);
    expect(r.sector).toBeNull();
    expect(r.noMentorsInSector).toBe(false);
  });

  it('filtreli liste, filtresiz sıranın alt kümesidir; total filtreli sayıdır', async () => {
    const full = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 50 });
    const r = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 50, sector: 'FINANS' });
    const expected = full.items.map((m) => m.mentorId).filter((id) => ['m2', 'm3', 'm4'].includes(id));
    expect(r.items.map((m) => m.mentorId)).toEqual(expected);
    expect(r.total).toBe(3);
    expect(r.sector).toBe('finans');
    expect(r.noMentorsInSector).toBe(false);
  });

  it('sayfalama filtreli liste üzerinde çalışır', async () => {
    const p1 = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 2, offset: 0, sector: 'finans' });
    const p2 = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 2, offset: 2, sector: 'finans' });
    expect(p1.items).toHaveLength(2);
    expect(p2.items).toHaveLength(1);
    expect(p1.total).toBe(3);
    expect(new Set([...p1.items, ...p2.items].map((m) => m.mentorId)).size).toBe(3);
  });

  it('o sektörde mentör yoksa boş liste + noMentorsInSector', async () => {
    const r = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 50, sector: 'hukuk' });
    expect(r.items).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.noMentorsInSector).toBe(true);
  });

  it('yalnız boşluktan oluşan sektör filtre sayılmaz', async () => {
    const r = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 50, sector: '   ' });
    expect(r.total).toBe(5);
    expect(r.sector).toBeNull();
  });
});

describe('PILOT-D · availableSectors — sektör çipleri tam listeden (birim)', () => {
  beforeEach(() => {
    userFindMany.mockReset();
    userFindMany.mockResolvedValue(pool);
  });

  it('saf: özgün yazım korunur, normalize edilerek gruplanır, sayıya göre sıralanır', () => {
    expect(summarizeAvailableSectors([['Finans '], ['finans', 'Sağlık'], ['FINANS', 'finans']])).toEqual([
      { sector: 'Finans', count: 3 },
      { sector: 'Sağlık', count: 1 },
    ]);
    expect(summarizeAvailableSectors([['a'], ['b'], ['c']], 2)).toHaveLength(2);
    expect(summarizeAvailableSectors([['  '], []])).toEqual([]);
  });

  it('k-anonim maske YOK: tek mentörlü sektör de çip olur; sayfa boyundan bağımsız (limit 1)', async () => {
    const r = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 1 });
    expect(r.items).toHaveLength(1);
    // Etiket, en üst sıradaki mentörün yazımıyla gelir (skor sırasına bağlı) → harf farkı yok sayılır.
    expect(r.availableSectors.map((s) => ({ ...s, sector: s.sector.toLowerCase() }))).toEqual([
      { sector: 'finans', count: 3 },
      { sector: 'teknoloji', count: 2 },
      { sector: 'egitim', count: 1 },
      { sector: 'saglik', count: 1 },
    ]);
  });

  it('sektör filtresi uygulanınca da çipler filtresiz listeden gelir (çip şeridi kaybolmaz)', async () => {
    const r = await rankMentorsForMenti({ mentiId: 'menti', mentiTenantId: 't1', limit: 50, sector: 'egitim' });
    expect(r.total).toBe(1);
    expect(r.availableSectors.map((s) => s.sector.toLowerCase())).toContain('finans');
  });
});
