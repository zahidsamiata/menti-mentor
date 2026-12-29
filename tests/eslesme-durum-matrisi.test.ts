/**
 * Eşleştirme listesi — aday durum matrisi (DB).
 *
 * "Kim listede görünür?" sorusunun bütün parametre birleşimleri tek seferde denenir:
 * onay × hesap × üyelik × rol × kurum türü × yönetici engeli = 540 aday, iki yönde
 * (menti→mentör, mentör→menti) ve çağıranın kurumu havuzda / havuz dışında.
 * Beklenen küme bu dosyada kuraldan hesaplanır; dönen küme birebir aynı olmalı.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UserRole } from '@prisma/client';
import { rankMentisForMentor, rankMentorsForMenti } from '../src/services/matching.js';
import { cleanDb, disconnectDb, testPrisma } from './helpers/db.js';
import { createTenant, createUser } from './helpers/factories.js';

const APPROVALS = ['PENDING', 'APPROVED', 'REJECTED'] as const;
const BOOLS = [true, false] as const;
const ROLES = ['MENTOR', 'MENTI', 'ADMIN'] as const;
const TENANT_KINDS = ['own', 'pool', 'poolFrozen', 'poolRejected', 'outside'] as const;
const BLOCKS = ['none', 'byCallerTenant', 'byCandidateTenant'] as const;

type Candidate = {
  id: string;
  approval: (typeof APPROVALS)[number];
  userActive: boolean;
  memberActive: boolean;
  role: UserRole;
  tenantKind: (typeof TENANT_KINDS)[number];
  block: (typeof BLOCKS)[number];
};

const tenantIds = {} as Record<(typeof TENANT_KINDS)[number], string>;
const candidates: Candidate[] = [];
let mentiId: string;
let mentorId: string;

beforeAll(async () => {
  await cleanDb();
  for (const kind of TENANT_KINDS) {
    const tenant = await createTenant({
      isSharedPoolActive: kind !== 'outside',
      verificationStatus: kind === 'poolRejected' ? 'REJECTED' : 'AUTO_APPROVED',
    });
    tenantIds[kind] = tenant.id;
  }
  mentiId = (await createUser({ tenantId: tenantIds.own, role: 'MENTI', sectorTags: ['teknoloji'] })).id;
  mentorId = (await createUser({ tenantId: tenantIds.own, role: 'MENTOR', sectorTags: ['teknoloji'] })).id;

  for (const approval of APPROVALS) for (const userActive of BOOLS) for (const memberActive of BOOLS)
    for (const role of ROLES) for (const tenantKind of TENANT_KINDS) for (const block of BLOCKS)
      candidates.push({
        id: `aday-${String(candidates.length).padStart(4, '0')}`,
        approval, userActive, memberActive, role, tenantKind, block,
      });

  await testPrisma.user.createMany({
    data: candidates.map((c) => ({
      id: c.id, tenantId: tenantIds[c.tenantKind], email: `${c.id}@test.local`, fullName: c.id,
      role: c.role, approvalStatus: c.approval, isActive: c.userActive, sectorTags: ['teknoloji'],
    })),
  });
  await testPrisma.tenantMembership.createMany({
    data: candidates.map((c) => ({
      userId: c.id, tenantId: tenantIds[c.tenantKind], role: c.role, isActive: c.memberActive,
    })),
  });

  const pairsFor = (list: Candidate[]) => list.flatMap((c) => [mentiId, mentorId].map((self) => ({
    fromUserId: self, toUserId: c.id, blockedAt: new Date(0).toISOString(), blockedBy: 'admin',
  })));
  for (const kind of TENANT_KINDS) {
    const blocked = candidates.filter((c) =>
      (kind === 'own' && c.block === 'byCallerTenant') || (c.tenantKind === kind && c.block === 'byCandidateTenant'));
    await testPrisma.tenant.update({
      where: { id: tenantIds[kind] },
      data: { blockedPairs: pairsFor(blocked), minMatchScoreThreshold: 0, isActive: kind !== 'poolFrozen' },
    });
  }
}, 60_000);

afterAll(async () => {
  await cleanDb();
  await disconnectDb();
});

function expectedIds(role: UserRole, callerInPool: boolean): string[] {
  return candidates
    .filter((c) =>
      c.role === role && c.approval === 'APPROVED' && c.userActive && c.memberActive && c.block === 'none' &&
      (c.tenantKind === 'own' || (callerInPool && c.tenantKind === 'pool')))
    .map((c) => c.id)
    .sort();
}

describe('Aday listesi: 540 durumun tamamı', () => {
  it.each(BOOLS)('çağıranın kurumu havuzda=%s: iki yönde de yalnız beklenen adaylar görünür', async (callerInPool) => {
    await testPrisma.tenant.update({ where: { id: tenantIds.own }, data: { isSharedPoolActive: callerInPool } });
    expect(candidates).toHaveLength(540);

    const mentors = await rankMentorsForMenti({ mentiId, mentiTenantId: tenantIds.own });
    const mentis = await rankMentisForMentor({ mentorId, mentorTenantId: tenantIds.own, limit: 1000 });

    // Çağıranların kendisi de karşı tarafın listesinde yer alır (aynı kurum, onaylı).
    expect(mentors.items.map((m) => m.mentorId).sort()).toEqual([...expectedIds('MENTOR', callerInPool), mentorId].sort());
    expect(mentis.items.map((m) => m.mentiId).sort()).toEqual([...expectedIds('MENTI', callerInPool), mentiId].sort());
    expect(expectedIds('MENTOR', callerInPool)).toHaveLength(callerInPool ? 2 : 1);
  }, 60_000);
});

describe('Baraj: 0-7 geçen mentör × randevuya açık mı', () => {
  // Baraj 50 iken ortak sektör 80 puan (geçer), farklı sektör 20 puan (geçmez) verir.
  const FAILING = 3;
  const cases = Array.from({ length: 8 }, (_, passing) => BOOLS.map((bookable) => ({ passing, bookable }))).flat();

  it.each(cases)('$passing geçen, randevuya açık=$bookable', async ({ passing, bookable }) => {
    const tenant = await createTenant();
    const menti = await createUser({ tenantId: tenant.id, role: 'MENTI', sectorTags: ['hukuk'] });
    for (let i = 0; i < passing + FAILING; i++) {
      const mentor = await createUser({
        tenantId: tenant.id, role: 'MENTOR', sectorTags: [i < passing ? 'hukuk' : 'finans'],
      });
      if (bookable) {
        await testPrisma.availabilityBlock.create({
          data: { userId: mentor.id, tenantId: tenant.id, weekday: 'MON', startTime: '09:00', endTime: '10:00' },
        });
      }
    }

    const page = await rankMentorsForMenti({ mentiId: menti.id, mentiTenantId: tenant.id });
    const hidesFailing = passing > 0 && bookable;
    expect(page.total).toBe(hidesFailing ? passing : passing + FAILING);
    expect(page.poolTotal).toBe(passing + FAILING);
    expect(page.minScore).toBe(50);
    expect(page.thresholdOutcome).toBe(passing === 0 ? 'NONE_PASS' : bookable ? 'APPLIED' : 'NONE_BOOKABLE');
    expect(page.items.map((m) => m.totalScore)).toEqual(
      [...Array(passing).fill(80), ...Array(hidesFailing ? 0 : FAILING).fill(20)],
    );
  });
});
