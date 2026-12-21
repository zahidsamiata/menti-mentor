/**
 * PILOT-E — çift randevu önleme + üst çubuk özeti + süresi geçen talep e-postası.
 *
 * 1) POST /api/meetings/book: mentörün ONAYLI görüşmesiyle çakışan talep 409. COKLU (PO 2026-12-20):
 *    başka mentinin bekleyen talebi engel DEĞİL (aynı saate birden fazla talep); aynı mentinin aynı
 *    mentöre mükerrer talebi 409.
 *    İptal edilmiş görüşme çakışma sayılmaz. Mentinin başka mentöre PENDING talebi engel değil.
 * 2) GET /api/meetings/availability: `busy` yalnız zaman aralığı döner (kimlik/durum/id SIZMAZ),
 *    CANCELLED ve başka kurumun görüşmesi girmez.
 * 3) GET /api/meetings/summary: yalnız sayılar; kendi kayıtları; kurum izolasyonu; 401/400.
 * 4) Cron: süresi geçen talep için mentiye e-posta (mock).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  sendMeetingRequestExpiredEmail: vi.fn().mockResolvedValue(true),
}));

vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendMeetingRequestEmail:   vi.fn(async () => true),
  sendMeetingApprovalEmail:  vi.fn(async () => true),
  sendMeetingRejectedEmail:  vi.fn(async () => true),
  sendMeetingCancelledEmail: vi.fn(async () => true),
}));
vi.mock('../src/services/meetingExpiryEmail.js', () => ({
  sendMeetingRequestExpiredEmail: mocks.sendMeetingRequestExpiredEmail,
}));

const { runExpirePendingMeetingsCron } = await import('../src/services/cronScheduler.js');

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

const HOUR = 3600_000;
const FUTURE_DATE = new Date(Date.now() + 30 * 24 * HOUR);
const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;
const VALID_MSG = 'Merhaba, kariyer planlamam hakkında sizinle görüşmek ve fikir almak isterim.';

function atUtc(hh: number, mm = 0): Date {
  const t = new Date(FUTURE_DATE);
  t.setUTCHours(hh, mm, 0, 0);
  return t;
}

describe('PILOT-E — çift randevu / dolu saatler / özet', () => {
  let http: TestAgent;
  let tenantId: string;
  let otherTenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let otherMenti: Awaited<ReturnType<typeof createMenti>>;

  async function meeting(
    status: 'PENDING' | 'SCHEDULED' | 'CANCELLED' | 'COMPLETED',
    startsAt: Date,
    opts: { mentiUserId?: string; mentorUserId?: string; tenant?: string; notes?: string } = {},
  ) {
    return testPrisma.meeting.create({
      data: {
        tenantId:     opts.tenant ?? tenantId,
        mentorUserId: opts.mentorUserId ?? mentor.id,
        mentiUserId:  opts.mentiUserId ?? otherMenti.id,
        status, format: 'ONLINE', notes: opts.notes ?? null,
        startsAt, endsAt: new Date(startsAt.getTime() + HOUR),
      },
    });
  }

  function book(startsAt: Date) {
    return http
      .post('/api/meetings/book')
      .set(tenantHeaders(tenantId, tokenFor(menti)))
      .send({
        mentorUserId: mentor.id, format: 'ONLINE',
        startsAt: startsAt.toISOString(),
        endsAt:   new Date(startsAt.getTime() + HOUR).toISOString(),
        requestMessage: VALID_MSG,
      });
  }

  beforeEach(async () => {
    await cleanDb();
    mocks.sendMeetingRequestExpiredEmail.mockClear();
    http = agent();
    tenantId = (await createTenant()).id;
    otherTenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    otherMenti = await createMenti(tenantId);
    await testPrisma.availabilityBlock.create({
      data: {
        tenantId, userId: mentor.id,
        weekday: DAY_NAMES[FUTURE_DATE.getUTCDay()] ?? 'MON',
        startTime: '05:00', endTime: '18:00', timezone: 'UTC', isActive: true,
      },
    });
  });

  // ── 1) Çakışma ──────────────────────────────────────────────────────────────
  it('COKLU: mentörün BAŞKA mentiden bekleyen talebi olan saate de talep gider → 201', async () => {
    await meeting('PENDING', atUtc(9));
    const res = await book(atUtc(9, 30));
    expect(res.status).toBe(201);
    expect(await testPrisma.meeting.count({ where: { mentiUserId: menti.id } })).toBe(1);
  });

  it('COKLU: aynı mentinin aynı mentöre aynı saat için ikinci talebi → 409', async () => {
    await meeting('PENDING', atUtc(9), { mentiUserId: menti.id });
    const res = await book(atUtc(9));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Bu saat için bu mentöre zaten bir talebin var.');
  });

  it('mentörün ONAYLI görüşmesiyle çakışan saat → 409', async () => {
    await meeting('SCHEDULED', atUtc(9));
    const res = await book(atUtc(9));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Bu saat artık uygun değil: bu saatte onaylanmış bir görüşme var. Lütfen başka bir saat seç.');
  });

  it('iptal edilmiş görüşmenin saati ve bitişik saat serbest → 201', async () => {
    await meeting('CANCELLED', atUtc(9));
    await meeting('PENDING', atUtc(10));
    expect((await book(atUtc(9))).status).toBe(201);
  });

  it('mentinin BAŞKA mentöre bekleyen talebi engel değil → 201', async () => {
    const mentor2 = await createMentor(tenantId);
    await meeting('PENDING', atUtc(9), { mentorUserId: mentor2.id, mentiUserId: menti.id });
    expect((await book(atUtc(9))).status).toBe(201);
  });

  it('BAŞKA kurumdaki görüşme bu kurumda çakışma sayılmaz', async () => {
    await meeting('PENDING', atUtc(9), { tenant: otherTenantId });
    expect((await book(atUtc(9))).status).toBe(201);
  });

  // ── 2) Dolu saatler ─────────────────────────────────────────────────────────
  it('availability `busy` yalnız ONAYLI aralıkları döner; PENDING, CANCELLED, geçmiş ve başka kurum girmez', async () => {
    const pending = await meeting('PENDING', atUtc(9));
    const scheduled = await meeting('SCHEDULED', atUtc(12));
    await meeting('CANCELLED', atUtc(14));
    await meeting('COMPLETED', new Date(Date.now() - 48 * HOUR));
    await meeting('PENDING', atUtc(16), { tenant: otherTenantId });

    const res = await http
      .get(`/api/meetings/availability?mentorUserId=${mentor.id}`)
      .set(tenantHeaders(tenantId, tokenFor(menti)));
    expect(res.status).toBe(200);
    expect(res.body.busy).toEqual([
      { startsAt: scheduled.startsAt.toISOString(), endsAt: scheduled.endsAt.toISOString() },
    ]);
    const raw = JSON.stringify(res.body.busy);
    expect(raw).not.toContain(otherMenti.id);
    expect(raw).not.toContain(pending.id);
    expect(raw).not.toMatch(/status|menti|notes/i);
  });

  // ── 3) Özet ─────────────────────────────────────────────────────────────────
  it('mentör özeti: yalnız kendi, bu kurumdaki, saati gelmemiş bekleyen talepler sayılır', async () => {
    await meeting('PENDING', atUtc(9));
    await meeting('PENDING', atUtc(11));
    await meeting('PENDING', new Date(Date.now() - HOUR));          // süresi geçmiş
    await meeting('SCHEDULED', atUtc(13));
    await meeting('PENDING', atUtc(15), { tenant: otherTenantId }); // başka kurum
    const mentor2 = await createMentor(tenantId);
    await meeting('PENDING', atUtc(9), { mentorUserId: mentor2.id }); // başka mentör

    const res = await http.get('/api/meetings/summary').set(tenantHeaders(tenantId, tokenFor(mentor)));
    expect(res.status).toBe(200);
    expect(res.body.pendingRequests).toBe(2);
    expect(Object.keys(res.body).sort()).toEqual(['pendingRequests', 'updates']);
  });

  it('menti özeti: türlere göre sayılar; kendi iptali ve başka kurum sayılmaz; `since` sonrası', async () => {
    const opts = { mentiUserId: menti.id };
    await meeting('SCHEDULED', atUtc(9), opts);                                        // approved
    await meeting('CANCELLED', atUtc(10), opts);                                    // declined (gerekçesiz ret)
    await meeting('CANCELLED', atUtc(11), { ...opts, notes: 'İptal (mentör): hasta' });// cancelled
    await meeting('CANCELLED', atUtc(12), { ...opts, notes: 'İptal edildi (menti).' });// kendi iptali
    await meeting('SCHEDULED', atUtc(13), { ...opts, tenant: otherTenantId });          // başka kurum

    const res = await http.get('/api/meetings/summary').set(tenantHeaders(tenantId, tokenFor(menti)));
    expect(res.status).toBe(200);
    expect(res.body.updates).toEqual({ approved: 1, declined: 1, cancelled: 1, expired: 0 });
    expect(res.body.pendingRequests).toBe(0);

    const later = new Date(Date.now() + 60_000).toISOString();
    const res2 = await http
      .get(`/api/meetings/summary?since=${encodeURIComponent(later)}`)
      .set(tenantHeaders(tenantId, tokenFor(menti)));
    expect(res2.body.updates).toEqual({ approved: 0, declined: 0, cancelled: 0, expired: 0 });
  });

  it('özet: oturumsuz 401, geçersiz since 400', async () => {
    expect((await http.get('/api/meetings/summary').set(tenantHeaders(tenantId))).status).toBe(401);
    const bad = await http.get('/api/meetings/summary?since=dun').set(tenantHeaders(tenantId, tokenFor(menti)));
    expect(bad.status).toBe(400);
  });

  // ── 4) Süresi geçen talep ───────────────────────────────────────────────────
  it('cron: süresi geçen talep kapanır, mentiye e-posta gider; özet "expired" sayar', async () => {
    await meeting('PENDING', new Date(Date.now() - HOUR), { mentiUserId: menti.id });
    await meeting('PENDING', atUtc(9), { mentiUserId: menti.id });
    const res = await runExpirePendingMeetingsCron();
    expect(res.expired).toBe(1);
    expect(mocks.sendMeetingRequestExpiredEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendMeetingRequestExpiredEmail.mock.calls[0]?.[0]).toMatchObject({ toEmail: menti.email });

    const sum = await http.get('/api/meetings/summary').set(tenantHeaders(tenantId, tokenFor(menti)));
    expect(sum.body.updates.expired).toBe(1);
  });
});
