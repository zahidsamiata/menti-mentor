/**
 * Zaman yolculuğu senaryo testi bulguları (QA-TT, 2026-12-21):
 *  - TT-04 eşleşme (Match) kapanışı: son sayılan görüşme iptal / "yapılmadı" → DISSOLVED; yeni onay → ACTIVE;
 *    hesap kapanışı → DISSOLVED; EARLY_EXIT yeniden açılmaz.
 *  - TT-02 mentörün "gerçekleşmedi" işareti, taraflardan biri değerlendirdiyse 409; iptal görüşmeye check-in 409.
 *  - TT-08 haftalık sınır İstanbul takvim haftası (Pazartesi–Pazar).
 *  - TT-12 bekleyen talepte `weeklyLimitReached` bayrağı.
 *  - TT-03 hesap kapanışında karşı tarafa iptal e-postası.
 *  - TT-03b bekleyen görüşme talebi hatırlatması + yönetici paneli `meetingItems`.
 *  - TT-05 kapanan hesap yönetici havuz listesinde sayılmaz.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { calendarWeekBounds } from '../src/services/weekBucket.js';
import type { User } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  cancelled: vi.fn(async (_args: { toEmail: string; cancelledByName: string }) => true),
  pendingReminder: vi.fn(async (_args: { toEmail: string; reminderNo: 1 | 2 }) => true),
  escalation: vi.fn(async (_args: { toEmail: string; requestKind?: string }) => true),
}));

vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendMeetingCancelledEmail: mocks.cancelled,
  sendPendingMeetingReminderEmail: mocks.pendingReminder,
  sendMentorNoResponseEscalationEmail: mocks.escalation,
}));

const { anonymizeUser, CLOSED_ACCOUNT_CANCELLER_LABEL } = await import('../src/services/gdprService.js');
const { runPendingMeetingRequestReminderCron } = await import('../src/services/mentorResponseReminder.js');

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const LINK = { locationUrl: 'https://meet.google.com/abc-defg-hij' };

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

describe('QA-TT senaryo bulguları', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;

  async function meeting(status: 'PENDING' | 'COMPLETED' | 'SCHEDULED', startsAt: Date, extra: { mentiId?: string; createdAt?: Date } = {}) {
    return testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: extra.mentiId ?? menti.id, status, format: 'ONLINE',
        startsAt, endsAt: new Date(startsAt.getTime() + HOUR),
        ...(extra.createdAt ? { createdAt: extra.createdAt } : {}),
      },
    });
  }
  const future = (h: number) => new Date(Date.now() + h * HOUR);
  const approve = (id: string) =>
    http.post(`/api/meetings/${id}/approve`).set(tenantHeaders(tenantId, tokenFor(mentor))).send(LINK);
  const cancelAs = (u: typeof mentor | typeof menti, id: string) =>
    http.post(`/api/meetings/${id}/cancel`).set(tenantHeaders(tenantId, tokenFor(u))).send({});
  const matchStatus = async () => (await testPrisma.match.findFirstOrThrow()).status;

  beforeEach(async () => {
    await cleanDb();
    mocks.cancelled.mockReset().mockResolvedValue(true);
    mocks.pendingReminder.mockReset().mockResolvedValue(true);
    mocks.escalation.mockReset().mockResolvedValue(true);
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
  });

  // ─── TT-04 ─────────────────────────────────────────────────────────────────
  describe('TT-04 eşleşme kapanışı', () => {
    it('tek görüşme iptal → DISSOLVED; yeni onay → yeniden ACTIVE (tek kayıt)', async () => {
      const a = await meeting('PENDING', future(48));
      await approve(a.id).expect(200);
      expect(await matchStatus()).toBe('ACTIVE');

      await cancelAs(menti, a.id).expect(200);
      expect(await matchStatus()).toBe('DISSOLVED');

      const b = await meeting('PENDING', future(72));
      await approve(b.id).expect(200);
      expect(await testPrisma.match.count()).toBe(1);
      expect(await matchStatus()).toBe('ACTIVE');
    });

    it('başka sayılan görüşme varken iptal eşleşmeyi kapatmaz', async () => {
      const a = await meeting('PENDING', future(48));
      const b = await meeting('PENDING', future(200));
      await approve(a.id).expect(200);
      await approve(b.id).expect(200);
      await cancelAs(mentor, a.id).expect(200);
      expect(await matchStatus()).toBe('ACTIVE');
    });

    it('yapılmış (COMPLETED) geçmiş görüşme varsa ileri görüşmenin iptali eşleşmeyi kapatmaz', async () => {
      await meeting('COMPLETED', new Date(Date.now() - 5 * DAY));
      const a = await meeting('PENDING', future(48));
      await approve(a.id).expect(200);
      await cancelAs(menti, a.id).expect(200);
      expect(await matchStatus()).toBe('ACTIVE');
    });

    it('tek görüşme "yapılmadı" bildirilince eşleşme DISSOLVED', async () => {
      const a = await meeting('PENDING', future(48));
      await approve(a.id).expect(200);
      await testPrisma.meeting.update({
        where: { id: a.id },
        data:  { status: 'COMPLETED', startsAt: new Date(Date.now() - 3 * HOUR), endsAt: new Date(Date.now() - 2 * HOUR) },
      });
      await http.post(`/api/meetings/${a.id}/not-held`).set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
      expect(await matchStatus()).toBe('DISSOLVED');
    });

    it('hesap kapanışı → eşleşme DISSOLVED; geçmiş görüşme "yapılmadı" sonrası da yeniden açılmaz', async () => {
      const past = await meeting('COMPLETED', new Date(Date.now() - 2 * DAY));
      await meeting('COMPLETED', new Date(Date.now() - 3 * DAY));
      const a = await meeting('PENDING', future(48));
      await approve(a.id).expect(200);
      await anonymizeUser(menti.id, tenantId);
      expect(await matchStatus()).toBe('DISSOLVED');

      await http.post(`/api/meetings/${past.id}/not-held`).set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
      expect(await matchStatus()).toBe('DISSOLVED');
    });

    it('EARLY_EXIT eşleşme yeni onayla yeniden AÇILMAZ', async () => {
      const a = await meeting('PENDING', future(48));
      await approve(a.id).expect(200);
      await testPrisma.match.updateMany({ data: { status: 'EARLY_EXIT' } });
      const b = await meeting('PENDING', future(72));
      await approve(b.id).expect(200);
      expect(await matchStatus()).toBe('EARLY_EXIT');
    });
  });

  // ─── TT-02 ─────────────────────────────────────────────────────────────────
  describe('TT-02 gerçekleşmedi işareti ↔ check-in', () => {
    async function completed() {
      return meeting('COMPLETED', new Date(Date.now() - 3 * HOUR));
    }
    const markNotHappened = (id: string) =>
      http.post(`/api/meetings/${id}/mark-not-happened`).set(tenantHeaders(tenantId, tokenFor(mentor))).send({});

    it('menti olumlu check-in yaptıysa mentör "gerçekleşmedi" diyemez (409), durum değişmez', async () => {
      const m = await completed();
      await http.post(`/api/meetings/${m.id}/check-in`).set(tenantHeaders(tenantId, tokenFor(menti)))
        .send({ overallRating: 4, progressRating: 5, continueIntent: 'EVET' }).expect(201);
      const res = await markNotHappened(m.id).expect(409);
      expect(res.body.error).toBe('ZATEN_DEGERLENDIRILDI');
      expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('COMPLETED');
    });

    it('kimse değerlendirmediyse işaretlenir (200 → CANCELLED)', async () => {
      const m = await completed();
      await markNotHappened(m.id).expect(200);
      expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('CANCELLED');
    });

    it('iptal edilmiş / yapılmadı görüşmeye check-in reddedilir (409)', async () => {
      const m = await completed();
      await markNotHappened(m.id).expect(200);
      await http.post(`/api/meetings/${m.id}/check-in`).set(tenantHeaders(tenantId, tokenFor(menti)))
        .send({ overallRating: 4, progressRating: 5, continueIntent: 'EVET' }).expect(409);
      expect(await testPrisma.meetingCheckIn.count()).toBe(0);
    });
  });

  // ─── TT-08 / TT-12 ─────────────────────────────────────────────────────────
  describe('TT-08 haftalık sınır = İstanbul takvim haftası', () => {
    // İki hafta sonrasının Pazartesi 00:00'ı (İstanbul) — gelecek, onaylanabilir.
    const monday = () => calendarWeekBounds(new Date(Date.now() + 14 * DAY)).start;
    const at = (dayOffset: number, hourIst: number) => new Date(monday().getTime() + dayOffset * DAY + hourIst * HOUR);

    it('Salı–Cuma aynı hafta: limit 2 → 3. onay 409 (eski UTC-Perşembe kovası 4\'üne izin veriyordu)', async () => {
      const tue = await meeting('PENDING', at(1, 10));
      const wed = await meeting('PENDING', at(2, 10));
      const thu = await meeting('PENDING', at(3, 10));
      await approve(tue.id).expect(200);
      await approve(wed.id).expect(200);
      const res = await approve(thu.id).expect(409);
      expect(res.body.error).toMatch(/haftalık|hafta için onaylı görüşme sınırı/);
    });

    it('Pazar gecesi ile Pazartesi ayrı haftalardır', async () => {
      const sat = await meeting('PENDING', at(5, 12));
      const sun = await meeting('PENDING', at(6, 22));
      const nextMon = await meeting('PENDING', at(7, 1));
      await approve(sat.id).expect(200);
      await approve(sun.id).expect(200);
      await approve(nextMon.id).expect(200);
    });

    it('TT-12: sınırı dolu haftadaki bekleyen talep mentinin listesinde weeklyLimitReached=true', async () => {
      const a = await meeting('PENDING', at(1, 10));
      const b = await meeting('PENDING', at(2, 10));
      const waiting = await meeting('PENDING', at(4, 10));
      const otherWeek = await meeting('PENDING', at(8, 10));
      await approve(a.id).expect(200);
      await approve(b.id).expect(200);
      const list = await http.get('/api/meetings').set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
      const flag = (id: string) => list.body.items.find((m: { id: string }) => m.id === id)?.weeklyLimitReached;
      expect(flag(waiting.id)).toBe(true);
      expect(flag(otherWeek.id)).toBe(false);
      expect(flag(a.id)).toBe(false);
    });
  });

  // ─── TT-03 ─────────────────────────────────────────────────────────────────
  it('TT-03: hesap kapanınca iptal edilen ileri görüşmenin karşı tarafına iptal e-postası gider', async () => {
    const a = await meeting('PENDING', future(48));
    await approve(a.id).expect(200);
    await anonymizeUser(menti.id, tenantId);
    await vi.waitFor(() => expect(mocks.cancelled).toHaveBeenCalledTimes(1));
    expect(mocks.cancelled.mock.calls[0]![0]).toMatchObject({
      toEmail: mentor.email, cancelledByName: CLOSED_ACCOUNT_CANCELLER_LABEL,
    });
  });

  // ─── TT-03b ────────────────────────────────────────────────────────────────
  describe('TT-03b bekleyen görüşme talebi hatırlatması', () => {
    it('3. ve 7. gün mentöre hatırlatma, 10. gün yöneticiye; pencere dışı gönderilmez', async () => {
      const admin = await createAdminUser(tenantId);
      const now = new Date();
      const ago = (d: number) => new Date(now.getTime() - d * DAY);
      await meeting('PENDING', future(24 * 20), { createdAt: ago(3.2) });
      await meeting('PENDING', future(24 * 20), { createdAt: ago(7.5), mentiId: (await createMenti(tenantId)).id });
      await meeting('PENDING', future(24 * 20), { createdAt: ago(10.1), mentiId: (await createMenti(tenantId)).id });
      await meeting('PENDING', future(24 * 20), { createdAt: ago(5), mentiId: (await createMenti(tenantId)).id });
      await meeting('PENDING', new Date(now.getTime() - HOUR), { createdAt: ago(3.5), mentiId: (await createMenti(tenantId)).id });

      const r = await runPendingMeetingRequestReminderCron(now);
      expect(r).toEqual({ reminder1: 1, reminder2: 1, escalated: 1, failed: 0 });
      expect(mocks.pendingReminder.mock.calls.map((c) => c[0].reminderNo).sort()).toEqual([1, 2]);
      expect(mocks.escalation).toHaveBeenCalledWith(expect.objectContaining({ toEmail: admin.email, requestKind: 'meeting' }));
    });

    it('yönetici paneli: 10+ gündür bekleyen görüşme talebi meetingItems içinde; menti kimliği dönmez', async () => {
      const admin = await createAdminUser(tenantId);
      const m = await meeting('PENDING', future(24 * 5), { createdAt: new Date(Date.now() - 11 * DAY) });
      await meeting('PENDING', future(24 * 5), { createdAt: new Date(Date.now() - 2 * DAY), mentiId: (await createMenti(tenantId)).id });
      const res = await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
      expect(res.body.items).toEqual([]);
      expect(res.body.meetingItems).toHaveLength(1);
      expect(res.body.meetingItems[0]).toMatchObject({ meetingId: m.id, daysWaiting: 11, mentor: { id: mentor.id } });
      expect(JSON.stringify(res.body)).not.toContain(menti.id);

      const otherTenant = await createTenant();
      const otherAdmin = await createAdminUser(otherTenant.id);
      const other = await http.get('/api/admin/stale-requests').set(tenantHeaders(otherTenant.id, tokenFor(otherAdmin))).expect(200);
      expect(other.body.meetingItems).toEqual([]);
    });
  });

  // ─── TT-05 ─────────────────────────────────────────────────────────────────
  it('TT-05: kapanan hesap yönetici menti havuzunda listelenmez/sayılmaz', async () => {
    const admin = await createAdminUser(tenantId);
    await createMenti(tenantId);
    const before = await http.get('/api/admin/users?role=MENTI').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(before.body.total).toBe(2);
    await anonymizeUser(menti.id, tenantId);
    const after = await http.get('/api/admin/users?role=MENTI').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(after.body.total).toBe(1);
    expect(JSON.stringify(after.body)).not.toContain(menti.id);
  });
});
