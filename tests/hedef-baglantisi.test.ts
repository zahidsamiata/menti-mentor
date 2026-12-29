/**
 * Hedefin (mentörlük anlaşması) zincire bağlanması: görüşme, değerlendirme, bildirim ve yönetici ekranı.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgreementStatus, CheckInStepResult, MeetingFrequency, MeetingStatus, User } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createAdminUser, createMenti, createMentor, createTenant } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';

const { sendAgreementEmail } = vi.hoisted(() => ({
  sendAgreementEmail: vi.fn(async (_args: { event: string; toEmail: string; recipientName: string; otherName: string }) => true),
}));
vi.mock('../src/services/emailService.js', async (original) => ({
  ...(await original<typeof import('../src/services/emailService.js')>()),
  sendAgreementEmail,
}));
const { runAgreementRenewalCron } = await import('../src/services/cronScheduler.js');
const { anonymizeUser } = await import('../src/services/gdprService.js');

const DAY = 86_400_000;
const daysFromNow = (d: number) => new Date(Date.now() + d * DAY);

describe('hedefin zincire bağlanması', () => {
  let http: TestAgent;
  let tenantId: string;
  let admin: User;
  let mentor: User;
  let menti: User;

  const h = (u: User) =>
    tenantHeaders(u.tenantId, signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName }));

  const agreement = (over: {
    status?: AgreementStatus; weeks?: number; confirmedDaysAgo?: number | null; frequency?: MeetingFrequency; target?: number;
  } = {}) => {
    const { status = 'ACTIVE', weeks = 12, confirmedDaysAgo = 20, frequency = 'BIWEEKLY', target = 6 } = over;
    const confirmedAt = confirmedDaysAgo === null ? null : daysFromNow(-confirmedDaysAgo);
    return testPrisma.mentorshipAgreement.create({
      data: {
        tenantId, mentorId: mentor.id, mentiId: menti.id, meetingFrequency: frequency, communicationChannel: 'ONLINE',
        durationWeeks: weeks, targetMeetings: target, mentiGoal: 'GIZLI-HEDEF portfolyo hazırlamak', status, privacyAgreed: true,
        mentorConfirmedAt: confirmedAt ?? new Date(), mentiConfirmedAt: confirmedAt,
        expiresAt: new Date((confirmedAt ?? new Date()).getTime() + weeks * 7 * DAY),
      },
    });
  };

  const meeting = async (
    offsetDays: number, status: MeetingStatus,
    ratings: { mentor?: number; menti?: number } = {},
    extra: { matchId?: string; overall?: number; requestMessage?: string } = {},
  ) => {
    const startsAt = daysFromNow(offsetDays);
    const m = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status, startsAt,
        endsAt: new Date(startsAt.getTime() + 3_600_000), matchId: extra.matchId, requestMessage: extra.requestMessage,
      },
    });
    for (const [role, progressRating] of Object.entries(ratings)) {
      await testPrisma.meetingCheckIn.create({
        data: {
          tenantId, meetingId: m.id, userId: role === 'mentor' ? mentor.id : menti.id, role: role === 'mentor' ? 'MENTOR' : 'MENTI',
          overallRating: extra.overall ?? 4, progressRating, continueIntent: 'EVET',
        },
      });
    }
    return m;
  };

  const match = async (ageDays: number) => {
    const profile = async (userId: string) =>
      (await testPrisma.userProfile.upsert({ where: { userId }, create: { userId }, update: {}, select: { id: true } })).id;
    return testPrisma.match.create({
      data: {
        tenantId, status: 'ACTIVE', mentorId: await profile(mentor.id), mentiId: await profile(menti.id),
        predictedScore: 80, sectorScore: 80, characterScore: 80, mentorArchetype: '-', mentiArchetype: '-', createdAt: daysFromNow(-ageDays),
      },
    });
  };

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    admin = await createAdminUser(tenantId);
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    sendAgreementEmail.mockClear();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  describe('ilerleme (GET /api/agreements)', () => {
    const progressFor = async (u: User) =>
      (await http.get('/api/agreements').set(h(u)).expect(200)).body.items[0].progress;

    it('dönem içinde yapıldığı teyitli görüşmeler sayılır; kişi yalnız kendi ilerleme puanlarını görür', async () => {
      await agreement();
      await meeting(-30, 'COMPLETED', { menti: 1, mentor: 1 }); // anlaşmadan önce
      await meeting(-15, 'COMPLETED', { menti: 2, mentor: 5 });
      await meeting(-8, 'COMPLETED', { menti: 4 });
      await meeting(-3, 'COMPLETED');                           // kimse değerlendirmedi → teyitsiz
      await meeting(-2, 'CANCELLED');
      await meeting(5, 'SCHEDULED');

      expect(await progressFor(menti)).toMatchObject({ held: 2, myRatings: [2, 4], hasPendingRequest: false });
      const mentorView = await progressFor(mentor);
      expect(mentorView).toMatchObject({ held: 2, myRatings: [5] });
      expect(mentorView.nextMeetingAt).not.toBeNull();
    });

    it('yenilenen dönemde sayaç baştan başlar, puan geçmişi korunur', async () => {
      const a = await agreement({ weeks: 4, confirmedDaysAgo: 30 });
      await testPrisma.mentorshipAgreement.update({ where: { id: a.id }, data: { expiresAt: daysFromNow(26) } }); // 2 gün önce yenilendi
      await meeting(-15, 'COMPLETED', { menti: 3 });
      await meeting(-1, 'COMPLETED', { menti: 4 });
      expect(await progressFor(menti)).toMatchObject({ held: 1, myRatings: [3, 4], nextMeetingAt: null });
    });

    it('menti kendi adımlarını görür, mentör görmez; anlaşmadan önceki adım sayılmaz', async () => {
      await agreement();
      const step = async (offset: number, nextStep: string | null, stepResult?: CheckInStepResult) => {
        const m = await meeting(offset, 'COMPLETED');
        await testPrisma.meetingCheckIn.create({
          data: { tenantId, meetingId: m.id, userId: menti.id, role: 'MENTI', overallRating: 4, continueIntent: 'EVET', nextStep, stepResult },
        });
      };
      await step(-30, 'GIZLI eski', 'YAPTIM');
      await step(-15, 'GIZLI bir');
      await step(-8, 'GIZLI iki', 'YAPTIM');
      await step(-3, 'GIZLI üç', 'YAPAMADIM');

      expect(await progressFor(menti)).toMatchObject({ myRatings: [], mySteps: { current: 'GIZLI üç', reviewed: 2, done: 1 } });
      const mentorView = await http.get('/api/agreements').set(h(mentor)).expect(200);
      expect(mentorView.body.items[0].progress.mySteps).toBeNull();
      expect(JSON.stringify(mentorView.body)).not.toContain('GIZLI üç');
    });

    it('taslakta ilerleme yok; mentör taslak hazırlarken mentinin talep mesajını görür, menti görmez', async () => {
      await meeting(3, 'SCHEDULED', {}, { requestMessage: 'Kariyer değiştirmek istiyorum' });
      const before = await http.get('/api/agreements').set(h(mentor)).expect(200);
      expect(before.body.draftableMentees).toEqual([
        { id: menti.id, fullName: menti.fullName, requestMessage: 'Kariyer değiştirmek istiyorum' },
      ]);
      await agreement({ status: 'DRAFT', confirmedDaysAgo: null });
      expect(await progressFor(menti)).toBeNull();
    });

    it('karşı taraf askıda, kurumdan ayrılmış ya da engelliyse yeni görüşme önerilmez', async () => {
      await agreement();
      expect((await progressFor(menti)).canMeet).toBe(true);

      await testPrisma.user.update({ where: { id: mentor.id }, data: { isActive: false } });
      expect((await progressFor(menti)).canMeet).toBe(false);
      await testPrisma.user.update({ where: { id: mentor.id }, data: { isActive: true } });

      const membership = { userId_tenantId: { userId: mentor.id, tenantId } };
      await testPrisma.tenantMembership.update({ where: membership, data: { isActive: false } });
      expect((await progressFor(menti)).canMeet).toBe(false);
      await testPrisma.tenantMembership.update({ where: membership, data: { isActive: true } });

      await testPrisma.tenant.update({
        where: { id: tenantId },
        data: { blockedPairs: [{ fromUserId: menti.id, toUserId: mentor.id, blockedAt: new Date().toISOString(), blockedBy: admin.id }] },
      });
      expect((await progressFor(menti)).canMeet).toBe(false);
    });

    it('başka mentörle yapılan görüşme bu hedefe sayılmaz', async () => {
      await agreement();
      const other = await createMentor(tenantId);
      const m = await meeting(-5, 'COMPLETED', { menti: 5 });
      await testPrisma.meeting.update({ where: { id: m.id }, data: { mentorUserId: other.id } });
      expect(await progressFor(menti)).toMatchObject({ held: 0, myRatings: [] });
    });
  });

  describe('haber verme', () => {
    const kinds = async (u: User) =>
      (await http.get('/api/notifications').set(h(u)).expect(200)).body.items.map((i: { kind: string }) => i.kind);
    const sent = () => sendAgreementEmail.mock.calls.map(([a]) => `${a.event}:${a.toEmail}`).sort();

    it('menti onaylayınca mentöre zil ve e-posta', async () => {
      const a = await agreement({ status: 'DRAFT', confirmedDaysAgo: null });
      await http.post(`/api/agreements/${a.id}/confirm`).set(h(menti)).expect(200);
      expect(await kinds(mentor)).toEqual(['agreement_confirmed']);
      expect(await kinds(menti)).toEqual([]);
      await vi.waitFor(() => expect(sent()).toEqual([`CONFIRMED:${mentor.email}`]));
    });

    it('taslak mentiye, ret mentöre, bitiş karşı tarafa e-postayla gider; mentörün geri çekmesi e-posta üretmez', async () => {
      await meeting(3, 'SCHEDULED');
      const body = {
        mentorId: mentor.id, mentiId: menti.id, meetingFrequency: 'WEEKLY', communicationChannel: 'ONLINE',
        durationWeeks: 4, targetMeetings: 4, mentiGoal: 'Portfolyo hazırlamak', privacyAgreed: true,
      };
      const created = await http.post('/api/agreements').set(h(mentor)).send(body).expect(201);
      await vi.waitFor(() => expect(sent()).toEqual([`DRAFT:${menti.email}`]));
      await http.post(`/api/agreements/${created.body.id}/end`).set(h(menti)).expect(200);
      await vi.waitFor(() => expect(sent()).toContain(`DECLINED:${mentor.email}`));

      sendAgreementEmail.mockClear();
      const draft = await agreement({ status: 'DRAFT', confirmedDaysAgo: null });
      await http.post(`/api/agreements/${draft.id}/end`).set(h(mentor)).expect(200);
      const active = await agreement();
      await http.post(`/api/agreements/${active.id}/end`).set(h(mentor)).expect(200);
      await vi.waitFor(() => expect(sent()).toEqual([`ENDED:${menti.email}`]));
    });

    it('bitmesine 7 gün kalınca iki taraf da zil ve e-posta alır; yenileyince karşı tarafa haber gider', async () => {
      const a = await agreement({ weeks: 4, confirmedDaysAgo: 24 });
      expect(await runAgreementRenewalCron()).toEqual({ prompted: 1 });
      expect(sent()).toEqual([`RENEWAL_DUE:${mentor.email}`, `RENEWAL_DUE:${menti.email}`].sort());
      expect(await kinds(mentor)).toContain('agreement_renewal');
      expect(await kinds(menti)).toContain('agreement_renewal');
      expect(await runAgreementRenewalCron()).toEqual({ prompted: 0 });

      sendAgreementEmail.mockClear();
      await http.post(`/api/agreements/${a.id}/renew`).set(h(menti)).expect(200);
      await vi.waitFor(() => expect(sent()).toEqual([`RENEWED:${mentor.email}`]));
      expect(await kinds(mentor)).not.toContain('agreement_renewal');
    });

    it('1 haftalık anlaşma onaylandığı gün "bitmek üzere" olmaz, son yarısında olur', async () => {
      const a = await agreement({ weeks: 1, confirmedDaysAgo: 0 });
      expect(await runAgreementRenewalCron()).toEqual({ prompted: 0 });
      await testPrisma.mentorshipAgreement.update({ where: { id: a.id }, data: { expiresAt: daysFromNow(3) } });
      expect(await runAgreementRenewalCron()).toEqual({ prompted: 1 });
    });

    it('mentör hesabını kapatınca anlaşma da kapanır, menti haber alır; taslak sessizce kapanır', async () => {
      await agreement();
      await agreement({ status: 'DRAFT', confirmedDaysAgo: null });
      await anonymizeUser(mentor.id, tenantId);

      expect(await testPrisma.mentorshipAgreement.count({ where: { status: { not: 'ENDED' } } })).toBe(0);
      expect((await http.get('/api/agreements').set(h(menti)).expect(200)).body.items).toEqual([]);
      await vi.waitFor(() => expect(sendAgreementEmail).toHaveBeenCalledTimes(1));
      expect(sendAgreementEmail.mock.calls[0]![0]).toMatchObject({ event: 'CLOSED', toEmail: menti.email });
    });

    it('taraflardan biri askıdaysa yenileme sorulmaz; hedef metni bildirimde yer almaz', async () => {
      await agreement({ weeks: 4, confirmedDaysAgo: 24 });
      await testPrisma.user.update({ where: { id: menti.id }, data: { isActive: false } });
      await runAgreementRenewalCron();
      expect(sent()).toEqual([]);
      await testPrisma.user.update({ where: { id: menti.id }, data: { isActive: true } });
      await runAgreementRenewalCron();
      expect(sent()).toHaveLength(2);
      const feed = await http.get('/api/notifications').set(h(mentor)).expect(200);
      expect(JSON.stringify(feed.body) + JSON.stringify(sendAgreementEmail.mock.calls)).not.toContain('GIZLI-HEDEF');
    });
  });

  describe('yönetici', () => {
    const get = async (path: string) => (await http.get(path).set(h(admin)).expect(200)).body;

    it('pilot takibi hedefi yalnız var/yok olarak gösterir', async () => {
      await agreement({ status: 'DRAFT', confirmedDaysAgo: null });
      expect((await get('/api/admin/pilot-tracking')).funnel.goalAgreed).toBe(0);
      await testPrisma.mentorshipAgreement.updateMany({ data: { status: 'ACTIVE', mentiConfirmedAt: new Date() } });
      const body = await get('/api/admin/pilot-tracking');
      expect(body.funnel.goalAgreed).toBe(2);
      expect(body.members.every((m: { goalAgreed: boolean }) => m.goalAgreed)).toBe(true);
      expect(JSON.stringify(body)).not.toContain('GIZLI-HEDEF');
    });

    it('hareketsiz eşleşme kararlaştırılan sıklığa göre belirlenir', async () => {
      const mt = await match(60);
      await meeting(-20, 'COMPLETED', { menti: 4 }, { matchId: mt.id });
      const count = async () => (await get('/api/admin/health-metrics')).deadMatches.count;
      expect(await count()).toBe(1); // anlaşma yok → 14 gün
      const a = await agreement({ frequency: 'MONTHLY', confirmedDaysAgo: 40 });
      expect(await count()).toBe(0);
      await testPrisma.mentorshipAgreement.update({ where: { id: a.id }, data: { meetingFrequency: 'WEEKLY' } });
      expect(await count()).toBe(1);
    });

    it('kötü giden eşleşme nedeniyle listelenir; iyi giden ve başka kurumunki listelenmez', async () => {
      const mt = await match(10);
      const m = await meeting(-3, 'COMPLETED', { menti: 1 }, { matchId: mt.id, overall: 1 });
      const body = await get('/api/admin/health-metrics');
      expect(body.riskyMatches.count).toBe(1);
      expect(body.riskyMatches.items[0]).toMatchObject({ matchId: mt.id, mentiName: menti.fullName, mentorName: mentor.fullName });
      expect(body.riskyMatches.items[0].reasons.length).toBeGreaterThan(0);

      const outsider = await createAdminUser((await createTenant()).id);
      const other = await http.get('/api/admin/health-metrics').set(h(outsider)).expect(200);
      expect(other.body.riskyMatches.count).toBe(0);

      await testPrisma.meetingCheckIn.updateMany({ where: { meetingId: m.id }, data: { overallRating: 5 } });
      expect((await get('/api/admin/health-metrics')).riskyMatches.count).toBe(0);
    });
  });
});
