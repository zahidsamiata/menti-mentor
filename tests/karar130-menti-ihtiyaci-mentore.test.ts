/**
 * KARAR-130 A — mentör, mentinin "şu an en çok neye ihtiyacın var?" (mentiNeeds) cevabını görüşme
 * talebini ONAYLADIKTAN sonra görüşme kartında görür. Bekleyen talepte, iptal edilen talepte,
 * başka mentörde ve kurum yöneticisinde (yalnız toplu dağılım, AJ-89) görünmez.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { canMentorSeeMentiNeeds } from '../src/controllers/meetingController.js';
import type { MeetingStatus, User } from '@prisma/client';

const HOUR = 3600_000;

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

describe('canMentorSeeMentiNeeds (saf)', () => {
  it('yalnız görüşmenin mentörü, onay sonrası durumlarda', () => {
    const at = (status: MeetingStatus) => canMentorSeeMentiNeeds({ mentorUserId: 'm', status }, 'm');
    expect(at('SCHEDULED')).toBe(true);
    expect(at('COMPLETED')).toBe(true);
    expect(at('PENDING')).toBe(false);
    expect(at('CANCELLED')).toBe(false);
    expect(canMentorSeeMentiNeeds({ mentorUserId: 'm', status: 'SCHEDULED' }, 'baska')).toBe(false);
    expect(canMentorSeeMentiNeeds({ mentorUserId: 'm', status: 'SCHEDULED' }, undefined)).toBe(false);
  });
});

describe('KARAR-130 A: GET /api/meetings — mentiNeeds görünürlüğü', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;

  async function meeting(status: MeetingStatus) {
    const startsAt = new Date(Date.now() + 48 * HOUR);
    return testPrisma.meeting.create({
      data: { tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status, format: 'ONLINE', startsAt, endsAt: new Date(startsAt.getTime() + HOUR) },
    });
  }

  const list = async (u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>) =>
    (await http.get('/api/meetings').set(tenantHeaders(tenantId, tokenFor(u))).expect(200)).body.items as Array<{ status: string; menti: Record<string, unknown> }>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    admin = await createAdminUser(tenantId);
    await testPrisma.user.update({ where: { id: menti.id }, data: { mentiNeeds: ['KARAR_VEREMIYORUM', 'GUVENMIYORUM'] } });
  });

  it('onaylanmış görüşmede mentör ihtiyacı görür; bekleyen talepte görmez', async () => {
    await meeting('SCHEDULED');
    await meeting('PENDING');
    const items = await list(mentor);
    const approved = items.find((i) => i.status === 'SCHEDULED')!;
    const pending = items.find((i) => i.status === 'PENDING')!;
    expect(approved.menti.mentiNeeds).toEqual(['KARAR_VEREMIYORUM', 'GUVENMIYORUM']);
    expect(pending.menti).not.toHaveProperty('mentiNeeds');
  });

  it('negatif: kurum yöneticisi ve menti listesinde kişi bazında ihtiyaç dönmez', async () => {
    await meeting('SCHEDULED');
    for (const viewer of [admin, menti]) {
      const items = await list(viewer);
      expect(items).toHaveLength(1);
      expect(items[0]!.menti).not.toHaveProperty('mentiNeeds');
    }
  });
});
