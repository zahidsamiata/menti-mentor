/**
 * AJ-93 (S35 / madde 171) · Kurum özel ağırlığı SIRALAMAYI gerçekten değiştiriyor mu — DB'siz birim.
 *
 * Mevcut testler ağırlığın kaydedildiğini/doğrulandığını (algorithm-weights-manual*) ve saf skor
 * formülünü (scoring.unit.test.ts) ölçüyor; motorun kurumun ağırlığını OKUYUP sırayı değiştirdiğini
 * ölçen test yoktu. Burada gerçek sıralama fonksiyonları (rankMentisForMentor / rankMentorsForMenti)
 * çağrılır; yalnız prisma ve ağırlık okuyucu (getAlgorithmWeights) sahtedir.
 *
 * Aynı iki aday, iki kurum:
 *   - SEKTOR_AGIR kurumu: sektör 0.70 / karakter 0.30 → sektör uyumlu aday önde
 *   - KARAKTER_AGIR kurumu: sektör 0.40 / karakter 0.60 → DISC uyumlu aday önde
 * (0.40 ve 0.70 algorithmTuner'daki MIN/MAX_SECTOR_WEIGHT sınırlarıdır.)
 * Varsayılan 0.6/0.4'te sektör uyumlu aday önde kalır → ağırlık okuma satırı sabit varsayılana
 * çevrilirse "karakter ağır" testleri kırmızı olur (mutasyon kanıtı).
 *
 * Skor hesabı (alan uyumu: tek ortak alan 1/1 → 100, 1/2 → 90 · DISC_COMPATIBILITY: S satırı S=75 C=65 ·
 * D sütunu D=60 I=70). Kısmi ile tam ortaklık arası 10 puan olduğundan kişilik farkı da 10 seçildi:
 *   mentör→menti (mentör S, etiket teknoloji):
 *     A = alan 100, DISC 65 (menti C) · B = alan 90, DISC 75 (menti S)
 *     0.70/0.30 → A 89.5, B 85.5   ·   0.40/0.60 → A 79, B 81
 *   menti→mentör (menti D, etiket teknoloji+finans):
 *     A = alan 100, DISC 60 (mentör D) · B = alan 90, DISC 70 (mentör I)
 *     0.70/0.30 → A 88, B 84   ·   0.40/0.60 → A 76, B 78
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const SEKTOR_AGIR_TENANT = 'tenant-sektor-agir';
const KARAKTER_AGIR_TENANT = 'tenant-karakter-agir';

const WEIGHTS_BY_TENANT: Record<string, { sectorWeight: number; discWeight: number }> = {
  [SEKTOR_AGIR_TENANT]: { sectorWeight: 0.7, discWeight: 0.3 },
  [KARAKTER_AGIR_TENANT]: { sectorWeight: 0.4, discWeight: 0.6 },
};

const userFindFirst = vi.fn();
const userFindMany = vi.fn();
const getAlgorithmWeights = vi.fn(async (tenantId: string) => {
  const w = WEIGHTS_BY_TENANT[tenantId];
  if (!w) throw new Error(`beklenmeyen kurum: ${tenantId}`);
  return { ...w, lastAdjustedAt: null, reason: null };
});

vi.mock('../src/db.js', () => ({
  prisma: {
    user: {
      findFirst: (...a: unknown[]) => userFindFirst(...a),
      findMany: (...a: unknown[]) => userFindMany(...a),
    },
    tenant: {
      // Eşik 0 → eşik/fallback sırayı etkilemez; ölçülen tek değişken ağırlık.
      findUnique: vi.fn().mockResolvedValue({ minMatchScoreThreshold: 0, blockedPairs: [] }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    mentorFilter: { findUnique: vi.fn().mockResolvedValue(null) },
    meetingCheckIn: { findMany: vi.fn().mockResolvedValue([]) }, // kalite katsayısı nötr (1.0)
    availabilityBlock: { groupBy: vi.fn().mockResolvedValue([]) },
    userProfile: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'profile-1',
        archetype: 'Kaşif',
        industryCode: 'TECH',
        skillTags: ['react'],
        profileSource: 'MANUAL',
      }),
    },
    matchFeedback: { count: vi.fn().mockResolvedValue(0) },
  },
}));

vi.mock('../src/services/algorithmTuner.js', () => ({
  getAlgorithmWeights: (tenantId: string) => getAlgorithmWeights(tenantId),
}));

import { rankMentisForMentor, rankMentorsForMenti } from '../src/services/matching.js';

function candidate(id: string, sectorTags: string[], discType: 'D' | 'I' | 'S' | 'C', tenantId: string) {
  return {
    id,
    fullName: `Aday ${id}`,
    tenantId,
    sectorTags,
    discType,
    discVector: null, // vektörsüz → klasik DISC matrisi (hesap yukarıdaki yorumla birebir)
    skills: [],
    avatarUrl: null,
    expectationCategories: [],
    mentorVisibilityEnabled: true,
    memberships: [],
  };
}

describe('AJ-93 · kurum ağırlığı sıralamayı değiştirir — mentör → menti (rankMentisForMentor)', () => {
  // A: sektör uyumlu (100), DISC daha düşük (mentör S ↔ menti C = 65)
  // B: sektör kısmi (90), DISC uyumlu (mentör S ↔ menti S = 75)
  const pool = (tenantId: string) => [
    candidate('menti-a-sektor', ['teknoloji'], 'C', tenantId),
    candidate('menti-b-disc', ['teknoloji', 'saglik'], 'S', tenantId),
  ];

  beforeEach(() => {
    userFindMany.mockReset();
    getAlgorithmWeights.mockClear();
    userFindFirst.mockReset();
    userFindFirst.mockImplementation(async (args: { where: { id: string; tenantId: string } }) => ({
      id: args.where.id,
      tenantId: args.where.tenantId,
      sectorTags: ['teknoloji'],
      discType: 'S',
      expectationCategories: [],
    }));
  });

  it('sektör ağır kurum (0.70/0.30): sektör uyumlu aday önde', async () => {
    userFindMany.mockResolvedValue(pool(SEKTOR_AGIR_TENANT));
    const { items, fallbackLevel } = await rankMentisForMentor({ mentorId: 'mentor-1', mentorTenantId: SEKTOR_AGIR_TENANT });

    expect(getAlgorithmWeights).toHaveBeenCalledWith(SEKTOR_AGIR_TENANT);
    expect(fallbackLevel).toBe(0);
    expect(items.map((m) => m.mentiId)).toEqual(['menti-a-sektor', 'menti-b-disc']);
    expect(items.map((m) => m.totalScore)).toEqual([89.5, 85.5]);
  });

  it('karakter ağır kurum (0.40/0.60): AYNI iki adayda DISC uyumlu aday önde', async () => {
    userFindMany.mockResolvedValue(pool(KARAKTER_AGIR_TENANT));
    const { items, fallbackLevel } = await rankMentisForMentor({ mentorId: 'mentor-1', mentorTenantId: KARAKTER_AGIR_TENANT });

    expect(getAlgorithmWeights).toHaveBeenCalledWith(KARAKTER_AGIR_TENANT);
    expect(fallbackLevel).toBe(0);
    expect(items.map((m) => m.mentiId)).toEqual(['menti-b-disc', 'menti-a-sektor']);
    expect(items.map((m) => m.totalScore)).toEqual([81, 79]);
  });
});

describe('AJ-93 · kurum ağırlığı sıralamayı değiştirir — menti → mentör (rankMentorsForMenti)', () => {
  // A: sektör uyumlu (100), DISC daha düşük (mentör D ↔ menti D = 60)
  // B: sektör kısmi (90), DISC uyumlu (mentör I ↔ menti D = 70)
  const pool = (tenantId: string) => [
    candidate('mentor-a-sektor', ['teknoloji', 'finans'], 'D', tenantId),
    candidate('mentor-b-disc', ['teknoloji'], 'I', tenantId),
  ];

  beforeEach(() => {
    userFindMany.mockReset();
    getAlgorithmWeights.mockClear();
    userFindFirst.mockReset();
    userFindFirst.mockImplementation(async (args: { where: { id: string; tenantId: string } }) => ({
      id: args.where.id,
      tenantId: args.where.tenantId,
      sectorTags: ['teknoloji', 'finans'],
      discType: 'D',
      discVector: null,
    }));
  });

  it('sektör ağır kurum (0.70/0.30): sektör uyumlu mentör önde', async () => {
    userFindMany.mockResolvedValue(pool(SEKTOR_AGIR_TENANT));
    const { items } = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: SEKTOR_AGIR_TENANT });

    expect(getAlgorithmWeights).toHaveBeenCalledWith(SEKTOR_AGIR_TENANT);
    expect(items.map((m) => m.mentorId)).toEqual(['mentor-a-sektor', 'mentor-b-disc']);
    expect(items.map((m) => m.totalScore)).toEqual([88, 84]);
  });

  it('karakter ağır kurum (0.40/0.60): AYNI iki mentörde DISC uyumlu mentör önde', async () => {
    userFindMany.mockResolvedValue(pool(KARAKTER_AGIR_TENANT));
    const { items } = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: KARAKTER_AGIR_TENANT });

    expect(getAlgorithmWeights).toHaveBeenCalledWith(KARAKTER_AGIR_TENANT);
    expect(items.map((m) => m.mentorId)).toEqual(['mentor-b-disc', 'mentor-a-sektor']);
    expect(items.map((m) => m.totalScore)).toEqual([78, 76]);
  });
});
