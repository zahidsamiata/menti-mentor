/**
 * GUV · Yönetici "Mentöre mesaj" (POST /api/admin/users/:id/nudge) e-posta sonucunu yok saymaz.
 *
 * Eski açık: e-posta gönderilemese de uç `{ ok: true }` dönüyordu → ön yüz "Mesaj gönderildi ✓"
 * gösteriyordu ve başarısız deneme 24 saatlik limiti harcıyordu.
 * Yeni: gönderilemezse 502 `{ error: 'EPOSTA_GONDERILEMEDI', delivered: false }`, limit harcanmaz
 * (denetim izi NUDGE_FAILED olarak yazılır); gönderilirse 200 `{ delivered: true }`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

const sendNudgeReminderEmail = vi.fn(async (): Promise<boolean> => true);
vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendNudgeReminderEmail: () => sendNudgeReminderEmail(),
}));

function authAs(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): Record<string, string> {
  return tenantHeaders(u.tenantId, signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName }));
}

describe('GUV · nudge e-posta teslim sonucu', () => {
  let http: TestAgent;
  let admin: User;
  let mentor: User;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    sendNudgeReminderEmail.mockReset();
    const tenant = await createTenant();
    admin = await createAdminUser(tenant.id);
    mentor = await createMentor(tenant.id);
  });

  const auditCount = (message: string) =>
    testPrisma.systemLog.count({
      where: { category: 'AUDIT', message, meta: { path: ['targetUserId'], equals: mentor.id } },
    });

  it('e-posta gönderilemezse 502 + delivered:false; limit harcanmaz, ikinci deneme 429 DEĞİL', async () => {
    sendNudgeReminderEmail.mockResolvedValue(false);
    const res = await http.post(`/api/admin/users/${mentor.id}/nudge`).set(authAs(admin)).send({}).expect(502);
    expect(res.body).toMatchObject({ error: 'EPOSTA_GONDERILEMEDI', delivered: false });
    expect(res.body.ok).toBeUndefined();
    expect(await auditCount('NUDGE_SENT')).toBe(0);
    expect(await auditCount('NUDGE_FAILED')).toBe(1);

    // E-posta sunucusu düzeldi → yönetici aynı gün yeniden deneyebilir.
    sendNudgeReminderEmail.mockResolvedValue(true);
    const retry = await http.post(`/api/admin/users/${mentor.id}/nudge`).set(authAs(admin)).send({}).expect(200);
    expect(retry.body).toMatchObject({ ok: true, delivered: true, targetUserId: mentor.id });
  });

  it('e-posta gönderilirse 200 + delivered:true; aynı gün ikinci dürtme 429', async () => {
    sendNudgeReminderEmail.mockResolvedValue(true);
    await http.post(`/api/admin/users/${mentor.id}/nudge`).set(authAs(admin)).send({}).expect(200);
    expect(await auditCount('NUDGE_SENT')).toBe(1);
    await http.post(`/api/admin/users/${mentor.id}/nudge`).set(authAs(admin)).send({}).expect(429);
    expect(sendNudgeReminderEmail).toHaveBeenCalledTimes(1);
  });
});
