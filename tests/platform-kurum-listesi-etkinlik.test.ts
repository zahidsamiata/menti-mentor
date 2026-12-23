/**
 * GET /api/platform/tenants — her kurum satırındaki etkinlik özeti (`activity`).
 * Güvence: sayılar kendi kurumuna ait; yalnız teyitli yapılmış görüşme sayılır; pasif üyelik sayılmaz;
 * hiç hareketi olmayan kurum 0/null döner; platform oturumu olmadan uç kapalıdır.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { agent, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createMenti, createMentor, createTenant } from './helpers/factories.js';
import { PLATFORM_AUDIENCE, signToken } from '../src/middleware/jwtAuth.js';

function platformCookie(): string {
  const token = signToken(
    { sub: 'platform-admin', tenantId: '__platform__', role: 'ADMIN', fullName: 'Platform Yöneticisi', isPlatformAdmin: true },
    { audience: PLATFORM_AUDIENCE },
  );
  return `platform_token=${encodeURIComponent(token)}`;
}

const HOUR = 60 * 60 * 1000;

async function addMeeting(
  tenantId: string, mentorUserId: string, mentiUserId: string, startsAt: Date, evaluated: boolean,
): Promise<void> {
  const meeting = await testPrisma.meeting.create({
    data: { tenantId, mentorUserId, mentiUserId, startsAt, endsAt: new Date(startsAt.getTime() + HOUR), status: 'COMPLETED' },
  });
  if (!evaluated) return;
  await testPrisma.meetingCheckIn.create({
    data: {
      meetingId: meeting.id, tenantId, userId: mentiUserId, role: 'MENTI',
      overallRating: 5, progressRating: 5, continueIntent: 'EVET',
    },
  });
}

describe('platform kurum listesi · etkinlik özeti', () => {
  let http: TestAgent;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
  });

  it('üye, teyitli görüşme ve son görüşme tarihi kurum başına doğru; hareketsiz kurum 0/null', async () => {
    const active = await createTenant();
    const idle = await createTenant();
    const mentor = await createMentor(active.id);
    const menti = await createMenti(active.id);
    const passive = await createMenti(active.id);
    await testPrisma.tenantMembership.updateMany({
      where: { userId: passive.id, tenantId: active.id }, data: { isActive: false },
    });
    const held = new Date('2026-11-10T10:00:00.000Z');
    await addMeeting(active.id, mentor.id, menti.id, new Date('2026-10-01T10:00:00.000Z'), true);
    await addMeeting(active.id, mentor.id, menti.id, held, true);
    await addMeeting(active.id, mentor.id, menti.id, new Date('2026-12-01T10:00:00.000Z'), false);

    const res = await http.get('/api/platform/tenants').set('Cookie', platformCookie()).expect(200);
    const byId = new Map((res.body.items as { id: string; activity: unknown }[]).map((t) => [t.id, t.activity]));

    expect(byId.get(active.id)).toEqual({ mentors: 1, mentis: 1, meetingsHeld: 2, lastMeetingAt: held.toISOString() });
    expect(byId.get(idle.id)).toEqual({ mentors: 0, mentis: 0, meetingsHeld: 0, lastMeetingAt: null });
  });

  it('platform oturumu yoksa 401', async () => {
    await http.get('/api/platform/tenants').expect(401);
  });
});
