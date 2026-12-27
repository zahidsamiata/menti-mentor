/**
 * PN-10 — 3. ay görüşme değerlendirmesindeki tek tavsiye sorusu (0-10).
 *
 * Kural: soru, çiftin ilk tamamlanan görüşmesinden ≥ 90 gün sonraki görüşmede, kişiye kurum başına
 * bir kez sorulur. Puanı yönetici kişi kişi görmez; KPI'da en az 3 yanıtla ortalama görünür.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { User } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser, createRecommendation } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { isThirdMonthMeeting } from '../src/services/recommendationScore.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ANSWERS = { overallRating: 5, progressRating: 4, continueIntent: 'EVET' };

type TestUser = Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>;

describe('PN-10: tavsiye sorusu', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: TestUser;
  let menti: TestUser;
  let admin: TestUser;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    admin = await createAdminUser(tenantId);
  });

  const headers = (u: TestUser) =>
    tenantHeaders(u.tenantId, signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName }));

  async function meetingDaysAgo(days: number, overrides: { mentorUserId?: string; status?: 'COMPLETED' | 'CANCELLED' } = {}) {
    const startsAt = new Date(Date.now() - days * DAY_MS);
    const meeting = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'COMPLETED', format: 'ONLINE',
        startsAt, endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000), ...overrides,
      },
    });
    return meeting.id;
  }

  const asks = async (u: TestUser, meetingId: string) =>
    (await http.get(`/api/meetings/${meetingId}/check-ins`).set(headers(u)).expect(200)).body.askRecommendation;

  const submit = (u: TestUser, meetingId: string, extra: object = {}) =>
    http.post(`/api/meetings/${meetingId}/check-in`).set(headers(u)).send({ ...ANSWERS, ...extra });

  it('90 gün sınırı dahildir', () => {
    const first = new Date('2026-01-01T10:00:00Z');
    expect(isThirdMonthMeeting(first, new Date(first.getTime() + 90 * DAY_MS))).toBe(true);
    expect(isThirdMonthMeeting(first, new Date(first.getTime() + 90 * DAY_MS - 1))).toBe(false);
  });

  it('erken görüşmede sorulmaz, 3. aydaki görüşmede iki tarafa da sorulur, yöneticiye sorulmaz', async () => {
    const first = await meetingDaysAgo(100);
    const early = await meetingDaysAgo(50);
    const third = await meetingDaysAgo(1);
    expect(await asks(menti, first)).toBe(false);
    expect(await asks(menti, early)).toBe(false);
    expect(await asks(menti, third)).toBe(true);
    expect(await asks(mentor, third)).toBe(true);
    expect(await asks(admin, third)).toBe(false);
  });

  it('iptal edilen eski görüşme başlangıç sayılmaz', async () => {
    await meetingDaysAgo(100, { status: 'CANCELLED' });
    expect(await asks(menti, await meetingDaysAgo(1))).toBe(false);
  });

  it('puan kaydedilir; 0 geçerlidir; kişiye başka mentörle de yeniden sorulmaz', async () => {
    await meetingDaysAgo(100);
    const third = await meetingDaysAgo(2);
    expect((await submit(menti, third, { npsScore: 0 }).expect(201)).body.npsScore).toBe(0);

    const otherMentor = await createMentor(tenantId);
    await meetingDaysAgo(95, { mentorUserId: otherMentor.id });
    expect(await asks(menti, await meetingDaysAgo(1, { mentorUserId: otherMentor.id }))).toBe(false);
    expect(await asks(mentor, third)).toBe(true); // karşı tarafın cevabı onun sorusunu kapatmaz
  });

  it('boş bırakılırsa değerlendirme kaydolur ve soru sonraki görüşmede ısrar etmez', async () => {
    await meetingDaysAgo(100);
    expect((await submit(menti, await meetingDaysAgo(3)).expect(201)).body.npsScore).toBeNull();
    expect(await asks(menti, await meetingDaysAgo(1))).toBe(false);
  });

  it('negatif: sorulmayan görüşmede gönderilen puan yok sayılır, değerlendirme kaydolur', async () => {
    const res = await submit(menti, await meetingDaysAgo(1), { npsScore: 9 }).expect(201);
    expect(res.body.overallRating).toBe(5);
    expect(res.body.npsScore).toBeNull();
  });

  it('negatif: 0-10 dışı ya da ondalık puan 400', async () => {
    await meetingDaysAgo(100);
    const third = await meetingDaysAgo(1);
    for (const npsScore of [-1, 11, 7.5]) await submit(menti, third, { npsScore }).expect(400);
  });

  it('gizlilik: yönetici ve karşı taraf puanı görmez, yazan kendi puanını görür', async () => {
    await meetingDaysAgo(100);
    const third = await meetingDaysAgo(1);
    await submit(menti, third, { npsScore: 3 }).expect(201);
    const read = async (u: TestUser) =>
      (await http.get(`/api/meetings/${third}/check-ins`).set(headers(u)).expect(200)).body.items;
    expect((await read(admin))[0]).not.toHaveProperty('npsScore');
    expect(await read(mentor)).toEqual([]);
    expect((await read(menti))[0].npsScore).toBe(3);
  });

  it('KPI ve mentör ortalaması en az 3 yanıtla dolar; başka kurumun puanı karışmaz', async () => {
    const other = await createTenant();
    const otherMentor = await createMentor(other.id);
    await createRecommendation(other.id, otherMentor.id, 0);
    const kpi = async () =>
      (await http.get('/api/admin/kpi').set(headers(admin)).expect(200)).body.stats.feedback.avgNpsByPhase;
    const mentorAvg = async () =>
      (await http.get(`/api/mentors/${mentor.id}/dashboard-metrics`).set(headers(mentor)).expect(200)).body.avgNps;

    expect(await kpi()).toEqual({});
    await createRecommendation(tenantId, mentor.id, 10);
    await createRecommendation(tenantId, mentor.id, 8);
    expect(await kpi()).toEqual({ phase3: { avgNps: null, sampleSize: 0 } });
    expect(await mentorAvg()).toBeNull();
    await createRecommendation(tenantId, mentor.id, 6);
    expect(await kpi()).toEqual({ phase3: { avgNps: 8, sampleSize: 3 } });
    expect(await mentorAvg()).toBe(8);
  });
});
