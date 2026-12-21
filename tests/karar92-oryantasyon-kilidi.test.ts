/**
 * KARAR-92 B — mentörün görüşme sonrası değerlendirmesinde iki ARDIŞIK "hazırlıksız" (≤ 2) cevap
 * mentiye oryantasyon kilidi açar; tek olumsuz cevap kilitlemez. Kilit canlı randevu ucunda
 * (`POST /api/meetings/book`) da uygulanır (eskiden yalnız eski POST /api/meetings'te vardı).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { shouldLockForPreparedness } from '../src/services/orientationLock.js';
import type { User } from '@prisma/client';

const HOUR = 3600_000;

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

describe('shouldLockForPreparedness (saf)', () => {
  it('iki ardışık ≤2 → kilit; tek ya da araya iyi cevap girerse → kilit yok', () => {
    expect(shouldLockForPreparedness([2, 1])).toBe(true);
    expect(shouldLockForPreparedness([1])).toBe(false);
    expect(shouldLockForPreparedness([2, 4])).toBe(false);
    expect(shouldLockForPreparedness([4, 2])).toBe(false);
    expect(shouldLockForPreparedness([3, 3])).toBe(false);
    expect(shouldLockForPreparedness([])).toBe(false);
  });
});

describe('KARAR-92 B: oryantasyon kilidi mentör check-in\'ine bağlı', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;

  async function completedMeeting(hoursAgo: number) {
    const startsAt = new Date(Date.now() - hoursAgo * HOUR);
    return testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'COMPLETED', format: 'ONLINE',
        startsAt, endsAt: new Date(startsAt.getTime() + HOUR),
      },
    });
  }

  async function mentorCheckIn(meetingId: string, menteePreparedness: number) {
    await http.post(`/api/meetings/${meetingId}/check-in`).set(tenantHeaders(tenantId, tokenFor(mentor)))
      .send({ overallRating: 3, progressRating: 3, continueIntent: 'EVET', menteePreparedness })
      .expect(201);
  }

  const needsOrientation = async () =>
    (await testPrisma.user.findUniqueOrThrow({ where: { id: menti.id }, select: { needsOrientation: true } })).needsOrientation;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
  });

  it('tek "hazırlıksız" cevap kilitlemez', async () => {
    await mentorCheckIn((await completedMeeting(48)).id, 1);
    expect(await needsOrientation()).toBe(false);
  });

  it('iki ardışık "hazırlıksız" cevap kilidi açar', async () => {
    await mentorCheckIn((await completedMeeting(48)).id, 2);
    await mentorCheckIn((await completedMeeting(24)).id, 1);
    expect(await needsOrientation()).toBe(true);
  });

  it('araya "hazırlıklı" cevap girerse kilit yok', async () => {
    await mentorCheckIn((await completedMeeting(72)).id, 1);
    await mentorCheckIn((await completedMeeting(48)).id, 4);
    await mentorCheckIn((await completedMeeting(24)).id, 2);
    expect(await needsOrientation()).toBe(false);
  });

  it('kilitli menti canlı randevu ucunda 403 ORYANTASYON_KILIDI alır', async () => {
    await testPrisma.user.update({ where: { id: menti.id }, data: { needsOrientation: true } });
    const startsAt = new Date(Date.now() + 48 * HOUR);
    const res = await http.post('/api/meetings/book').set(tenantHeaders(tenantId, tokenFor(menti)))
      .send({
        mentorUserId: mentor.id, format: 'ONLINE',
        startsAt: startsAt.toISOString(), endsAt: new Date(startsAt.getTime() + HOUR).toISOString(),
        requestMessage: 'Kariyer hedeflerimi netleştirmek ve bir yol haritası çıkarmak için görüşmek istiyorum.',
      })
      .expect(403);
    expect(res.body.error).toBe('ORYANTASYON_KILIDI');
    expect(await testPrisma.meeting.count({ where: { mentiUserId: menti.id } })).toBe(0);
  });
});
