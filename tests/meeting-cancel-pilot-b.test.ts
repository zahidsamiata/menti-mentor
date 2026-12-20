/**
 * PILOT-B — görüşme akışı pilot hazırlığı.
 *
 * 1) POST /api/meetings/:meetingId/cancel — taraflardan biri bekleyen/onaylı görüşmeyi iptal eder.
 *    Negatif: başka kullanıcı / başka kurum (404), geçmiş / tamamlanmış (409) → hiçbir şey değişmez.
 * 2) Onay: mentiye onay e-postası gider; saati geçmiş talep onaylanamaz (409).
 * 3) Liste: saati geçmiş PENDING "bekleyen" listesinde görünmez; `myCheckInDone` yalnız kendi kaydı.
 * 4) Cron: saati geçmiş PENDING → CANCELLED.
 * Gerçek SMTP gönderimi mock'lanır.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  sendMeetingCancelledEmail: vi.fn().mockResolvedValue(true),
  sendMeetingApprovalEmail:  vi.fn().mockResolvedValue(true),
}));

vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendMeetingCancelledEmail: mocks.sendMeetingCancelledEmail,
  sendMeetingApprovalEmail:  mocks.sendMeetingApprovalEmail,
}));

const { runExpirePendingMeetingsCron, EXPIRED_PENDING_NOTE } = await import('../src/services/cronScheduler.js');

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

const HOUR = 3600_000;
const fromNow = (ms: number) => new Date(Date.now() + ms);

/** Arka planda (void) giden e-posta işinin (DB okuması + gönderim) fırsat bulmasını bekler. */
async function flushAsync() {
  await new Promise((r) => setTimeout(r, 300));
}

describe('PILOT-B — görüşme iptal / onay bildirimi / süresi geçen talep', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let otherMentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let otherMenti: Awaited<ReturnType<typeof createMenti>>;

  async function meeting(status: 'PENDING' | 'SCHEDULED' | 'COMPLETED' | 'CANCELLED', startsAt = fromNow(24 * HOUR)) {
    return testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status, format: 'ONLINE',
        startsAt, endsAt: new Date(startsAt.getTime() + HOUR),
      },
    });
  }

  beforeEach(async () => {
    await cleanDb();
    mocks.sendMeetingCancelledEmail.mockClear();
    mocks.sendMeetingApprovalEmail.mockClear();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    mentor = await createMentor(tenantId);
    otherMentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    otherMenti = await createMenti(tenantId);
  });

  // ── İptal: mutlu yollar ────────────────────────────────────────────────────
  it('menti onaylı görüşmeyi iptal eder → CANCELLED, mentöre e-posta (gerekçesiz)', async () => {
    const m = await meeting('SCHEDULED');
    const res = await http.post(`/api/meetings/${m.id}/cancel`)
      .set(tenantHeaders(tenantId, tokenFor(menti)))
      .send({ reason: 'Hastalandım' })
      .expect(200);
    expect(res.body.meeting.status).toBe('CANCELLED');
    const after = await testPrisma.meeting.findUnique({ where: { id: m.id } });
    expect(after?.status).toBe('CANCELLED');
    expect(after?.notes).toBe('İptal (menti): Hastalandım');

    await vi.waitFor(() => expect(mocks.sendMeetingCancelledEmail).toHaveBeenCalledTimes(1));
    const args = mocks.sendMeetingCancelledEmail.mock.calls[0]![0] as Record<string, unknown>;
    expect(args.toEmail).toBe(mentor.email);
    expect(args.cancelledByName).toBe(menti.fullName);
    expect(JSON.stringify(args)).not.toContain('Hastalandım');
  });

  it('mentör onaylı görüşmeyi iptal eder → mentiye e-posta', async () => {
    const m = await meeting('SCHEDULED');
    await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(mentor))).send({}).expect(200);
    await vi.waitFor(() => expect(mocks.sendMeetingCancelledEmail).toHaveBeenCalledTimes(1));
    expect((mocks.sendMeetingCancelledEmail.mock.calls[0]![0] as { toEmail: string }).toEmail).toBe(menti.email);
  });

  it('menti bekleyen talebini geri çeker (PENDING → CANCELLED)', async () => {
    const m = await meeting('PENDING');
    await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('CANCELLED');
  });

  it('idempotent: zaten iptal edilmiş görüşme 200, e-posta tekrar gitmez, not değişmez', async () => {
    const m = await meeting('SCHEDULED');
    await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(menti))).send({ reason: 'ilk' }).expect(200);
    await vi.waitFor(() => expect(mocks.sendMeetingCancelledEmail).toHaveBeenCalledTimes(1));
    const res = await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(menti))).send({ reason: 'ikinci' }).expect(200);
    expect(res.body.alreadyCancelled).toBe(true);
    await flushAsync();
    expect(mocks.sendMeetingCancelledEmail).toHaveBeenCalledTimes(1);
    expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.notes).toBe('İptal (menti): ilk');
  });

  it('iptal edilen onaylı görüşmenin saati çakışma sayılmaz (slot serbest)', async () => {
    const m = await meeting('SCHEDULED');
    await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    const clash = await testPrisma.meeting.count({
      where: { tenantId, mentorUserId: mentor.id, status: { in: ['SCHEDULED', 'IN_PROGRESS'] } },
    });
    expect(clash).toBe(0);
  });

  // ── İptal: negatif ─────────────────────────────────────────────────────────
  it('görüşmenin tarafı OLMAYAN mentör/menti iptal edemez (404) — hiçbir şey değişmez', async () => {
    const m = await meeting('SCHEDULED');
    for (const u of [otherMentor, otherMenti]) {
      const res = await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(u))).send({}).expect(404);
      expect(res.body.error).toBe('NOT_FOUND');
    }
    const after = await testPrisma.meeting.findUnique({ where: { id: m.id } });
    expect(after?.status).toBe('SCHEDULED');
    expect(after?.notes).toBeNull();
    await flushAsync();
    expect(mocks.sendMeetingCancelledEmail).not.toHaveBeenCalled();
  });

  it('BAŞKA kurumdan iptal edilemez — hiçbir şey değişmez', async () => {
    const m = await meeting('SCHEDULED');
    const tenantB = await createTenant();
    const mentiB = await createMenti(tenantB.id);
    const res = await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantB.id, tokenFor(mentiB))).send({});
    expect([403, 404]).toContain(res.status);
    // Taraf bile olsa, görüşmenin kurumu dışındaki bağlamdan bulunamaz.
    const res2 = await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantB.id, tokenFor(menti))).send({});
    expect([403, 404]).toContain(res2.status);
    expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('SCHEDULED');
  });

  it('başlangıcı geçmiş görüşme iptal edilemez (409)', async () => {
    const m = await meeting('SCHEDULED', fromNow(-30 * 60_000));
    await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(menti))).send({}).expect(409);
    expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('SCHEDULED');
  });

  it('tamamlanmış görüşme iptal edilemez (409)', async () => {
    const m = await meeting('COMPLETED', fromNow(-3 * HOUR));
    await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(mentor))).send({}).expect(409);
    expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('COMPLETED');
    await flushAsync();
    expect(mocks.sendMeetingCancelledEmail).not.toHaveBeenCalled();
  });

  it('300 karakteri aşan gerekçe 400 — durum değişmez', async () => {
    const m = await meeting('SCHEDULED');
    await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId, tokenFor(menti))).send({ reason: 'x'.repeat(301) }).expect(400);
    expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('SCHEDULED');
  });

  it('oturumsuz istek 401', async () => {
    const m = await meeting('SCHEDULED');
    const res = await http.post(`/api/meetings/${m.id}/cancel`).set(tenantHeaders(tenantId)).send({});
    expect([401, 403]).toContain(res.status);
  });

  // ── Onay ────────────────────────────────────────────────────────────────────
  it('mentör onaylayınca mentiye onay e-postası gider', async () => {
    const m = await meeting('PENDING');
    await http.post(`/api/meetings/${m.id}/approve`).set(tenantHeaders(tenantId, tokenFor(mentor)))
      .send({ locationUrl: 'https://meet.example.com/abc' }).expect(200);
    await vi.waitFor(() => expect(mocks.sendMeetingApprovalEmail).toHaveBeenCalledTimes(1));
    const args = mocks.sendMeetingApprovalEmail.mock.calls[0]![0] as Record<string, unknown>;
    expect(args).toMatchObject({ toEmail: menti.email, mentiName: menti.fullName, mentorName: mentor.fullName });
  });

  it('e-posta başarısız olsa da onay tamamlanır', async () => {
    mocks.sendMeetingApprovalEmail.mockRejectedValueOnce(new Error('SMTP down'));
    const m = await meeting('PENDING');
    await http.post(`/api/meetings/${m.id}/approve`).set(tenantHeaders(tenantId, tokenFor(mentor)))
      .send({ locationUrl: 'https://meet.example.com/abc' }).expect(200);
    expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('SCHEDULED');
  });

  it('saati geçmiş talep onaylanamaz (409) — PENDING kalır, e-posta yok', async () => {
    const m = await meeting('PENDING', fromNow(-HOUR));
    const res = await http.post(`/api/meetings/${m.id}/approve`).set(tenantHeaders(tenantId, tokenFor(mentor)))
      .send({ locationUrl: 'https://meet.example.com/abc' }).expect(409);
    expect(res.body.error).toBe('TALEP_SURESI_GECTI');
    expect((await testPrisma.meeting.findUnique({ where: { id: m.id } }))?.status).toBe('PENDING');
    await flushAsync();
    expect(mocks.sendMeetingApprovalEmail).not.toHaveBeenCalled();
  });

  // ── Liste ───────────────────────────────────────────────────────────────────
  it('?status=PENDING saati geçmiş talepleri döndürmez', async () => {
    const future = await meeting('PENDING');
    await meeting('PENDING', fromNow(-HOUR));
    const res = await http.get('/api/meetings?status=PENDING').set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([future.id]);
  });

  it('myCheckInDone yalnız isteyenin KENDİ check-in kaydını yansıtır', async () => {
    const m = await meeting('COMPLETED', fromNow(-3 * HOUR));
    await testPrisma.meetingCheckIn.create({
      data: {
        meetingId: m.id, tenantId, userId: mentor.id, role: 'MENTOR',
        overallRating: 5, progressRating: 4, continueIntent: 'EVET',
      },
    });
    const asMentor = await http.get('/api/meetings').set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    const asMenti  = await http.get('/api/meetings').set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    expect(asMentor.body.items[0].myCheckInDone).toBe(true);
    expect(asMenti.body.items[0].myCheckInDone).toBe(false);
    expect(asMenti.body.items[0]).not.toHaveProperty('checkIns');
  });

  // ── Cron ────────────────────────────────────────────────────────────────────
  it('cron: saati geçmiş PENDING → CANCELLED; gelecekteki PENDING ve SCHEDULED dokunulmaz', async () => {
    const expired = await meeting('PENDING', fromNow(-HOUR));
    const future = await meeting('PENDING');
    const scheduled = await meeting('SCHEDULED', fromNow(-HOUR));
    const res = await runExpirePendingMeetingsCron();
    expect(res.expired).toBe(1);
    const e = await testPrisma.meeting.findUnique({ where: { id: expired.id } });
    expect(e?.status).toBe('CANCELLED');
    expect(e?.notes).toBe(EXPIRED_PENDING_NOTE);
    expect((await testPrisma.meeting.findUnique({ where: { id: future.id } }))?.status).toBe('PENDING');
    expect((await testPrisma.meeting.findUnique({ where: { id: scheduled.id } }))?.status).toBe('SCHEDULED');
  });
});
