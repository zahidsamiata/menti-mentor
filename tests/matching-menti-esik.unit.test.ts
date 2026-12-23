/**
 * PS-A4 · KARAR-6 ek(1) — menti alt uyum eşiği, DB'siz birim testi.
 *
 * `matching-menti-esik.test.ts` (entegrasyon) aynı iddiaları gerçek DB ile doğrular; bu dosya
 * aynı davranışı prisma/db bağımlılığı olmadan hızlı çalıştırmak için mock'lanmış servis
 * katmanıyla tekrarlar (CI'da TEST_DATABASE_URL'siz de koşar).
 *
 * Skor kurgusu — gerçek scoring.ts formülü (sektör %60 / DISC %40) kullanılır, mock YOK:
 *   - menti: discType 'D', sectorTags ['t1','t2']
 *   - "dusuk" aday: discType 'D', sectorTags ['t1']  → sektör 90 + DISC(D→D=60) → totalScore 78
 *   - "yuksek" aday: discType 'C', sectorTags ['t1'] → sektör 90 + DISC(C→D=85) → totalScore 88
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const userFindMany = vi.fn();
const tenantFindUnique = vi.fn();
// KARAR-104 A: barajı geçenlerden biri randevuya açık mı (aktif müsaitlik bloğu) — varsayılan: açık.
const blockFindFirst = vi.fn();

vi.mock('../src/db.js', () => ({
  prisma: {
    user: {
      findFirst: vi.fn(async () => ({
        id: 'menti-1',
        tenantId: 't1',
        sectorTags: ['t1', 't2'],
        discType: 'D',
        discVector: null,
      })),
      findMany: (...a: unknown[]) => userFindMany(...a),
    },
    tenant: {
      findUnique: (...a: unknown[]) => tenantFindUnique(...a),
      findMany: vi.fn().mockResolvedValue([]), // paylaşımlı havuz yok
    },
    availabilityBlock: { groupBy: vi.fn().mockResolvedValue([]), findFirst: (...a: unknown[]) => blockFindFirst(...a) },
  },
}));

vi.mock('../src/services/algorithmTuner.js', () => ({
  getAlgorithmWeights: vi.fn().mockResolvedValue({ sectorWeight: 0.6, discWeight: 0.4 }),
}));

vi.mock('../src/services/profile-completeness.service.js', () => ({
  computeProfileCompleteness: vi.fn().mockResolvedValue({ coreComplete: true }),
}));

import { rankMentorsForMenti } from '../src/services/matching.js';

function mentor(id: string, discType: 'D' | 'I' | 'S' | 'C', sectorTags: string[]) {
  return {
    id,
    tenantId: 't1',
    fullName: `Mentör ${id}`,
    avatarUrl: null,
    sectorTags,
    discType,
    skills: [],
    mentorVisibilityEnabled: true,
    memberships: [], // AJ-66: sertifikalı üyelik yok (iç içe select şekli)
  };
}

const dusuk  = mentor('dusuk', 'D', ['t1']);  // totalScore 78
const yuksek = mentor('yuksek', 'C', ['t1']); // totalScore 88
// PILOT-D: baraj yalnız en az MIN_VISIBLE_MENTORS_BEFORE_THRESHOLD (5) mentör geçerse uygulanır.
const yuksekler = Array.from({ length: 4 }, (_, i) => mentor(`yuksek${i + 2}`, 'C', ['t1'])); // hepsi 88
const yuksekIds = ['yuksek', ...yuksekler.map((m) => m.id)];

describe('PS-A4 · rankMentorsForMenti — alt uyum eşiği (birim)', () => {
  beforeEach(() => {
    userFindMany.mockReset();
    // QA A-05: ilk çağrı aday listesi (mockResolvedValueOnce); sonraki tanıtım metni okuması boş döner.
    userFindMany.mockResolvedValue([]);
    tenantFindUnique.mockReset();
    blockFindFirst.mockReset();
    blockFindFirst.mockResolvedValue({ id: 'blk-1' });
  });

  it('eşik altındaki mentör listede yok (5+ mentör geçiyorsa; eşik 80 → 78 dışlanır, 88 kalır)', async () => {
    tenantFindUnique.mockResolvedValue({ blockedPairs: [], minMatchScoreThreshold: 80 });
    userFindMany.mockResolvedValueOnce([dusuk, yuksek, ...yuksekler]);

    const { items } = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: 't1' });

    expect(items.map((m) => m.mentorId).sort()).toEqual([...yuksekIds].sort());
    expect(items.find((m) => m.mentorId === 'yuksek')!.totalScore).toBe(88);
  });

  it('kurum eşiği değişince liste değişir — sabit sayı YOK', async () => {
    tenantFindUnique.mockResolvedValueOnce({ blockedPairs: [], minMatchScoreThreshold: 80 });
    userFindMany.mockResolvedValueOnce([dusuk, yuksek, ...yuksekler]);
    const strict = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: 't1' });
    expect(strict.items.map((m) => m.mentorId)).not.toContain('dusuk');

    tenantFindUnique.mockResolvedValueOnce({ blockedPairs: [], minMatchScoreThreshold: 40 });
    userFindMany.mockResolvedValueOnce([dusuk, yuksek, ...yuksekler]);
    const loose = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: 't1' });
    expect(loose.items.map((m) => m.mentorId)).toContain('dusuk');
  });

  it('PILOT-D: 5ten az mentör barajı geçerse baraj altındakiler de görünür — geçenlerin ARKASINDA', async () => {
    tenantFindUnique.mockResolvedValueOnce({ blockedPairs: [], minMatchScoreThreshold: 80 });
    userFindMany.mockResolvedValueOnce([dusuk, yuksek]);

    const { items, total } = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: 't1' });

    expect(items.map((m) => m.mentorId)).toEqual(['yuksek', 'dusuk']);
    expect(total).toBe(2);
  });

  it('fallback: hiç aday eşiği geçmiyorsa (küçük kurum) eşik atlanır — liste boş dönmez', async () => {
    tenantFindUnique.mockResolvedValueOnce({ blockedPairs: [], minMatchScoreThreshold: 90 });
    userFindMany.mockResolvedValueOnce([dusuk, yuksek]);

    const { items } = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: 't1' });

    expect(items.map((m) => m.mentorId).sort()).toEqual(['dusuk', 'yuksek']);
  });

  it('KARAR-104 A: barajı geçenlerin HİÇBİRİ randevuya açık değilse baraj altındakiler de görünür', async () => {
    tenantFindUnique.mockResolvedValueOnce({ blockedPairs: [], minMatchScoreThreshold: 80 });
    userFindMany.mockResolvedValueOnce([dusuk, yuksek, ...yuksekler]);
    blockFindFirst.mockResolvedValue(null); // geçenlerin hiçbirinde aktif müsaitlik yok

    const { items } = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: 't1' });

    expect(items.map((m) => m.mentorId)).toContain('dusuk');
    // Geçenler yine önde, baraj altı en sonda.
    expect(items.at(-1)!.mentorId).toBe('dusuk');
  });

  it('KARAR-104 A: barajı geçenlerin hepsinin görünürlüğü kapalıysa da baraj altındakiler görünür', async () => {
    tenantFindUnique.mockResolvedValueOnce({ blockedPairs: [], minMatchScoreThreshold: 80 });
    const hidden = [yuksek, ...yuksekler].map((m) => ({ ...m, mentorVisibilityEnabled: false }));
    userFindMany.mockResolvedValueOnce([dusuk, ...hidden]);

    const { items } = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: 't1' });

    expect(items.map((m) => m.mentorId)).toContain('dusuk');
    expect(blockFindFirst).not.toHaveBeenCalled();
  });

  it('eşik tanımsızsa (tenant kaydı yoksa) filtre uygulanmaz', async () => {
    tenantFindUnique.mockResolvedValueOnce({ blockedPairs: [], minMatchScoreThreshold: undefined });
    userFindMany.mockResolvedValueOnce([dusuk, yuksek]);

    const { items } = await rankMentorsForMenti({ mentiId: 'menti-1', mentiTenantId: 't1' });

    expect(items.map((m) => m.mentorId).sort()).toEqual(['dusuk', 'yuksek']);
  });
});
