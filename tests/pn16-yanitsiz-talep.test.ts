/**
 * PN-16 (KARAR-98 EVET) — yanıtsız mesaj talebi: cron (mentör hatırlatması + yönetici e-postası)
 * ve yönetici paneli uçları (GET /api/admin/stale-requests · POST .../:conversationId/dismiss).
 * Gerçek SMTP gönderimi mock'lanır; alıcılar + aşama işaretleri DB'den doğrulanır.
 * Negatif: başka kurumun yöneticisi görmez/yoksayamaz, mentör/menti uçlara erişemez, pasif yönetici
 * e-posta almaz, e-posta gitmezse işaret yazılmaz.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  reminder: vi.fn(async (_args: { toEmail: string; reminderNo: 1 | 2 }) => true),
  escalation: vi.fn(async (_args: { toEmail: string; mentorName: string; daysWaiting: number }) => true),
}));

vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendMentorResponseReminderEmail: mocks.reminder,
  sendMentorNoResponseEscalationEmail: mocks.escalation,
}));

const { runMentorResponseReminderCron } = await import('../src/services/mentorResponseReminder.js');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

describe('PN-16 — yanıtsız talep hatırlatma + yönetici uyarısı', () => {
  let http: TestAgent;
  let tenantId: string;
  let otherTenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;
  let otherAdmin: Awaited<ReturnType<typeof createAdminUser>>;

  beforeEach(async () => {
    await cleanDb();
    mocks.reminder.mockReset().mockResolvedValue(true);
    mocks.escalation.mockReset().mockResolvedValue(true);
    http = agent();
    tenantId = (await createTenant()).id;
    otherTenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    admin = await createAdminUser(tenantId);
    otherAdmin = await createAdminUser(otherTenantId);
  });

  async function conversation(daysOld: number, opts: { mentorReplied?: boolean; rejected?: boolean; mentiId?: string } = {}) {
    const mentiId = opts.mentiId ?? menti.id;
    const conv = await testPrisma.conversation.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: mentiId,
        createdAt: ago(daysOld), lastMessageAt: ago(daysOld),
        rejectedAt: opts.rejected ? ago(daysOld - 1) : null,
      },
    });
    await testPrisma.message.create({
      data: { conversationId: conv.id, senderUserId: mentiId, content: 'Merhaba, görüşebilir miyiz?', createdAt: ago(daysOld) },
    });
    if (opts.mentorReplied) {
      await testPrisma.message.create({
        data: { conversationId: conv.id, senderUserId: mentor.id, content: 'Tabii.', createdAt: ago(daysOld - 1) },
      });
    }
    return conv.id;
  }

  const guards = (id: string) => testPrisma.conversation.findUnique({
    where: { id },
    select: { mentorReminder1SentAt: true, mentorReminder2SentAt: true, adminEscalatedAt: true, adminDismissedAt: true },
  });

  // ── Cron ──────────────────────────────────────────────────────────────────

  it('3. gün mentöre 1. hatırlatma gider, işaret yazılır; ikinci çalıştırmada tekrar gitmez', async () => {
    const id = await conversation(3.5);
    const r1 = await runMentorResponseReminderCron(NOW);
    expect(r1.reminder1).toBe(1);
    expect(mocks.reminder).toHaveBeenCalledWith(expect.objectContaining({ toEmail: mentor.email, reminderNo: 1 }));
    expect((await guards(id))?.mentorReminder1SentAt).toBeInstanceOf(Date);

    mocks.reminder.mockClear();
    const r2 = await runMentorResponseReminderCron(NOW);
    expect(r2.reminder1).toBe(0);
    expect(mocks.reminder).not.toHaveBeenCalled();
  });

  it('mentör mesaj yazmadan aynı mentiyle görüşme onayladıysa yanıtlamış sayılır: hatırlatma da yönetici listesi de yok', async () => {
    await conversation(10.5);
    await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'SCHEDULED', format: 'ONLINE',
        startsAt: new Date(NOW.getTime() + 2 * DAY), endsAt: new Date(NOW.getTime() + 2 * DAY + 3600_000),
      },
    });
    const r = await runMentorResponseReminderCron(NOW);
    expect(r.reminder1 + r.reminder2 + r.escalated).toBe(0);
    expect(mocks.reminder).not.toHaveBeenCalled();
    const list = await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(JSON.stringify(list.body)).not.toContain(mentor.id);
  });

  it('yalnız BEKLEYEN ya da iptal edilmiş görüşme yanıt sayılmaz: hatırlatma gider', async () => {
    await conversation(3.5);
    await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'PENDING', format: 'ONLINE',
        startsAt: new Date(NOW.getTime() + 2 * DAY), endsAt: new Date(NOW.getTime() + 2 * DAY + 3600_000),
      },
    });
    const r = await runMentorResponseReminderCron(NOW);
    expect(r.reminder1).toBe(1);
  });

  it('7. gün 2. hatırlatma gider', async () => {
    const id = await conversation(7.5);
    const r = await runMentorResponseReminderCron(NOW);
    expect(r.reminder2).toBe(1);
    expect(mocks.reminder).toHaveBeenCalledWith(expect.objectContaining({ reminderNo: 2 }));
    expect((await guards(id))?.mentorReminder2SentAt).toBeInstanceOf(Date);
  });

  it('10. gün yalnız BU kurumun aktif yöneticisine e-posta; başka kurumun ve pasif üyelikli yöneticiye GİTMEZ', async () => {
    const passiveAdmin = await createAdminUser(tenantId);
    await testPrisma.tenantMembership.updateMany({ where: { userId: passiveAdmin.id }, data: { isActive: false } });
    const id = await conversation(10.5);

    const r = await runMentorResponseReminderCron(NOW);
    expect(r.escalated).toBe(1);
    const recipients = mocks.escalation.mock.calls.map((c) => c[0].toEmail);
    expect(recipients).toEqual([admin.email]);
    expect(recipients).not.toContain(otherAdmin.email);
    expect(recipients).not.toContain(passiveAdmin.email);
    expect((await guards(id))?.adminEscalatedAt).toBeInstanceOf(Date);
  });

  it('e-posta gitmezse (SMTP yok) işaret yazılmaz — ertesi gün yeniden denenir', async () => {
    mocks.reminder.mockResolvedValue(false);
    const id = await conversation(3.5);
    const r = await runMentorResponseReminderCron(NOW);
    expect(r.failed).toBe(1);
    expect((await guards(id))?.mentorReminder1SentAt).toBeNull();
  });

  it('yanıtlanan, reddedilen, 14 günden eski ya da yoksayılan talebe hiçbir şey gitmez', async () => {
    await conversation(4, { mentorReplied: true });
    const menti2 = await createMenti(tenantId);
    const menti3 = await createMenti(tenantId);
    const menti4 = await createMenti(tenantId);
    await testPrisma.conversation.create({
      data: { tenantId, mentorUserId: mentor.id, mentiUserId: menti2.id, createdAt: ago(8), rejectedAt: ago(7) },
    });
    await testPrisma.conversation.create({
      data: { tenantId, mentorUserId: mentor.id, mentiUserId: menti3.id, createdAt: ago(20) },
    });
    await testPrisma.conversation.create({
      data: { tenantId, mentorUserId: mentor.id, mentiUserId: menti4.id, createdAt: ago(11), adminDismissedAt: ago(0.5) },
    });

    const r = await runMentorResponseReminderCron(NOW);
    expect(r).toEqual({ reminder1: 0, reminder2: 0, escalated: 0, failed: 0 });
    expect(mocks.reminder).not.toHaveBeenCalled();
    expect(mocks.escalation).not.toHaveBeenCalled();
  });

  // ── Panel: liste ──────────────────────────────────────────────────────────

  it('yönetici 10+ gündür yanıtsız talebi mentör adı + e-postasıyla görür; menti kimliği ve mesaj DÖNMEZ', async () => {
    const id = await conversation(12);
    await conversation(5, { mentiId: (await createMenti(tenantId)).id }); // henüz 10 gün olmadı → listede yok
    const res = await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(res.body.thresholdDays).toBe(10);
    expect(res.body.items).toHaveLength(1);
    const item = res.body.items[0];
    expect(item.conversationId).toBe(id);
    expect(item.daysWaiting).toBe(12);
    expect(item.mentor).toEqual({ id: mentor.id, fullName: mentor.fullName, email: mentor.email });
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(menti.id);
    expect(raw).not.toContain(menti.email);
    expect(raw).not.toContain('görüşebilir');
  });

  it('yanıtlanan ve reddedilen talep listede yok', async () => {
    await conversation(12, { mentorReplied: true });
    await conversation(12, { rejected: true, mentiId: (await createMenti(tenantId)).id });
    const res = await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('başka kurumun yöneticisi bu kurumun talebini görmez (kendi kurumunda boş liste)', async () => {
    await conversation(12);
    const res = await http.get('/api/admin/stale-requests')
      .set(tenantHeaders(otherTenantId, tokenFor(otherAdmin))).expect(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('başka kurumun yöneticisi bu kurumun başlığıyla istek atamaz (üyelik yok → 403)', async () => {
    await conversation(12);
    await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId, tokenFor(otherAdmin))).expect(403);
  });

  it('mentör ve menti listeye erişemez (403); oturumsuz 401', async () => {
    await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId, tokenFor(mentor))).expect(403);
    await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId, tokenFor(menti))).expect(403);
    await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId)).expect(401);
  });

  // ── Panel: yoksay ─────────────────────────────────────────────────────────

  it('yoksay: işaret yazılır, listeden çıkar, denetim kaydı düşer; tekrar çağrı idempotent', async () => {
    const id = await conversation(12);
    await http.post(`/api/admin/stale-requests/${id}/dismiss`)
      .set(tenantHeaders(tenantId, tokenFor(admin))).send({}).expect(200);
    expect((await guards(id))?.adminDismissedAt).toBeInstanceOf(Date);
    const list = await http.get('/api/admin/stale-requests').set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(list.body.items).toHaveLength(0);
    const audit = await testPrisma.systemLog.count({ where: { category: 'AUDIT', message: 'STALE_REQUEST_DISMISSED' } });
    expect(audit).toBe(1);

    await http.post(`/api/admin/stale-requests/${id}/dismiss`)
      .set(tenantHeaders(tenantId, tokenFor(admin))).send({}).expect(200);
    expect(await testPrisma.systemLog.count({ where: { category: 'AUDIT', message: 'STALE_REQUEST_DISMISSED' } })).toBe(1);
  });

  it('başka kurumun yöneticisi bu kurumun talebini yoksayamaz (404), kayıt değişmez', async () => {
    const id = await conversation(12);
    await http.post(`/api/admin/stale-requests/${id}/dismiss`)
      .set(tenantHeaders(otherTenantId, tokenFor(otherAdmin))).send({}).expect(404);
    expect((await guards(id))?.adminDismissedAt).toBeNull();
  });

  it('mentör yoksayamaz (403); fazladan gövde alanı 400 VALIDATION', async () => {
    const id = await conversation(12);
    await http.post(`/api/admin/stale-requests/${id}/dismiss`)
      .set(tenantHeaders(tenantId, tokenFor(mentor))).send({}).expect(403);
    const bad = await http.post(`/api/admin/stale-requests/${id}/dismiss`)
      .set(tenantHeaders(tenantId, tokenFor(admin))).send({ reason: 'x' }).expect(400);
    expect(bad.body.error).toBe('VALIDATION');
    expect((await guards(id))?.adminDismissedAt).toBeNull();
  });
});
