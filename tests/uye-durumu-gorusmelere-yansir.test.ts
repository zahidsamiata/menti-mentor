/**
 * Yönetici işlemlerinin (askı, ret, çift engeli, kurum dondurma) görüşme, hatırlatma, mesaj ve panel
 * sayılarına yansıması. Önceden yalnız hesap kapatma yansıyordu.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mail = vi.hoisted(() => ({
  cancelled: vi.fn(async (_a: { toEmail: string; cancelledByName: string }) => true),
  upcoming: vi.fn(async (_a: { toEmail: string }) => true),
  feedback: vi.fn(async (_a: { toEmail: string }) => true),
  agreement: vi.fn(async (_a: { toEmail: string }) => true),
}));
vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendMeetingCancelledEmail: mail.cancelled,
  sendUpcomingMeetingReminderEmail: mail.upcoming,
  sendFeedbackReminderEmail: mail.feedback,
  sendAgreementEmail: mail.agreement,
}));

import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor, createMenti } from './helpers/factories.js';
import { ADMIN_CANCELLED_NOTE } from '../src/services/meetingNotes.js';
import { ensureMatchForMeetingPair } from '../src/services/meetingMatch.service.js';
import { runUpcomingMeetingReminderCron } from '../src/services/meetingReminder.js';
import { runAgreementRenewalCron, runFeedbackReminderCron } from '../src/services/cronScheduler.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('üye/çift durumu görüşmelere yansır', () => {
  let http: TestAgent;
  let tenantId: string;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let adminHeaders: Record<string, string>;

  const headersOf = async (u: { email: string; rawPassword: string }) =>
    tenantHeaders(tenantId, (await loginAs(agent(), u.email, u.rawPassword)).accessToken);
  const meeting = (status: 'PENDING' | 'SCHEDULED' | 'COMPLETED', startsIn: number, mentorUserId = mentor.id) =>
    testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId, mentiUserId: menti.id, status,
        startsAt: new Date(Date.now() + startsIn), endsAt: new Date(Date.now() + startsIn + HOUR),
        locationUrl: 'https://meet.example.com/x',
      },
    });
  const read = (id: string) =>
    testPrisma.meeting.findUniqueOrThrow({ where: { id }, select: { status: true, notes: true } });
  const pairMatch = () => ensureMatchForMeetingPair({ tenantId, mentorUserId: mentor.id, mentiUserId: menti.id });
  const block = () => http.post(`/api/tenants/${tenantId}/block-pair`).set(adminHeaders)
    .send({ fromUserId: mentor.id, toUserId: menti.id });
  const suspend = (id: string) => http.post(`/api/admin/users/${id}/suspend`).set(adminHeaders);
  const recipients = (fn: { mock: { calls: { toEmail: string }[][] } }) => fn.mock.calls.map(([a]) => a!.toEmail).sort();

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    admin = await createAdminUser(tenantId);
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    adminHeaders = await headersOf(admin);
    Object.values(mail).forEach((m) => m.mockClear());
  });

  it('askı: ileri açık görüşmeler iptal, yalnız karşı tarafa e-posta; geçmiş ve başka mentörünki kalır', async () => {
    const other = await createMentor(tenantId);
    const [scheduled, pending, past, unrelated] = [
      await meeting('SCHEDULED', DAY), await meeting('PENDING', 5 * DAY),
      await meeting('COMPLETED', -5 * DAY), await meeting('SCHEDULED', 3 * DAY, other.id),
    ];
    expect((await suspend(mentor.id)).status).toBe(200);

    for (const m of [scheduled, pending]) {
      expect(await read(m.id)).toEqual({ status: 'CANCELLED', notes: ADMIN_CANCELLED_NOTE });
    }
    expect((await read(past.id)).status).toBe('COMPLETED');
    expect((await read(unrelated.id)).status).toBe('SCHEDULED');
    expect(recipients(mail.cancelled)).toEqual([menti.email, menti.email]);
    expect(mail.cancelled.mock.calls[0]![0].cancelledByName).toBe('Kurum yöneticisi');

    const mentiHeaders = await headersOf(menti);
    const list = await http.get('/api/meetings').set(mentiHeaders);
    const item = list.body.items.find((m: { id: string }) => m.id === scheduled.id);
    expect(item.cancellationKind).toBe('cancelled_by_admin');
    expect(item.notes ?? null).toBeNull();
    const feed = await http.get('/api/notifications').set(mentiHeaders);
    expect(feed.body.items.map((n: { kind: string }) => n.kind)).toContain('cancelled');
  });

  it('askı komşu uçları: PATCH isActive:false ve ret de aynı görüşmeleri kapatır', async () => {
    const a = await meeting('SCHEDULED', DAY);
    await http.patch(`/api/users/${mentor.id}`).set(adminHeaders).send({ isActive: false }).expect(200);
    expect((await read(a.id)).status).toBe('CANCELLED');

    const other = await createMentor(tenantId);
    const b = await meeting('PENDING', DAY, other.id);
    await http.post(`/api/admin/users/${other.id}/reject`).set(adminHeaders).send({}).expect(200);
    expect((await read(b.id)).status).toBe('CANCELLED');
  });

  it('askı: geçmişi olan çiftte menti "mentörsüz" listesine düşer, aktif eşleşme sayısı azalır', async () => {
    await meeting('COMPLETED', -5 * DAY);
    await pairMatch();
    const numbers = async () => {
      const health = await http.get('/api/admin/health-metrics').set(adminHeaders);
      const kpi = await http.get('/api/admin/kpi').set(adminHeaders);
      return [health.body.mentorlessMenti.count, kpi.body.stats.matching.activeMatches];
    };
    expect(await numbers()).toEqual([0, 1]);
    await suspend(mentor.id);
    expect(await numbers()).toEqual([1, 0]);
    await http.post(`/api/admin/users/${mentor.id}/reactivate`).set(adminHeaders).expect(200);
    expect(await numbers()).toEqual([0, 1]);
  });

  it('engel: çiftin açık görüşmesi iptal, iki tarafa e-posta, eşleşme kapanır; başka çift etkilenmez', async () => {
    const other = await createMentor(tenantId);
    await meeting('COMPLETED', -5 * DAY);
    const { matchId } = await pairMatch() as { matchId: string };
    const mine = await meeting('SCHEDULED', DAY);
    const unrelated = await meeting('SCHEDULED', 3 * DAY, other.id);

    expect((await block()).status).toBe(201);
    expect(await read(mine.id)).toEqual({ status: 'CANCELLED', notes: ADMIN_CANCELLED_NOTE });
    expect((await read(unrelated.id)).status).toBe('SCHEDULED');
    expect(recipients(mail.cancelled)).toEqual([mentor.email, menti.email].sort());
    expect((await testPrisma.match.findUniqueOrThrow({ where: { id: matchId } })).status).toBe('DISSOLVED');
  });

  it('onay: engelli çiftin ya da askıdaki mentinin eski talebi onaylanamaz (409)', async () => {
    const headers = await headersOf(mentor);
    const approve = (id: string) => http.post(`/api/meetings/${id}/approve`).set(headers).send({ locationUrl: 'https://a.example.com/x' });
    await block();
    // Kuraldan önce kalmış talep: engelden sonra doğrudan veritabanına yazılır.
    const blocked = await meeting('PENDING', DAY);
    expect((await approve(blocked.id)).status).toBe(409);

    await testPrisma.tenant.update({ where: { id: tenantId }, data: { blockedPairs: [] } });
    await testPrisma.user.update({ where: { id: menti.id }, data: { isActive: false } });
    expect((await approve(blocked.id)).status).toBe(409);
    expect((await read(blocked.id)).status).toBe('PENDING');

    await testPrisma.user.update({ where: { id: menti.id }, data: { isActive: true } });
    expect((await approve(blocked.id)).status).toBe(200);
  });

  it('mesaj: askıdaki kişiye yazılamaz (409), etkinleşince yazılır', async () => {
    const headers = await headersOf(menti);
    const convo = await http.post('/api/conversations').set(headers).send({ mentorUserId: mentor.id, message: 'Merhaba' });
    const send = () => http.post(`/api/conversations/${convo.body.conversation.id}/messages`).set(headers).send({ message: 'Orada mısın' });
    await testPrisma.user.update({ where: { id: mentor.id }, data: { isActive: false } });
    const refused = await send();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('ALICI_PASIF');
    await testPrisma.user.update({ where: { id: mentor.id }, data: { isActive: true } });
    expect((await send()).status).toBe(201);
  });

  describe('otomatik e-postalar', () => {
    beforeEach(async () => {
      await meeting('SCHEDULED', 22 * HOUR);
      await meeting('COMPLETED', -5 * HOUR);
      await testPrisma.mentorshipAgreement.create({
        data: {
          tenantId, mentorId: mentor.id, mentiId: menti.id, meetingFrequency: 'WEEKLY', communicationChannel: 'ONLINE',
          durationWeeks: 12, targetMeetings: 6, mentiGoal: 'Deneme hedefi', status: 'ACTIVE', privacyAgreed: true,
          expiresAt: new Date(Date.now() + 3 * DAY),
        },
      });
    });
    const run = async () => {
      await runUpcomingMeetingReminderCron();
      await runFeedbackReminderCron();
      await runAgreementRenewalCron();
      return [mail.upcoming, mail.feedback, mail.agreement].map((m) => m.mock.calls.length);
    };

    it('kontrol: normal çiftte ikişer e-posta', async () => {
      expect(await run()).toEqual([2, 2, 2]);
    });

    it('bir taraf askıda: yaklaşan ve yenileme e-postası yok, değerlendirme yalnız aktif tarafa', async () => {
      await testPrisma.user.update({ where: { id: mentor.id }, data: { isActive: false } });
      expect(await run()).toEqual([0, 1, 0]);
      expect(recipients(mail.feedback)).toEqual([menti.email]);
    });

    it('çift engelli: yaklaşan ve yenileme e-postası yok', async () => {
      await testPrisma.tenant.update({
        where: { id: tenantId },
        data: { blockedPairs: [{ fromUserId: menti.id, toUserId: mentor.id, blockedAt: '', blockedBy: admin.id }] },
      });
      const [upcoming, , renewal] = await run();
      expect([upcoming, renewal]).toEqual([0, 0]);
    });

    it('kurum dondurulmuş: hiçbiri gitmez; açılınca yenileme sorulur', async () => {
      await testPrisma.tenant.update({ where: { id: tenantId }, data: { isActive: false } });
      expect(await run()).toEqual([0, 0, 0]);
      await testPrisma.tenant.update({ where: { id: tenantId }, data: { isActive: true } });
      expect(await run()).toEqual([2, 2, 2]);
    });
  });
});
