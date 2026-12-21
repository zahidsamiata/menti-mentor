/**
 * POST /api/meetings/:meetingId/not-held — "Görüşme yapıldı mı?" → "Hayır, yapılmadı" (PO 2026-12-21).
 *
 * Kural: yalnız görüşmenin TARAFI (mentör ya da menti), kendi kurumunda; görüşme COMPLETED,
 * kimse değerlendirmemiş ve bitişten sonra 14 gün içinde. Sonuç CANCELLED + sabit not; idempotent.
 * Liste yanıtı `confirmationPending` / `anyCheckIn` / `canReportNotHeld` bayraklarını taşır.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { NOT_HELD_NOTE } from '../src/services/meetingNotes.js';
import type { User } from '@prisma/client';

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('POST /api/meetings/:meetingId/not-held', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let meetingId: string;

  async function completedMeeting(endsAgoMs: number): Promise<string> {
    const m = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'COMPLETED', format: 'ONLINE',
        startsAt: new Date(Date.now() - endsAgoMs - HOUR), endsAt: new Date(Date.now() - endsAgoMs),
      },
    });
    return m.id;
  }

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    mentor = await createMentor(tenantId);
    menti  = await createMenti(tenantId);
    meetingId = await completedMeeting(HOUR);
  });

  it('liste: değerlendirilmemiş tamamlanan görüşme "teyit bekliyor" bayrağı taşır', async () => {
    const res = await http.get('/api/meetings').set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    const item = res.body.items.find((m: { id: string }) => m.id === meetingId);
    expect(item).toMatchObject({ anyCheckIn: false, confirmationPending: true, canReportNotHeld: true });
    expect(item._count).toBeUndefined();
  });

  it('menti bildirir → CANCELLED + sabit not; tekrar çağrı idempotent 200', async () => {
    await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    const after = await testPrisma.meeting.findUnique({ where: { id: meetingId } });
    expect(after?.status).toBe('CANCELLED');
    expect(after?.notes).toBe(NOT_HELD_NOTE);

    const again = await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    expect(again.body.alreadyReported).toBe(true);

    const list = await http.get('/api/meetings').set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    const item = list.body.items.find((m: { id: string }) => m.id === meetingId);
    expect(item).toMatchObject({ cancellationKind: 'not_happened', confirmationPending: false, canReportNotHeld: false });
  });

  it('mentör de bildirebilir', async () => {
    await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
  });

  it('negatif: biri değerlendirdiyse 409 ve durum değişmez', async () => {
    await testPrisma.meetingCheckIn.create({
      data: { meetingId, tenantId, userId: mentor.id, role: 'MENTOR', overallRating: 4, progressRating: 4, continueIntent: 'EVET' },
    });
    const list = await http.get('/api/meetings').set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    const item = list.body.items.find((m: { id: string }) => m.id === meetingId);
    expect(item).toMatchObject({ anyCheckIn: true, confirmationPending: false, myCheckInDone: false });

    const res = await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(tenantId, tokenFor(menti))).expect(409);
    expect(res.body.error).toBe('ZATEN_DEGERLENDIRILDI');
    expect((await testPrisma.meeting.findUnique({ where: { id: meetingId } }))?.status).toBe('COMPLETED');
  });

  it('negatif: COMPLETED olmayan görüşme 409', async () => {
    await testPrisma.meeting.update({ where: { id: meetingId }, data: { status: 'SCHEDULED' } });
    await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(tenantId, tokenFor(menti))).expect(409);
    expect((await testPrisma.meeting.findUnique({ where: { id: meetingId } }))?.status).toBe('SCHEDULED');
  });

  it('negatif: başka nedenle iptal edilmiş görüşme 409 (idempotent sayılmaz)', async () => {
    await testPrisma.meeting.update({ where: { id: meetingId }, data: { status: 'CANCELLED', notes: 'İptal edildi (menti).' } });
    await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(tenantId, tokenFor(menti))).expect(409);
  });

  it('negatif: 14 günden eski görüşme 409', async () => {
    const old = await completedMeeting(15 * DAY);
    const res = await http.post(`/api/meetings/${old}/not-held`).set(tenantHeaders(tenantId, tokenFor(menti))).expect(409);
    expect(res.body.error).toBe('SURE_DOLDU');
  });

  it('negatif: tarafı olmayan kurum üyesi 404, durum değişmez', async () => {
    const outsider = await createMenti(tenantId);
    await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(tenantId, tokenFor(outsider))).expect(404);
    expect((await testPrisma.meeting.findUnique({ where: { id: meetingId } }))?.status).toBe('COMPLETED');
  });

  it('negatif: başka kurumun kullanıcısı 404', async () => {
    const other = await createTenant();
    const otherMenti = await createMenti(other.id);
    await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(other.id, tokenFor(otherMenti))).expect(404);
    expect((await testPrisma.meeting.findUnique({ where: { id: meetingId } }))?.status).toBe('COMPLETED');
  });

  it('negatif: kimliksiz istek 401', async () => {
    await http.post(`/api/meetings/${meetingId}/not-held`).set(tenantHeaders(tenantId)).expect(401);
  });
});
