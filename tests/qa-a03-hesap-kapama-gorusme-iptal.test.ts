/**
 * QA A-03 — hesap kapatılınca (anonimleştirme) kapanan kullanıcının İLERİ tarihli açık
 * görüşmeleri (bekleyen talep + onaylı) iptal edilir; karşı taraf nedeni "hesap kapandı"
 * olarak görür. Geçmiş/tamamlanmış görüşmeler ve başkalarının görüşmeleri değişmez.
 *
 * Eskiden: mentör panelinde "[Silinmiş Kullanıcı]" talebi Onayla/Reddet ile duruyordu.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { agent, loginAs, tenantHeaders } from './helpers/request.js';
import { anonymizeUser } from '../src/services/gdprService.js';
import { ACCOUNT_CLOSED_NOTE } from '../src/services/meetingNotes.js';

const HOUR = 3600_000;
const future = (h: number) => new Date(Date.now() + h * HOUR);

describe('QA A-03 hesap kapama → açık görüşmeler iptal', () => {
  let tenantId: string;
  let mentorId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let mentiId: string;
  let otherMentiId: string;

  beforeEach(async () => {
    await cleanDb();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    mentorId = mentor.id;
    mentiId = (await createMenti(tenantId)).id;
    otherMentiId = (await createMenti(tenantId)).id;
  });

  async function meeting(mentiUserId: string, status: 'PENDING' | 'SCHEDULED' | 'COMPLETED', startsAt: Date) {
    return testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentorId, mentiUserId, status, format: 'ONLINE',
        startsAt, endsAt: new Date(startsAt.getTime() + HOUR),
      },
      select: { id: true },
    });
  }

  it('menti hesabını kapatınca bekleyen ve onaylı ileri tarihli görüşmeleri iptal edilir', async () => {
    const pending   = await meeting(mentiId, 'PENDING', future(24));
    const scheduled = await meeting(mentiId, 'SCHEDULED', future(48));
    const past      = await meeting(mentiId, 'COMPLETED', future(-48));
    const others    = await meeting(otherMentiId, 'PENDING', future(24));

    await anonymizeUser(mentiId, tenantId);

    const rows = await testPrisma.meeting.findMany({
      where: { id: { in: [pending.id, scheduled.id, past.id, others.id] } },
      select: { id: true, status: true, notes: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(pending.id)).toMatchObject({ status: 'CANCELLED', notes: ACCOUNT_CLOSED_NOTE });
    expect(byId.get(scheduled.id)).toMatchObject({ status: 'CANCELLED', notes: ACCOUNT_CLOSED_NOTE });
    expect(byId.get(past.id)!.status).toBe('COMPLETED');
    expect(byId.get(others.id)!.status).toBe('PENDING');
  });

  it('mentör hesabını kapatınca menti tarafındaki talep de iptal edilir', async () => {
    const pending = await meeting(mentiId, 'PENDING', future(24));
    await anonymizeUser(mentorId, tenantId);
    const row = await testPrisma.meeting.findUnique({ where: { id: pending.id }, select: { status: true } });
    expect(row!.status).toBe('CANCELLED');
  });

  it('mentör listesinde talep artık bekleyen görünmez, nedeni "account_closed"', async () => {
    const pending = await meeting(mentiId, 'PENDING', future(24));
    await anonymizeUser(mentiId, tenantId);

    const http = agent();
    const { accessToken } = await loginAs(http, mentor.email, mentor.rawPassword);
    const pendingRes = await http.get('/api/meetings?status=PENDING').set(tenantHeaders(tenantId, accessToken)).expect(200);
    expect((pendingRes.body as { items: unknown[] }).items).toHaveLength(0);

    const allRes = await http.get('/api/meetings').set(tenantHeaders(tenantId, accessToken)).expect(200);
    const item = (allRes.body as { items: Array<{ id: string; status: string; cancellationKind: string | null }> })
      .items.find((m) => m.id === pending.id);
    expect(item).toMatchObject({ status: 'CANCELLED', cancellationKind: 'account_closed' });
  });
});
