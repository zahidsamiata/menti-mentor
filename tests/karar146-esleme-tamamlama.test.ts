/**
 * KARAR-146 (PO 2026-12-21): son görüşmeden 40 gün sonra AKTİF eşleşme kendiliğinden
 * "Tamamlandı" olur; çift yeniden görüşürse (yeni onaylı görüşme) eşleşme yeniden açılır.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { completeIdleMatches, ensureMatchForMeetingPair } from '../src/services/meetingMatch.service.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

describe('KARAR-146 — süresi dolan eşleşme tamamlanır', () => {
  let tenantId: string;
  let mentorId: string;
  let mentiId: string;
  let matchId: string;

  async function meeting(daysAgo: number, status: 'COMPLETED' | 'APPROVED' | 'CANCELLED') {
    const startsAt = new Date(Date.now() - daysAgo * DAY);
    return testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentorId, mentiUserId: mentiId, matchId,
        startsAt, endsAt: new Date(startsAt.getTime() + HOUR), durationMin: 60, status,
      },
    });
  }

  const matchStatus = async () =>
    (await testPrisma.match.findUniqueOrThrow({ where: { id: matchId }, select: { status: true } })).status;

  beforeEach(async () => {
    await cleanDb();
    tenantId = (await createTenant()).id;
    mentorId = (await createMentor(tenantId)).id;
    mentiId = (await createMenti(tenantId)).id;
    const [mentorProfile, mentiProfile] = await Promise.all([
      testPrisma.userProfile.create({ data: { userId: mentorId } }),
      testPrisma.userProfile.create({ data: { userId: mentiId } }),
    ]);
    matchId = (await testPrisma.match.create({
      data: {
        tenantId, mentorId: mentorProfile.id, mentiId: mentiProfile.id,
        predictedScore: 80, sectorScore: 80, characterScore: 80,
        mentorArchetype: 'M1', mentiArchetype: 'm1', status: 'ACTIVE',
      },
    })).id;
  });

  it('son görüşme 41 gün önce → Tamamlandı', async () => {
    await meeting(41, 'COMPLETED');
    expect(await completeIdleMatches()).toEqual({ checked: 1, completed: 1 });
    expect(await matchStatus()).toBe('COMPLETED');
  });

  it('son görüşme 30 gün önce → aktif kalır', async () => {
    await meeting(60, 'COMPLETED');
    await meeting(30, 'COMPLETED');
    expect((await completeIdleMatches()).completed).toBe(0);
    expect(await matchStatus()).toBe('ACTIVE');
  });

  it('önünde onaylı görüşme varsa aktif kalır', async () => {
    await meeting(60, 'COMPLETED');
    await meeting(-5, 'APPROVED');
    expect((await completeIdleMatches()).completed).toBe(0);
    expect(await matchStatus()).toBe('ACTIVE');
  });

  it('iptal edilen görüşme süreyi uzatmaz', async () => {
    await meeting(50, 'COMPLETED');
    await meeting(10, 'CANCELLED');
    expect((await completeIdleMatches()).completed).toBe(1);
  });

  it('tamamlanan çift yeniden görüşünce eşleşme yeniden açılır', async () => {
    await meeting(41, 'COMPLETED');
    await completeIdleMatches();
    expect(await matchStatus()).toBe('COMPLETED');

    await meeting(-3, 'APPROVED');
    await ensureMatchForMeetingPair({ tenantId, mentorUserId: mentorId, mentiUserId: mentiId });
    expect(await matchStatus()).toBe('ACTIVE');
  });
});
