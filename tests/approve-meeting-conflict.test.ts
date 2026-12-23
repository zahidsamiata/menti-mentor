/**
 * KR-17 — mentör aynı saatteki ikinci görüşme talebini onaylayamaz.
 * COKLU (PO 2026-12-20): aynı saate birden fazla talep gelebilir; mentör birini onaylayınca
 * aynı saatteki diğer bekleyen talepler otomatik reddedilir (CANCELLED) → ikinci onay 404.
 * Onaylı görüşmeyle çakışma kontrolü (409) aynen sürer.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

const mocks = vi.hoisted(() => ({ rejected: vi.fn(async () => true), slotTaken: vi.fn(async () => true) }));
vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendMeetingRejectedEmail: mocks.rejected,
  sendMeetingSlotTakenEmail: mocks.slotTaken,
}));

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

describe('KR-17: onayda çakışma kontrolü', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let mentiA: Awaited<ReturnType<typeof createMenti>>;
  let mentiB: Awaited<ReturnType<typeof createMenti>>;
  const slotStart = new Date(Date.now() + 7 * 24 * 3600_000);
  const slotEnd = new Date(slotStart.getTime() + 3600_000);

  async function pending(mentiId: string, start = slotStart, end = slotEnd) {
    return testPrisma.meeting.create({
      data: { tenantId, mentorUserId: mentor.id, mentiUserId: mentiId, status: 'PENDING', format: 'ONLINE', startsAt: start, endsAt: end },
    });
  }

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    mentor = await createMentor(tenantId);
    mentiA = await createMenti(tenantId);
    mentiB = await createMenti(tenantId);
  });

  // KARAR-7 (A): ONLINE görüşme onayı artık toplantı linki ister — bu dosyanın odağı (KR-17
  // çakışma kontrolü) bundan bağımsız, o yüzden testler geçerli bir link gönderir.
  const approve = (id: string) =>
    http.post(`/api/meetings/${id}/approve`)
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .send({ locationUrl: 'https://meet.google.com/abc-defg-hij' });

  it('ilk talep onaylanır; aynı saatteki ikinci talep otomatik reddedilir, artık onaylanamaz', async () => {
    const a = await pending(mentiA.id);
    const b = await pending(mentiB.id);
    const ok = await approve(a.id).expect(200);
    expect(ok.body.autoDeclinedCount).toBe(1);
    const after = await testPrisma.meeting.findUnique({ where: { id: b.id }, select: { status: true } });
    expect(after?.status).toBe('CANCELLED');
    expect((await approve(b.id)).status).toBe(404);
    // Neden "saat doldu"dur; "mentörünüz görüşme alamıyor" ret metni gitmez.
    await vi.waitFor(() => expect(mocks.slotTaken).toHaveBeenCalledWith(
      { toEmail: mentiB.email, mentiName: mentiB.fullName, scheduledAt: slotStart }));
    expect(mocks.rejected).not.toHaveBeenCalled();
  });

  it('onaylı görüşmeyle çakışan (sonradan yazılmış) bekleyen talep 409 alır ve PENDING kalır', async () => {
    await testPrisma.meeting.create({
      data: { tenantId, mentorUserId: mentor.id, mentiUserId: mentiA.id, status: 'SCHEDULED', format: 'ONLINE', startsAt: slotStart, endsAt: slotEnd },
    });
    const b = await pending(mentiB.id);
    expect((await approve(b.id)).status).toBe(409);
    const after = await testPrisma.meeting.findUnique({ where: { id: b.id }, select: { status: true } });
    expect(after?.status).toBe('PENDING');
  });

  it('başka mentörün aynı saatteki talebi otomatik reddedilmez', async () => {
    const mentor2 = await createMentor(tenantId);
    const a = await pending(mentiA.id);
    const other = await testPrisma.meeting.create({
      data: { tenantId, mentorUserId: mentor2.id, mentiUserId: mentiB.id, status: 'PENDING', format: 'ONLINE', startsAt: slotStart, endsAt: slotEnd },
    });
    const ok = await approve(a.id).expect(200);
    expect(ok.body.autoDeclinedCount).toBe(0);
    const after = await testPrisma.meeting.findUnique({ where: { id: other.id }, select: { status: true } });
    expect(after?.status).toBe('PENDING');
  });

  it('mentinin aynı saatte başka mentöre açtığı bekleyen talep, onayla birlikte düşer', async () => {
    const mentor2 = await createMentor(tenantId);
    const a = await pending(mentiA.id);
    const elsewhere = await testPrisma.meeting.create({
      data: { tenantId, mentorUserId: mentor2.id, mentiUserId: mentiA.id, status: 'PENDING', format: 'ONLINE', startsAt: slotStart, endsAt: slotEnd },
    });
    const ok = await approve(a.id).expect(200);
    expect(ok.body.autoDeclinedCount).toBe(0);
    const after = await testPrisma.meeting.findUnique({ where: { id: elsewhere.id }, select: { status: true } });
    expect(after?.status).toBe('CANCELLED');
  });

  it('çakışmayan saatteki talep onaylanabilir', async () => {
    const a = await pending(mentiA.id);
    const laterStart = new Date(slotEnd.getTime() + 3600_000);
    const b = await pending(mentiB.id, laterStart, new Date(laterStart.getTime() + 3600_000));
    await approve(a.id).expect(200);
    await approve(b.id).expect(200);
  });
});
