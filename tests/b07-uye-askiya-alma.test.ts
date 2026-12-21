/**
 * B-07 — kurum yöneticisi üyeyi askıya alır / yeniden etkinleştirir.
 *  - POST /api/admin/users/:id/suspend → User.isActive=false, refresh token'lar silinir, AUDIT izi.
 *  - Askıdaki üye: giriş 403 HESAP_PASIF, elindeki anahtarla kurum isteği 401.
 *  - POST /api/admin/users/:id/reactivate → tekrar giriş yapar.
 *  - NEGATİF: mentör/menti 403 · başka kurumun yöneticisi 404 · kendini askıya alma 400 ·
 *    son yönetici 400 (komşu uç PATCH /api/users/:id { isActive:false } da aynı korumayı uygular).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor, createMenti } from './helpers/factories.js';

async function waitForAuditLog(message: string, tries = 30) {
  for (let i = 0; i < tries; i++) {
    const log = await testPrisma.systemLog.findFirst({ where: { category: 'AUDIT', message }, orderBy: { createdAt: 'desc' } });
    if (log) return log;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

describe('B-07: üyeyi askıya al / yeniden etkinleştir', () => {
  let http: TestAgent;
  let tenantId: string;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;
  let adminToken: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    admin = await createAdminUser(tenantId);
    adminToken = (await loginAs(http, admin.email, admin.rawPassword)).accessToken;
    mentor = await createMentor(tenantId);
  });

  it('askıya alınan üye giriş yapamaz, elindeki anahtar reddedilir; yeniden etkinleştirince girer', async () => {
    const mentorHttp = agent();
    const mentorToken = (await loginAs(mentorHttp, mentor.email, mentor.rawPassword)).accessToken;

    const res = await http.post(`/api/admin/users/${mentor.id}/suspend`).set(tenantHeaders(tenantId, adminToken));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, isActive: false });

    const after = await testPrisma.user.findUnique({ where: { id: mentor.id }, select: { isActive: true } });
    expect(after?.isActive).toBe(false);
    expect(await testPrisma.refreshToken.count({ where: { userId: mentor.id } })).toBe(0);

    const log = await waitForAuditLog('MEMBER_SUSPENDED');
    expect(log).not.toBeNull();
    expect(JSON.stringify(log?.meta ?? {})).not.toContain(mentor.email);

    // Elindeki erişim anahtarı bir sonraki kurum isteğinde reddedilir.
    const me = await mentorHttp.get('/api/meetings').set(tenantHeaders(tenantId, mentorToken));
    expect(me.status).toBe(401);
    // Yeniden giriş kapalı.
    const login = await agent().post('/api/auth/login').send({ email: mentor.email, password: mentor.rawPassword });
    expect(login.status).toBe(403);
    expect(login.body.error).toBe('HESAP_PASIF');

    const again = await http.post(`/api/admin/users/${mentor.id}/suspend`).set(tenantHeaders(tenantId, adminToken));
    expect(again.status).toBe(409);

    const re = await http.post(`/api/admin/users/${mentor.id}/reactivate`).set(tenantHeaders(tenantId, adminToken));
    expect(re.status).toBe(200);
    expect(re.body).toEqual({ ok: true, isActive: true });
    await agent().post('/api/auth/login').send({ email: mentor.email, password: mentor.rawPassword }).expect(200);
  });

  it('NEGATİF: mentör / menti askıya alma ucunu çağıramaz (403), durum değişmez', async () => {
    const menti = await createMenti(tenantId);
    const mentiToken = (await loginAs(agent(), menti.email, menti.rawPassword)).accessToken;
    const res = await agent().post(`/api/admin/users/${mentor.id}/suspend`).set(tenantHeaders(tenantId, mentiToken));
    expect(res.status).toBe(403);
    const after = await testPrisma.user.findUnique({ where: { id: mentor.id }, select: { isActive: true } });
    expect(after?.isActive).toBe(true);
  });

  it('NEGATİF: başka kurumun yöneticisi bu kurumun üyesini askıya alamaz (404)', async () => {
    const otherTenantId = (await createTenant()).id;
    const otherAdmin = await createAdminUser(otherTenantId);
    const otherToken = (await loginAs(agent(), otherAdmin.email, otherAdmin.rawPassword)).accessToken;
    const res = await agent().post(`/api/admin/users/${mentor.id}/suspend`).set(tenantHeaders(otherTenantId, otherToken));
    expect(res.status).toBe(404);
    const after = await testPrisma.user.findUnique({ where: { id: mentor.id }, select: { isActive: true } });
    expect(after?.isActive).toBe(true);
  });

  it('NEGATİF: yönetici kendini askıya alamaz (400); komşu uç PATCH /users/:id de aynı', async () => {
    const res = await http.post(`/api/admin/users/${admin.id}/suspend`).set(tenantHeaders(tenantId, adminToken));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('KENDINI_ASKIYA_ALAMAZ');
    const patch = await http.patch(`/api/users/${admin.id}`).set(tenantHeaders(tenantId, adminToken)).send({ isActive: false });
    expect(patch.status).toBe(400);
    expect(patch.body.error).toBe('KENDINI_ASKIYA_ALAMAZ');
    const after = await testPrisma.user.findUnique({ where: { id: admin.id }, select: { isActive: true } });
    expect(after?.isActive).toBe(true);
  });

  it('NEGATİF: son yönetici askıya alınamaz (400 SON_ADMIN); ikinci yönetici varken alınabilir', async () => {
    const admin2 = await createAdminUser(tenantId);
    const admin2Token = (await loginAs(agent(), admin2.email, admin2.rawPassword)).accessToken;
    // İki aktif yönetici varken admin2, admin'i askıya alabilir.
    await agent().post(`/api/admin/users/${admin.id}/suspend`).set(tenantHeaders(tenantId, admin2Token)).expect(200);
    // Artık admin2 kurumun son aktif yöneticisi. Kendini askıya alma kuralı uç üzerinden zaten
    // önce devreye girdiği için son-yönetici kuralı servis düzeyinde (başka bir aktör adına) sınanır.
    const { checkSuspensionAllowed } = await import('../src/services/memberSuspension.js');
    const check = await checkSuspensionAllowed('baska-aktor', admin2.id, tenantId);
    expect(check).toMatchObject({ ok: false, error: 'SON_ADMIN' });
  });
});
