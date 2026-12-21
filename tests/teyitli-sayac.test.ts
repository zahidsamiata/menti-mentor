/**
 * Teyitli "yapılmış görüşme" sayaçları (PO 2026-12-21).
 *
 * Bitiş saati geçen görüşme cron ile COMPLETED olur; kimse değerlendirmediyse görüşme
 * "teyit bekliyor"dur ve hiçbir "tamamlanan görüşme" sayacına GİRMEZ
 * (meetingConfirmation.ts — CONFIRMED_HELD_WHERE).
 *
 * Kapsam: mentör paneli (completedMeetings + toplam saat) · pilot takibi · yönetici
 * Eşleşmeler "Görüşme" sütunu · platform istatistiği.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor, createMenti } from './helpers/factories.js';
import { signToken, PLATFORM_AUDIENCE } from '../src/middleware/jwtAuth.js';

const HOUR = 3600_000;

function platformCookie(): string {
  const token = signToken(
    { sub: 'platform-admin', tenantId: '__platform__', role: 'ADMIN', fullName: 'Platform Yöneticisi', isPlatformAdmin: true },
    { audience: PLATFORM_AUDIENCE },
  );
  return `platform_token=${encodeURIComponent(token)}`;
}

describe('Teyitli görüşme sayaçları — teyitsiz COMPLETED sayılmaz', () => {
  let http: TestAgent;
  let tenantId: string;
  let adminToken: string;
  let mentorToken: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let matchId: string;

  async function completedMeeting(hoursAgo: number, withCheckIn: boolean) {
    const startsAt = new Date(Date.now() - hoursAgo * HOUR);
    const meeting = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, matchId,
        startsAt, endsAt: new Date(startsAt.getTime() + HOUR), durationMin: 60, status: 'COMPLETED',
      },
    });
    if (withCheckIn) {
      await testPrisma.meetingCheckIn.create({
        data: {
          meetingId: meeting.id, tenantId, userId: menti.id, role: 'MENTI',
          overallRating: 5, progressRating: 4, continueIntent: 'EVET',
        },
      });
    }
    return meeting;
  }

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    const admin = await createAdminUser(tenantId);
    adminToken = (await loginAs(http, admin.email, admin.rawPassword)).accessToken;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    mentorToken = (await loginAs(http, mentor.email, mentor.rawPassword)).accessToken;

    const [mentorProfile, mentiProfile] = await Promise.all([
      testPrisma.userProfile.create({ data: { userId: mentor.id } }),
      testPrisma.userProfile.create({ data: { userId: menti.id } }),
    ]);
    const match = await testPrisma.match.create({
      data: {
        tenantId, mentorId: mentorProfile.id, mentiId: mentiProfile.id,
        predictedScore: 80, sectorScore: 80, characterScore: 80,
        mentorArchetype: 'M1', mentiArchetype: 'm1', status: 'ACTIVE',
      },
    });
    matchId = match.id;

    await completedMeeting(48, true);  // teyitli yapılmış
    await completedMeeting(24, false); // saat geçti, kimse değerlendirmedi → teyit bekliyor
  });

  it('mentör paneli: yalnız teyitli görüşme ve onun süresi sayılır', async () => {
    const res = await http
      .get(`/api/mentors/${mentor.id}/dashboard-metrics`)
      .set(tenantHeaders(tenantId, mentorToken))
      .expect(200);
    expect(res.body.completedMeetings).toBe(1);
    expect(res.body.totalMentoringHours).toBe(1);
  });

  it('pilot takibi: teyitsiz görüşme "tamamlanan"a girmez', async () => {
    const res = await http.get('/api/admin/pilot-tracking').set(tenantHeaders(tenantId, adminToken)).expect(200);
    const members = res.body.members as Array<Record<string, unknown>>;
    expect(members.find((r) => r.userId === mentor.id)).toMatchObject({ meetingsCompleted: 1 });
    expect(members.find((r) => r.userId === menti.id)).toMatchObject({ meetingsCompleted: 1 });
  });

  it('pilot takibi: yalnız teyitsiz görüşmesi olan kişi "görüşme yapıldı" sayılmaz', async () => {
    await testPrisma.meetingCheckIn.deleteMany({});
    const res = await http.get('/api/admin/pilot-tracking').set(tenantHeaders(tenantId, adminToken)).expect(200);
    const members = res.body.members as Array<Record<string, unknown>>;
    expect(members.find((r) => r.userId === mentor.id)).toMatchObject({ meetingsCompleted: 0 });
    expect(res.body.funnel).toMatchObject({ meetingHeld: 0 });
  });

  it('yönetici Eşleşmeler: "Görüşme" sütunu yalnız teyitli görüşmeyi sayar', async () => {
    const res = await http.get('/api/admin/matches').set(tenantHeaders(tenantId, adminToken)).expect(200);
    expect(res.body.items[0].meetingCount).toBe(1);
  });

  it('platform istatistiği: completedMeetings yalnız teyitli görüşmeyi sayar', async () => {
    const res = await http.get('/api/platform/stats').set('Cookie', platformCookie()).expect(200);
    expect(res.body.totals.meetings).toBe(2);
    expect(res.body.totals.completedMeetings).toBe(1);
  });
});
