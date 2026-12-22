/**
 * KARAR-89 C — menti görüşme değerlendirmesi gönderince mentörün kayıtlı kalite katsayısı
 * (yönetici havuzundaki "Kalite puanı") güncellenir; mentörün kendi değerlendirmesi etkilemez.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type { User } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';

const HOUR = 60 * 60 * 1000;
const RATINGS_FOR_QUALITY = 3;

describe('KARAR-89 C — değerlendirme kalite puanını tazeler', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    menti  = await createMenti(tenantId);
  });

  async function rateMeetings(by: Pick<User, 'id' | 'role' | 'fullName'>) {
    const token = signToken({ sub: by.id, tenantId, role: by.role, fullName: by.fullName });
    for (let i = 0; i < RATINGS_FOR_QUALITY; i++) {
      const meeting = await testPrisma.meeting.create({
        data: {
          tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'COMPLETED',
          startsAt: new Date(Date.now() - 2 * HOUR), endsAt: new Date(Date.now() - HOUR),
        },
      });
      await http
        .post(`/api/meetings/${meeting.id}/check-in`)
        .set(tenantHeaders(tenantId, token))
        .send({ overallRating: 5, progressRating: 4, continueIntent: 'EVET' })
        .expect(201);
    }
  }

  const storedQuality = async () =>
    (await testPrisma.tenantMembership.findUniqueOrThrow({
      where: { userId_tenantId: { userId: mentor.id, tenantId } },
    })).qualityMultiplier;

  it('menti 3 görüşmeye 5 verince 1.0 → 1.2', async () => {
    expect(await storedQuality()).toBe(1.0);
    await rateMeetings(menti);
    expect(await storedQuality()).toBe(1.2);
  });

  it('mentörün kendi değerlendirmeleri puanı değiştirmez', async () => {
    await rateMeetings(mentor);
    expect(await storedQuality()).toBe(1.0);
  });
});
