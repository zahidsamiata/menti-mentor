/**
 * PILOT-A — (1) kullanıcı kayıtta ad soyadını girer ve sonra kendi adını düzeltebilir,
 * (2) giriş sayfası yalnız yapılandırılmış OAuth sağlayıcılarını gösterir
 * (`GET /api/auth/providers`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createUser } from './helpers/factories.js';
import { config } from '../src/config.js';
import type { Tenant } from '@prisma/client';

describe('PILOT-A: kayıtta ad soyad', () => {
  let http: TestAgent;
  let tenant: Tenant;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenant = await createTenant();
  });

  const body = (fullName: unknown, email: string) => ({
    email, password: 'Test1234!', fullName, role: 'MENTI', tenantSlug: tenant.slug, kvkkConsent: true,
  });

  it('girilen ad (kırpılmış) kaydedilir — e-posta önekinden türetilmez', async () => {
    await http.post('/api/auth/register').send(body('  Ayşe   Çağlar ', 'ayse99@test.local')).expect(201);
    const u = await testPrisma.user.findFirst({ where: { email: 'ayse99@test.local' } });
    expect(u!.fullName).toBe('Ayşe Çağlar');
  });

  it('negatif: rakam içeren ya da eksik ad 400 VALIDATION döner, kullanıcı oluşmaz', async () => {
    for (const [name, email] of [['ayse99', 'a1@test.local'], [undefined, 'a2@test.local'], ['A', 'a3@test.local']] as const) {
      const res = await http.post('/api/auth/register').send(body(name, email));
      expect(res.status, String(name)).toBe(400);
      expect(res.body.error).toBe('VALIDATION');
      expect(await testPrisma.user.count({ where: { email } })).toBe(0);
    }
  });
});

describe('PILOT-A: kullanıcı kendi adını düzenler', () => {
  let http: TestAgent;
  let tenant: Tenant;
  let userId: string;
  let otherId: string;
  let token: string;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenant = await createTenant();
    const user = await createUser({ tenantId: tenant.id, role: 'MENTI', approvalStatus: 'APPROVED' });
    const other = await createUser({ tenantId: tenant.id, role: 'MENTI', approvalStatus: 'APPROVED' });
    userId = user.id;
    otherId = other.id;
    token = (await loginAs(http, user.email, user.rawPassword)).accessToken;
  });

  it('PATCH /api/users/me/profile: geçerli ad kaydedilir', async () => {
    const res = await http
      .patch('/api/users/me/profile')
      .set(tenantHeaders(tenant.id, token))
      .send({ fullName: 'İlker Öztürk-Şahin' })
      .expect(200);
    expect(res.body.fullName).toBe('İlker Öztürk-Şahin');
    expect((await testPrisma.user.findUnique({ where: { id: userId } }))!.fullName).toBe('İlker Öztürk-Şahin');
  });

  it('negatif: PATCH /api/users/me/profile geçersiz ad → 400 VALIDATION, ad değişmez', async () => {
    const before = (await testPrisma.user.findUnique({ where: { id: userId } }))!.fullName;
    const res = await http
      .patch('/api/users/me/profile')
      .set(tenantHeaders(tenant.id, token))
      .send({ fullName: 'x1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION');
    expect((await testPrisma.user.findUnique({ where: { id: userId } }))!.fullName).toBe(before);
  });

  it('POST /api/users/profile/complete: onboarding adı günceller', async () => {
    await http
      .post('/api/users/profile/complete')
      .set(tenantHeaders(tenant.id, token))
      .send({ sector: 'Teknoloji', skills: [], experienceYears: 1, fullName: 'Zeynep Ilgın' })
      .expect(200);
    expect((await testPrisma.user.findUnique({ where: { id: userId } }))!.fullName).toBe('Zeynep Ilgın');
  });

  it('negatif: başkasının adı değiştirilemez (gövdede kimlik kabul edilmez, admin ucu 403)', async () => {
    const otherBefore = (await testPrisma.user.findUnique({ where: { id: otherId } }))!.fullName;

    const viaBody = await http
      .patch('/api/users/me/profile')
      .set(tenantHeaders(tenant.id, token))
      .send({ id: otherId, fullName: 'Ele Geçirilmiş' });
    expect(viaBody.status).toBe(400); // .strict(): bilinmeyen `id` alanı reddedilir

    const viaAdmin = await http
      .patch(`/api/users/${otherId}`)
      .set(tenantHeaders(tenant.id, token))
      .send({ fullName: 'Ele Geçirilmiş' });
    expect(viaAdmin.status).toBe(403);

    expect((await testPrisma.user.findUnique({ where: { id: otherId } }))!.fullName).toBe(otherBefore);
  });
});

describe('PILOT-A: GET /api/auth/providers', () => {
  const original = structuredClone(config.oauth);

  afterEach(() => {
    config.oauth.google = { ...original.google };
    config.oauth.linkedin = { ...original.linkedin };
  });

  it('kimliksiz erişilir; yalnız boolean döner (sır sızmaz)', async () => {
    config.oauth.google = { ...original.google, clientId: 'gid', clientSecret: 'gizli-deger' };
    config.oauth.linkedin = { ...original.linkedin, clientId: '', clientSecret: '' };
    const res = await agent().get('/api/auth/providers').expect(200);
    expect(res.body).toEqual({ google: true, linkedin: false });
    expect(JSON.stringify(res.body)).not.toContain('gizli-deger');
  });

  it('negatif: kimlik var ama sır yoksa sağlayıcı kapalı sayılır', async () => {
    config.oauth.google = { ...original.google, clientId: 'gid', clientSecret: '' };
    config.oauth.linkedin = { ...original.linkedin, clientId: '', clientSecret: 'x' };
    const res = await agent().get('/api/auth/providers').expect(200);
    expect(res.body).toEqual({ google: false, linkedin: false });
  });
});
