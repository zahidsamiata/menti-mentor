/**
 * BF-2 (KARAR-65 = B, PO 2026-12-19) · "D mentör + S menti" eleme kuralı iki yönde de kalktı — DB'siz birim.
 *
 * Önceden mentörün menti listesinde D mentör × S menti çifti kademe 0'da eleniyor, yalnız
 * gevşetme kademesi 2'de görünüyordu. Kural kaldırıldı: D mentör, uyumlu adaylar varken bile
 * S mentiyi kademe 0'da görür; menti yönünde (S menti → D mentör) da görünürlük sürer.
 * Düşük DISC uyumu (D→S 30) sıralamada yine geride tutar — eleme değil, sıra farkı.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const userFindFirst = vi.fn();
const userFindMany = vi.fn();

vi.mock('../src/db.js', () => ({
  prisma: {
    user: {
      findFirst: (...a: unknown[]) => userFindFirst(...a),
      findMany: (...a: unknown[]) => userFindMany(...a),
    },
    tenant: {
      findUnique: vi.fn().mockResolvedValue({ minMatchScoreThreshold: 0, blockedPairs: [] }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    mentorFilter: { findUnique: vi.fn().mockResolvedValue(null) },
    meetingCheckIn: { findMany: vi.fn().mockResolvedValue([]) },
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
  getAlgorithmWeights: vi.fn().mockResolvedValue({ sectorWeight: 0.6, discWeight: 0.4 }),
}));

import { rankMentisForMentor, rankMentorsForMenti } from '../src/services/matching.js';

function person(id: string, discType: 'D' | 'I' | 'S' | 'C') {
  return {
    id,
    fullName: `Kişi ${id}`,
    tenantId: 't1',
    sectorTags: ['teknoloji'],
    discType,
    discVector: null,
    skills: [],
    avatarUrl: null,
    expectationCategories: [],
    memberships: [],
  };
}

describe('BF-2 · D mentör + S menti artık elenmez (iki yön)', () => {
  beforeEach(() => {
    userFindFirst.mockReset();
    userFindMany.mockReset();
  });

  it('D mentörün listesinde, uyumlu aday varken de S menti kademe 0\'da yer alır (uyumlunun arkasında)', async () => {
    userFindFirst.mockResolvedValue(person('mentor-D', 'D'));
    userFindMany.mockResolvedValue([person('menti-S', 'S'), person('menti-C', 'C')]);

    const { items, fallbackLevel } = await rankMentisForMentor({ mentorId: 'mentor-D', mentorTenantId: 't1' });

    expect(fallbackLevel).toBe(0);
    expect(items.map((m) => m.mentiId)).toEqual(['menti-C', 'menti-S']);
    expect(items.every((m) => m.fallbackLevel === 0)).toBe(true);
  });

  it('D mentörün tek adayı S menti ise gevşetme gerekmeden (kademe 0) listelenir', async () => {
    userFindFirst.mockResolvedValue(person('mentor-D', 'D'));
    userFindMany.mockResolvedValue([person('menti-S', 'S')]);

    const { items, fallbackLevel } = await rankMentisForMentor({ mentorId: 'mentor-D', mentorTenantId: 't1' });

    expect(fallbackLevel).toBe(0);
    expect(items.map((m) => m.mentiId)).toEqual(['menti-S']);
  });

  it('S mentinin listesinde D mentör yer alır (ters yön)', async () => {
    userFindFirst.mockResolvedValue(person('menti-S', 'S'));
    userFindMany.mockResolvedValue([person('mentor-D', 'D'), person('mentor-I', 'I')]);

    const { items } = await rankMentorsForMenti({ mentiId: 'menti-S', mentiTenantId: 't1' });

    expect(items.map((m) => m.mentorId)).toContain('mentor-D');
  });
});
