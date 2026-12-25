/**
 * PILOT-C — GET /api/admin/pilot-tracking
 * Kişi bazlı pilot ilerlemesi: yalnız kendi kurumunun yöneticisi görür; mentör/menti 403;
 * başka kurumun yöneticisi bu kurumun üyelerini göremez; e-posta/kişilik içeriği dönmez.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor, createMenti } from './helpers/factories.js';

describe('PILOT-C — pilot takibi (yönetici)', () => {
  let http: TestAgent;
  let tenantId: string;
  let adminToken: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    const admin = await createAdminUser(tenantId);
    adminToken = (await loginAs(http, admin.email, admin.rawPassword)).accessToken;
    mentor = await createMentor(tenantId, { discType: 'D' });
    menti = await createMenti(tenantId, { discType: undefined }); // testi bitirmemiş menti

    await testPrisma.availabilityBlock.create({
      data: { userId: mentor.id, tenantId, weekday: 'MON', startTime: '10:00', endTime: '12:00' },
    });
    await testPrisma.matchRequest.create({
      data: { tenantId, requesterUserId: menti.id, targetType: 'USER', targetId: mentor.id },
    });
    const start = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const meeting = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id,
        startsAt: start, endsAt: new Date(start.getTime() + 60 * 60 * 1000), status: 'COMPLETED',
      },
    });
    await testPrisma.meetingCheckIn.create({
      data: {
        meetingId: meeting.id, tenantId, userId: menti.id, role: 'MENTI',
        overallRating: 5, progressRating: 4, continueIntent: 'EVET',
      },
    });
  });

  it('yönetici kendi kurumunun katılımcılarını ilerlemeleriyle görür', async () => {
    const res = await http.get('/api/admin/pilot-tracking').set(tenantHeaders(tenantId, adminToken));
    expect(res.status).toBe(200);

    const members = res.body.members as Array<Record<string, unknown>>;
    expect(members).toHaveLength(2); // yönetici listede yok — yalnız MENTOR/MENTI

    const m = members.find((r) => r.userId === mentor.id)!;
    expect(m).toMatchObject({
      role: 'MENTOR', personalityDone: true, availabilityCount: 1, requestsSent: null,
      meetingsCompleted: 1, evaluationsGiven: 0,
    });
    const e = members.find((r) => r.userId === menti.id)!;
    expect(e).toMatchObject({
      // B-03: 1 eşleşme talebi + 1 görüşme talebi (tamamlanan görüşme de bir talepti)
      role: 'MENTI', personalityDone: false, availabilityCount: null, requestsSent: 2,
      meetingsCompleted: 1, evaluationsGiven: 1,
    });

    // Gizlilik: e-posta, kişilik sonucu dönmez
    for (const row of members) {
      expect(row).not.toHaveProperty('email');
      expect(row).not.toHaveProperty('discType');
      expect(row).not.toHaveProperty('bigFiveProfile');
    }

    expect(res.body.funnel).toEqual({
      goalAgreed: 0,
      registered: 2, personalityDone: 1, requested: 1, meetingHeld: 2, evaluated: 1,
    });
  });

  it('B-03: yalnız görüşme talebi (PENDING) gönderen menti hunide "Talep" sayılır; başka kurumun görüşmesi sayılmaz', async () => {
    const menti2 = await createMenti(tenantId);
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti2.id,
        startsAt: start, endsAt: new Date(start.getTime() + 60 * 60 * 1000), status: 'PENDING',
      },
    });
    // Başka kurumdaki görüşme bu kurumun sayımına girmez.
    const other = await createTenant();
    const otherMentor = await createMentor(other.id);
    await testPrisma.meeting.create({
      data: {
        tenantId: other.id, mentorUserId: otherMentor.id, mentiUserId: menti2.id,
        startsAt: start, endsAt: new Date(start.getTime() + 60 * 60 * 1000), status: 'PENDING',
      },
    });

    const res = await http.get('/api/admin/pilot-tracking').set(tenantHeaders(tenantId, adminToken));
    expect(res.status).toBe(200);
    const row = (res.body.members as Array<Record<string, unknown>>).find((r) => r.userId === menti2.id)!;
    expect(row).toMatchObject({ requestsSent: 1, meetingsCompleted: 0 });
    expect(res.body.funnel).toMatchObject({ registered: 3, requested: 2, meetingHeld: 2 });
  });

  it('rol filtresi ve Zod doğrulaması çalışır', async () => {
    const ok = await http.get('/api/admin/pilot-tracking?role=MENTI').set(tenantHeaders(tenantId, adminToken));
    expect(ok.status).toBe(200);
    expect(ok.body.members).toHaveLength(1);

    const bad = await http.get('/api/admin/pilot-tracking?role=ADMIN').set(tenantHeaders(tenantId, adminToken));
    expect(bad.status).toBe(400);
  });

  it('başka kurumun yöneticisi bu kurumun üyelerini göremez', async () => {
    const other = await createTenant();
    const otherAdmin = await createAdminUser(other.id);
    const otherToken = (await loginAs(http, otherAdmin.email, otherAdmin.rawPassword)).accessToken;

    // Kendi kurumuyla: bu kurumun üyesi listede yok
    const own = await http.get('/api/admin/pilot-tracking').set(tenantHeaders(other.id, otherToken));
    expect(own.status).toBe(200);
    expect(own.body.members).toHaveLength(0);

    // Başlıkta bu kurumu gösterse de reddedilir
    const cross = await http.get('/api/admin/pilot-tracking').set(tenantHeaders(tenantId, otherToken));
    expect(cross.status).toBeGreaterThanOrEqual(400);
    expect(cross.body.members).toBeUndefined();
  });

  it('mentör ve menti 403 alır', async () => {
    const mentorToken = (await loginAs(http, mentor.email, mentor.rawPassword)).accessToken;
    const mentiToken = (await loginAs(http, menti.email, menti.rawPassword)).accessToken;
    const r1 = await http.get('/api/admin/pilot-tracking').set(tenantHeaders(tenantId, mentorToken));
    const r2 = await http.get('/api/admin/pilot-tracking').set(tenantHeaders(tenantId, mentiToken));
    expect(r1.status).toBe(403);
    expect(r2.status).toBe(403);
  });
});
