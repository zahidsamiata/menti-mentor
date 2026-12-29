/**
 * Platform yöneticisi "Kişiler", "Karşılaştırma", "Son hareketler" ve kayıtlı kimlik açma uçları.
 *
 * Asıl korunan karar (PO 2026-12-29): e-posta ve şikayet tarafları yalnız iz kaydıyla açılır;
 * mesaj metni, kişilik sonucu, puan ve notlar HİÇBİR yanıtta yer almaz.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Tenant, User } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor, createMenti } from './helpers/factories.js';
import { prisma } from '../src/db.js';
import { anonymizeUser } from '../src/services/gdprService.js';
import { signToken, PLATFORM_AUDIENCE } from '../src/middleware/jwtAuth.js';

const mail = vi.hoisted(() => ({
  mentorReply: vi.fn(async (_args: Record<string, unknown>) => true),
  pendingMeeting: vi.fn(async (_args: Record<string, unknown>) => true),
  nudge: vi.fn(async (_args: Record<string, unknown>) => true),
}));
vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendMentorResponseReminderEmail: mail.mentorReply,
  sendPendingMeetingReminderEmail: mail.pendingMeeting,
  sendNudgeReminderEmail: mail.nudge,
}));

const DAY_MS = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS);
const SECRET_MESSAGE = 'cok-ozel-mesaj-metni';
const SECRET_NOTE = 'cok-ozel-gorusme-notu';

const platformCookie = () => {
  const token = signToken(
    { sub: 'platform-admin', tenantId: '__platform__', role: 'ADMIN', fullName: 'Platform Yöneticisi', isPlatformAdmin: true },
    { audience: PLATFORM_AUDIENCE },
  );
  return `platform_token=${encodeURIComponent(token)}`;
};

describe('platform kişiler', () => {
  let http: TestAgent;
  let tenant: Tenant;
  let other: Tenant;
  let admin: User;
  let mentor: User;
  let menti: User & { rawPassword: string };

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    Object.values(mail).forEach((m) => { m.mockReset(); m.mockResolvedValue(true); });
    tenant = await createTenant({ name: 'Birinci Kurum' });
    other = await createTenant({ name: 'İkinci Kurum' });
    admin = await createAdminUser(tenant.id);
    mentor = await createMentor(tenant.id);
    menti = await createMenti(tenant.id);
    await testPrisma.user.update({ where: { id: menti.id }, data: { fullName: 'Örnek IŞIKLI', createdAt: daysAgo(10) } });
  });

  const get = (path: string) => http.get(`/api/platform${path}`).set('Cookie', platformCookie());
  const post = (path: string, body: object = {}) => http.post(`/api/platform${path}`).set('Cookie', platformCookie()).send(body);
  const audits = (action: string) =>
    testPrisma.systemLog.findMany({ where: { category: 'AUDIT', meta: { path: ['action'], equals: action } } });

  const openConversation = (createdAt = daysAgo(5)) =>
    testPrisma.conversation.create({
      data: {
        tenantId: tenant.id, mentorUserId: mentor.id, mentiUserId: menti.id, createdAt,
        messages: { create: { senderUserId: menti.id, content: SECRET_MESSAGE } },
      },
    });

  const holdMeeting = async (mentiUserId: string, overallRating: number) => {
    const meeting = await testPrisma.meeting.create({
      data: {
        tenantId: tenant.id, mentorUserId: mentor.id, mentiUserId, status: 'COMPLETED', notes: SECRET_NOTE,
        startsAt: daysAgo(2), endsAt: new Date(daysAgo(2).getTime() + 3_600_000),
      },
    });
    await testPrisma.meetingCheckIn.create({
      data: {
        meetingId: meeting.id, tenantId: tenant.id, userId: mentiUserId, role: 'MENTI',
        overallRating, progressRating: 3, continueIntent: 'EVET', openNote: SECRET_NOTE,
      },
    });
    return meeting;
  };

  const ROUTES: ReadonlyArray<readonly ['get' | 'post', string]> = [
    ['get', '/activity'], ['get', '/comparison'], ['post', '/people/search'], ['get', '/people/x'],
    ['post', '/people/x/reveal-email'], ['post', '/people/x/suspend'], ['post', '/people/x/reactivate'],
    ['post', '/people/x/remind'], ['post', '/user-reports/x/reveal'],
  ];

  it.each(ROUTES)('%s %s: oturumsuz 401, kurum yöneticisi 403', async (method, path) => {
    await http[method](`/api/platform${path}`).expect(401);
    const tenantToken = signToken({ sub: admin.id, tenantId: tenant.id, role: 'ADMIN', fullName: admin.fullName });
    await http[method](`/api/platform${path}`).set('Cookie', `platform_token=${encodeURIComponent(tenantToken)}`).expect(403);
  });

  it.each([
    ['get', '/people/yok'], ['post', '/people/yok/reveal-email'], ['post', '/people/yok/suspend'],
    ['post', '/people/yok/remind'], ['post', '/user-reports/yok/reveal'],
  ] as const)('%s %s: olmayan kayıt 404', async (method, path) => {
    await (method === 'get' ? get(path) : post(path)).expect(404);
  });

  describe('arama', () => {
    it('bütün kurumlarda arar, Türkçe harfe takılmaz, e-posta maskelidir', async () => {
      const elsewhere = await createMenti(other.id);
      await testPrisma.user.update({ where: { id: elsewhere.id }, data: { fullName: 'Başka Işıklı' } });
      const res = await post('/people/search', { query: 'isikli' }).expect(200);
      expect(res.body.items.map((i: { id: string }) => i.id).sort()).toEqual([elsewhere.id, menti.id].sort());
      expect(res.body.total).toBe(2);
      expect(JSON.stringify(res.body)).not.toContain(menti.email);
    });

    it('tam e-posta bulur, e-posta parçası bulmaz; aranan metin iz kaydına yazılmaz', async () => {
      expect((await post('/people/search', { query: menti.email }).expect(200)).body.total).toBe(1);
      expect((await post('/people/search', { query: 'test.local' }).expect(200)).body.total).toBe(0);
      const logs = await audits('SEARCH_PEOPLE');
      expect(logs).toHaveLength(2);
      expect(JSON.stringify(logs)).not.toContain(menti.email);
    });

    it('kurum ve rol süzgeci aynı üyelikte aranır', async () => {
      await testPrisma.tenantMembership.create({ data: { userId: menti.id, tenantId: other.id, role: 'MENTOR' } });
      const ids = async (body: object) => (await post('/people/search', body).expect(200)).body.items.map((i: { id: string }) => i.id);
      expect(await ids({ tenantId: other.id, role: 'MENTOR' })).toEqual([menti.id]);
      expect(await ids({ tenantId: other.id, role: 'MENTI' })).toEqual([]);
    });

    it('"takılanlar" yalnız bir adımda üç gündür bekleyenleri verir', async () => {
      const res = await post('/people/search', { status: 'STUCK' }).expect(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({ id: menti.id, step: 'NO_REQUEST', waitingDays: 10, stuck: true });
    });

    it('geçersiz süzgeç 400', async () => {
      await post('/people/search', { status: 'HEPSI' }).expect(400);
      await post('/people/search', { page: 0 }).expect(400);
    });
  });

  describe('kişi sayfası', () => {
    it('yolculuğu gösterir; mesaj, not, puan, kişilik ve açık e-posta içermez', async () => {
      await openConversation();
      const waiting = await get(`/people/${menti.id}`).expect(200);
      expect(waiting.body).toMatchObject({
        step: 'WAITING_REPLY',
        waitingDays: 5,
        journey: { role: 'MENTI', personalityDone: true, waitingFor: { mentorName: mentor.fullName, remindersSent: 0 } },
        conversations: [{ otherName: mentor.fullName, messageCount: 1, state: 'WAITING' }],
        reminder: { to: 'MENTOR', name: mentor.fullName },
      });

      await holdMeeting(menti.id, 1);
      const res = await get(`/people/${menti.id}`).expect(200);
      expect(res.body).toMatchObject({
        id: menti.id, step: 'MET', meetingsHeld: 1, reminder: null,
        journey: { waitingFor: null }, conversations: [{ state: 'ANSWERED' }],
      });
      const raw = JSON.stringify([waiting.body, res.body]);
      for (const secret of [SECRET_MESSAGE, SECRET_NOTE, menti.email, 'discType', 'bigFive', 'overallRating', 'openNote', 'password']) {
        expect(raw).not.toContain(secret);
      }
      expect(await audits('VIEW_PERSON')).toHaveLength(2);
    });

    it('e-posta düğmeyle açılır, iz kaydı kişiyi gösterir ama adresi yazmaz', async () => {
      const res = await post(`/people/${menti.id}/reveal-email`).expect(200);
      expect(res.body).toEqual({ email: menti.email });
      expect(res.headers['cache-control']).toBe('no-store');
      const logs = await audits('REVEAL_PERSON_EMAIL');
      expect(logs).toHaveLength(1);
      expect(logs[0]?.meta).toMatchObject({ targetId: menti.id });
      expect(JSON.stringify(logs)).not.toContain(menti.email);
    });
  });

  describe('askı', () => {
    it('oturumları kapatır, girişi engeller; geri açınca giriş çalışır', async () => {
      await testPrisma.refreshToken.create({ data: { token: 'rt-test', userId: menti.id, expiresAt: new Date(Date.now() + DAY_MS) } });
      const login = () => http.post('/api/auth/login').set(tenantHeaders(tenant.id))
        .send({ email: menti.email, password: menti.rawPassword, tenantId: tenant.id });

      await post(`/people/${menti.id}/suspend`).expect(200, { ok: true, isActive: false });
      expect(await testPrisma.refreshToken.count({ where: { userId: menti.id } })).toBe(0);
      expect((await login()).status).toBeGreaterThanOrEqual(400);
      expect((await post(`/people/${menti.id}/suspend`).expect(409)).body.error).toBe('DURUM_AYNI');

      await post(`/people/${menti.id}/reactivate`).expect(200, { ok: true, isActive: true });
      expect((await login()).status).toBe(200);
      expect(await audits('SUSPEND_PERSON')).toHaveLength(1);
      expect(await audits('REACTIVATE_PERSON')).toHaveLength(1);
    });

    it('herhangi bir kurumun son yöneticisi askıya alınamaz', async () => {
      await createAdminUser(tenant.id);
      await testPrisma.tenantMembership.create({ data: { userId: admin.id, tenantId: other.id, role: 'ADMIN' } });
      expect((await post(`/people/${admin.id}/suspend`).expect(400)).body.error).toBe('SON_ADMIN');
      expect((await testPrisma.user.findUniqueOrThrow({ where: { id: admin.id } })).isActive).toBe(true);
    });

    it('reddedilmiş başvuru bu yoldan etkinleştirilemez', async () => {
      await testPrisma.user.update({ where: { id: menti.id }, data: { approvalStatus: 'REJECTED', isActive: false } });
      expect((await post(`/people/${menti.id}/reactivate`).expect(409)).body.error).toBe('KULLANICI_REDDEDILDI');
    });
  });

  it('kapanmış hesap listede çıkmaz, açılmaz ve etkinleştirilemez', async () => {
    await anonymizeUser(menti.id, tenant.id);
    expect((await post('/people/search').expect(200)).body.items.map((i: { id: string }) => i.id)).not.toContain(menti.id);
    await get(`/people/${menti.id}`).expect(404);
    await post(`/people/${menti.id}/reactivate`).expect(404);
  });

  it('iz kaydı yazılamazsa e-posta açılmaz', async () => {
    const create = vi.spyOn(prisma.systemLog, 'create').mockRejectedValue(new Error('kayıt yazılamadı'));
    const res = await post(`/people/${menti.id}/reveal-email`);
    create.mockRestore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(menti.email);
  });

  describe('hatırlatma', () => {
    it('yanıt bekleyen mentide e-posta MENTÖRE gider; aynı gün ikincisi 429', async () => {
      const conversation = await openConversation();
      await post(`/people/${menti.id}/remind`).expect(200);
      expect(mail.mentorReply).toHaveBeenCalledWith(expect.objectContaining({
        toEmail: mentor.email, reminderNo: 1, conversationId: conversation.id,
      }));
      expect(mail.nudge).not.toHaveBeenCalled();
      // Günlük otomatik hatırlatma aynı aşamayı yeniden göndermesin.
      expect((await testPrisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } })).mentorReminder1SentAt).not.toBeNull();
      await post(`/people/${menti.id}/remind`).expect(429);
      expect(mail.mentorReply).toHaveBeenCalledTimes(1);
    });

    it('bekleyen görüşme talebinde görüşme hatırlatması gider', async () => {
      const startsAt = new Date(Date.now() + 5 * DAY_MS);
      await testPrisma.meeting.create({
        data: { tenantId: tenant.id, mentorUserId: mentor.id, mentiUserId: menti.id, startsAt, endsAt: startsAt, createdAt: daysAgo(8) },
      });
      await post(`/people/${menti.id}/remind`).expect(200);
      expect(mail.pendingMeeting).toHaveBeenCalledWith(expect.objectContaining({ toEmail: mentor.email, reminderNo: 2 }));
    });

    it('yanıt borcu olan mentörün kendisine de yanıt hatırlatması gider, genel davet değil', async () => {
      await openConversation();
      await post(`/people/${mentor.id}/remind`).expect(200);
      expect(mail.mentorReply).toHaveBeenCalledTimes(1);
      expect(mail.nudge).not.toHaveBeenCalled();
      expect((await get(`/people/${mentor.id}`)).body.reminder).toEqual({ to: 'SELF', name: mentor.fullName });
    });

    it('talep göndermeyen mentinin kendisine gider', async () => {
      await post(`/people/${menti.id}/remind`).expect(200);
      expect(mail.nudge).toHaveBeenCalledTimes(1);
      expect(mail.mentorReply).not.toHaveBeenCalled();
    });

    it('gönderilemezse 502 ve günlük hak harcanmaz', async () => {
      mail.nudge.mockResolvedValueOnce(false);
      expect((await post(`/people/${menti.id}/remind`).expect(502)).body.error).toBe('EPOSTA_GONDERILEMEDI');
      await post(`/people/${menti.id}/remind`).expect(200);
    });

    it('gereksizse (yönetici) 409', async () => {
      expect((await post(`/people/${admin.id}/remind`).expect(409)).body.error).toBe('HATIRLATMA_GEREKSIZ');
    });
  });

  it('şikayette taraflar düğmeyle açılır ve iz bırakır', async () => {
    const report = await testPrisma.userReport.create({
      data: { tenantId: tenant.id, reporterUserId: menti.id, targetUserId: mentor.id, reason: 'OTHER' },
    });
    const res = await post(`/user-reports/${report.id}/reveal`).expect(200);
    expect(res.body).toEqual({
      reporter: { id: menti.id, fullName: 'Örnek IŞIKLI' },
      target: { id: mentor.id, fullName: mentor.fullName },
    });
    expect((await audits('REVEAL_REPORT_PARTIES'))[0]?.meta).toMatchObject({ targetId: report.id });
  });

  it('karşılaştırma: huni ve kurum sayıları; az kişide puan gizli', async () => {
    await holdMeeting(menti.id, 1);
    await openConversation();
    const { body } = await get('/comparison').expect(200);
    const row = body.tenants.find((t: { tenantId: string }) => t.tenantId === tenant.id);
    expect(row).toMatchObject({
      name: 'Birinci Kurum', mentors: 1, mentis: 1, mentisMet: 1, meetingsHeld: 1,
      satisfaction: { average: null, responses: 0, suppressed: true },
    });
    expect(body.funnel).toEqual({ registered: 1, personalityDone: 1, requested: 1, met: 1, evaluated: 1 });
    expect(JSON.stringify(body)).not.toContain(menti.id);
  });

  it('son hareketler: içerik ve puan taşımaz', async () => {
    await openConversation();
    await holdMeeting(menti.id, 1);
    const { body } = await get('/activity').expect(200);
    const kinds = body.items.map((i: { kind: string }) => i.kind);
    expect(kinds).toEqual(expect.arrayContaining(['TENANT_CREATED', 'JOINED', 'WROTE_TO_MENTOR', 'MET', 'EVALUATED']));
    const raw = JSON.stringify(body);
    for (const secret of [SECRET_MESSAGE, SECRET_NOTE, 'overallRating', menti.email]) expect(raw).not.toContain(secret);
  });
});
