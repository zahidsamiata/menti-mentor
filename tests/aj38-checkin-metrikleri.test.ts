/**
 * AJ-38 + HATIRLATMA — entegrasyon (izole test DB'si; CI'da koşar).
 *
 * 1. Mentör paneli: menti değerlendirmesi ortalaması check-in'den gelir; 3'ten az değerlendirmede
 *    gizli; mentörün kendi değerlendirmesi ve başka kurumun kayıtları girmez.
 * 2. Yönetici KPI: başarı oranı check-in'lerden (overallRating ≥ 4 payı); 3'ten az → gizli.
 * 3. Değerlendirme hatırlatma cron'u: check-in yapmış taraf e-posta almaz.
 * 4. Yaklaşan görüşme hatırlatması: ~24 saat kala gönderilir, işaret yazılır, ikinci koşu göndermez.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { feedbackReminderMock, upcomingReminderMock } = vi.hoisted(() => ({
  feedbackReminderMock: vi.fn(),
  upcomingReminderMock: vi.fn(),
}));
vi.mock('../src/services/emailService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/emailService.js')>();
  return {
    ...actual,
    sendFeedbackReminderEmail: feedbackReminderMock,
    sendUpcomingMeetingReminderEmail: upcomingReminderMock,
  };
});

import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { runFeedbackReminderCron } from '../src/services/cronScheduler.js';
import { runUpcomingMeetingReminderCron } from '../src/services/meetingReminder.js';
import type { User } from '@prisma/client';

const HOUR = 60 * 60 * 1000;

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

async function completedMeeting(tenantId: string, mentorUserId: string, mentiUserId: string) {
  return testPrisma.meeting.create({
    data: {
      tenantId, mentorUserId, mentiUserId, status: 'COMPLETED',
      startsAt: new Date(Date.now() - 3 * HOUR), endsAt: new Date(Date.now() - 2 * HOUR),
    },
  });
}

async function checkIn(meeting: { id: string; tenantId: string }, userId: string, role: 'MENTOR' | 'MENTI', overallRating: number) {
  await testPrisma.meetingCheckIn.create({
    data: {
      meetingId: meeting.id, tenantId: meeting.tenantId, userId, role,
      overallRating, progressRating: 3, continueIntent: 'EVET',
    },
  });
}

describe('AJ-38: mentör paneli — menti değerlendirmesi (check-in)', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
  });

  async function menteeRates(rating: number) {
    const menti = await createMenti(tenantId);
    const m = await completedMeeting(tenantId, mentor.id, menti.id);
    await checkIn(m, menti.id, 'MENTI', rating);
    return m;
  }

  it('negatif: 2 değerlendirmede ortalama gizli; mentörün kendi puanı sayılmaz', async () => {
    await menteeRates(5);
    const m = await menteeRates(1);
    await checkIn(m, mentor.id, 'MENTOR', 5); // sayılmamalı → hâlâ 2 menti değerlendirmesi

    const res = await http.get(`/api/mentors/${mentor.id}/dashboard-metrics`)
      .set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    expect(res.body.avgMenteeRating).toBeNull();
    expect(res.body.menteeRatingSuppressed).toBe(true);
    expect(res.body.menteeRatingMinSampleSize).toBe(3);
  });

  it('3 değerlendirmede ortalama görünür; başka kurumun kaydı girmez', async () => {
    await menteeRates(5);
    await menteeRates(4);
    await menteeRates(3);

    const otherTenant = (await createTenant()).id;
    const otherMenti = await createMenti(otherTenant);
    const foreign = await completedMeeting(otherTenant, mentor.id, otherMenti.id);
    await checkIn(foreign, otherMenti.id, 'MENTI', 1);

    const res = await http.get(`/api/mentors/${mentor.id}/dashboard-metrics`)
      .set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    expect(res.body.avgMenteeRating).toBe(4);
    expect(res.body.menteeRatingSuppressed).toBe(false);
  });
});

describe('AJ-38: yönetici KPI — başarı oranı (check-in)', () => {
  let http: TestAgent;
  let tenantId: string;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;
  let mentor: Awaited<ReturnType<typeof createMentor>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    admin = await createAdminUser(tenantId);
    mentor = await createMentor(tenantId);
  });

  async function rated(rating: number) {
    const menti = await createMenti(tenantId);
    const m = await completedMeeting(tenantId, mentor.id, menti.id);
    await checkIn(m, menti.id, 'MENTI', rating);
  }

  it('negatif: 3 değerlendirmeden az → başarı oranı gizli', async () => {
    await rated(5);
    await rated(5);
    const res = await http.get('/api/admin/kpi').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(res.body.stats.feedback.successRate).toBeNull();
    expect(res.body.stats.feedback.successRateDetail).toMatchObject({ suppressed: true, positive: 0, total: 0 });
  });

  it('6 değerlendirmeden 3\'ü 4-5 → %50', async () => {
    await rated(5);
    await rated(4);
    await rated(4);
    await rated(3);
    await rated(2);
    await rated(1);
    const res = await http.get('/api/admin/kpi').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(res.body.stats.feedback.successRate).toBe(50);
    expect(res.body.stats.feedback.successRateDetail).toMatchObject({ suppressed: false, positive: 3, total: 6 });
  });

  it('KARAR-132 C: 4 değerlendirmeden 2\'si olumlu → olumlu/olumsuz eşik altında, oran gizli', async () => {
    await rated(5);
    await rated(4);
    await rated(3);
    await rated(1);
    const res = await http.get('/api/admin/kpi').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(res.body.stats.feedback.successRate).toBeNull();
    expect(res.body.stats.feedback.successRateDetail).toMatchObject({ suppressed: true });
  });
});

describe('AJ-38: değerlendirme hatırlatması — check-in yapan taraf atlanır', () => {
  beforeEach(async () => {
    await cleanDb();
    feedbackReminderMock.mockReset();
    feedbackReminderMock.mockResolvedValue(true);
  });

  it('menti check-in yaptıysa yalnız mentöre gider; ikisi de yaptıysa kimseye', async () => {
    const tenantId = (await createTenant()).id;
    const mentor = await createMentor(tenantId);
    const menti = await createMenti(tenantId);
    const m1 = await completedMeeting(tenantId, mentor.id, menti.id);
    await checkIn(m1, menti.id, 'MENTI', 5);
    const m2 = await completedMeeting(tenantId, mentor.id, menti.id);
    await checkIn(m2, menti.id, 'MENTI', 5);
    await checkIn(m2, mentor.id, 'MENTOR', 4);

    await expect(runFeedbackReminderCron()).resolves.toEqual({ sent: 1 });
    expect(feedbackReminderMock).toHaveBeenCalledTimes(1);
    expect(feedbackReminderMock).toHaveBeenCalledWith(expect.objectContaining({ toEmail: mentor.email, meetingId: m1.id }));
    const after = await testPrisma.meeting.findUnique({ where: { id: m2.id } });
    expect(after?.feedbackPrompted).toBe(true);
  });
});

describe('HATIRLATMA: yaklaşan görüşme', () => {
  beforeEach(async () => {
    await cleanDb();
    upcomingReminderMock.mockReset();
  });

  it('~24 saat kala iki tarafa gider, işaret yazılır, ikinci koşu tekrar göndermez', async () => {
    const tenantId = (await createTenant()).id;
    const mentor = await createMentor(tenantId);
    const menti = await createMenti(tenantId);
    const now = new Date();
    const meeting = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'SCHEDULED',
        startsAt: new Date(now.getTime() + 22 * HOUR), endsAt: new Date(now.getTime() + 23 * HOUR),
      },
    });
    upcomingReminderMock.mockResolvedValue(true);

    await expect(runUpcomingMeetingReminderCron(now)).resolves.toEqual({ day: 1, hour: 0 });
    expect(upcomingReminderMock).toHaveBeenCalledTimes(2);
    expect((await testPrisma.meeting.findUnique({ where: { id: meeting.id } }))?.reminder24hSentAt).not.toBeNull();

    await expect(runUpcomingMeetingReminderCron(now)).resolves.toEqual({ day: 0, hour: 0 });
    expect(upcomingReminderMock).toHaveBeenCalledTimes(2);
  });

  it('negatif: e-posta gitmezse işaret boş kalır; bekleyen (PENDING) görüşmeye hiç gitmez', async () => {
    const tenantId = (await createTenant()).id;
    const mentor = await createMentor(tenantId);
    const menti = await createMenti(tenantId);
    const now = new Date();
    const scheduled = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'SCHEDULED',
        startsAt: new Date(now.getTime() + 30 * 60 * 1000), endsAt: new Date(now.getTime() + 90 * 60 * 1000),
      },
    });
    await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'PENDING',
        startsAt: new Date(now.getTime() + 22 * HOUR), endsAt: new Date(now.getTime() + 23 * HOUR),
      },
    });
    upcomingReminderMock.mockResolvedValue(false);

    await expect(runUpcomingMeetingReminderCron(now)).resolves.toEqual({ day: 0, hour: 0 });
    expect(upcomingReminderMock).toHaveBeenCalledTimes(2); // yalnız SCHEDULED görüşmenin iki tarafı
    expect((await testPrisma.meeting.findUnique({ where: { id: scheduled.id } }))?.reminder1hSentAt).toBeNull();
  });
});
