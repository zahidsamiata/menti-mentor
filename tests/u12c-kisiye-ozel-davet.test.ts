/**
 * U-12C (KARAR-82 C) — kişiye özel, e-postaya bağlı, tek kullanımlık davet.
 * Kurum yöneticisi e-posta + rol girer → yalnız o e-postayla, bir kez, süresi içinde OTOMATİK ONAYLI
 * kayıt (form + Google/LinkedIn). Liste: bekleyen / kullanıldı / süresi doldu / iptal. İptal edilebilir.
 * NEGATİF: farklı e-posta onay almaz ve daveti tüketmez · ikinci kullanım onay almaz · iptal/süresi dolmuş
 * davet onay vermez · başka kurumun yöneticisi / üye davet gönderemez · geçersiz e-posta / fazla alan 400 ·
 * zaten üye 409 · onaysız kurum 403 · hız sınırı 429 · token ve önizleme e-postanın tamamını taşımaz.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { agent, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { resetRateLimiters } from '../src/middleware/rateLimiter.js';
import { handleOAuthCallback } from '../src/services/oauth/oauthService.js';
import type { User } from '@prisma/client';

function bearer(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): Record<string, string> {
  return { Authorization: `Bearer ${signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName })}` };
}

const PASSWORD = 'Gizli-Sifre-2026!';

describe('U-12C: kişiye özel davet', () => {
  let http: TestAgent;
  let tenantId: string;
  let slug: string;
  let admin: User;

  beforeEach(async () => {
    await cleanDb();
    resetRateLimiters();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    slug = tenant.slug;
    admin = await createAdminUser(tenantId);
  });
  afterEach(() => {
    delete process.env['PERSONAL_INVITE_RATE_RPM'];
  });

  async function invite(email: string, role: 'MENTOR' | 'MENTI' = 'MENTI') {
    const res = await http.post(`/api/tenants/${tenantId}/invitations/personal`).set(bearer(admin)).send({ email, role });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const token = new URL(res.body.invitationLink as string).searchParams.get('token')!;
    return { id: res.body.id as string, token, body: res.body };
  }

  function register(email: string, token: string, role: 'MENTOR' | 'MENTI' = 'MENTI') {
    return http.post('/api/auth/register').send({
      email, password: PASSWORD, fullName: 'Davetli Kişi', role, tenantSlug: slug, inviteToken: token, kvkkConsent: true,
    });
  }

  async function approvalOf(email: string) {
    return (await testPrisma.user.findUnique({ where: { email }, select: { approvalStatus: true } }))?.approvalStatus;
  }

  it('davet kaydı e-postayla (küçük harf) oluşur; token e-posta taşımaz; e-posta sonucu döner', async () => {
    const { id, token, body } = await invite('  Davetli.Kisi@Test.Local ');
    const row = await testPrisma.invitationLink.findUnique({ where: { id } });
    expect(row).toMatchObject({ tenantId, role: 'MENTI', email: 'davetli.kisi@test.local', usedAt: null, createdById: admin.id });
    expect(JSON.stringify(jwt.decode(token))).not.toContain('davetli');
    expect((jwt.decode(token) as { lid: string }).lid).toBe(id);
    expect(body.emailSent).toBe(false); // .local alan adı gönderilmez (isUndeliverableRecipient)
  });

  it('önizleme kişiye özel olduğunu ve MASKELİ e-postayı söyler; e-postanın tamamı dönmez', async () => {
    const { token } = await invite('davetli@test.local');
    const res = await http.get(`/api/invitations/${token}/join`).expect(200);
    expect(res.body).toMatchObject({ valid: true, personal: true, emailHint: 'd***@test.local', role: 'MENTI' });
    expect(JSON.stringify(res.body)).not.toContain('davetli@');
  });

  it('aynı e-postayla (büyük/küçük harf farkı önemsiz) kayıt APPROVED olur ve davet kullanılmış sayılır', async () => {
    const { id, token } = await invite('davetli@test.local');
    await register('Davetli@Test.Local', token).expect(201);
    expect(await approvalOf('Davetli@Test.Local')).toBe('APPROVED');
    const user = await testPrisma.user.findUnique({ where: { email: 'Davetli@Test.Local' }, select: { id: true } });
    const row = await testPrisma.invitationLink.findUnique({ where: { id } });
    expect(row?.usedAt).not.toBeNull();
    expect(row?.usedById).toBe(user?.id);

    const list = await http.get(`/api/tenants/${tenantId}/invitations`).set(bearer(admin)).expect(200);
    expect(list.body.items[0]).toMatchObject({ id, kind: 'PERSONAL', email: 'davetli@test.local', status: 'USED' });
    expect(list.body.items[0]).not.toHaveProperty('usedById');
    // kullanıldıktan sonra önizleme de kapanır
    expect((await http.get(`/api/invitations/${token}/join`)).status).toBe(401);
  });

  it('negatif: farklı e-postayla kayıt onay ALMAZ ve daveti TÜKETMEZ; sonra doğru e-posta yine çalışır', async () => {
    const { id, token } = await invite('davetli@test.local');
    await register('baskasi@test.local', token).expect(201);
    expect(await approvalOf('baskasi@test.local')).toBe('PENDING');
    expect((await testPrisma.invitationLink.findUnique({ where: { id } }))?.usedAt).toBeNull();

    await register('davetli@test.local', token).expect(201);
    expect(await approvalOf('davetli@test.local')).toBe('APPROVED');
  });

  it('negatif: tek kullanım — ikinci kayıt aynı davetle onay almaz', async () => {
    const { token } = await invite('davetli@test.local');
    await register('davetli@test.local', token).expect(201);
    // aynı token'ı bir başkası (ör. bağlantı iletildi) kullanırsa
    await register('ikinci@test.local', token).expect(201);
    expect(await approvalOf('ikinci@test.local')).toBe('PENDING');
  });

  it('negatif: yanlış rol onay vermez ve daveti tüketmez', async () => {
    const { id, token } = await invite('davetli@test.local', 'MENTI');
    await register('davetli@test.local', token, 'MENTOR').expect(201);
    expect(await approvalOf('davetli@test.local')).toBe('PENDING');
    expect((await testPrisma.invitationLink.findUnique({ where: { id } }))?.usedAt).toBeNull();
  });

  it('negatif: kayıtlı e-postayla tekrar kayıt daveti tüketmez (yanıt aynı kalır)', async () => {
    const existing = await createMentor((await createTenant()).id);
    const { id, token } = await invite(existing.email);
    await register(existing.email, token).expect(201);
    expect((await testPrisma.invitationLink.findUnique({ where: { id } }))?.usedAt).toBeNull();
  });

  it('negatif: iptal edilen davet onay vermez; önizleme 401; liste REVOKED', async () => {
    const { id, token } = await invite('davetli@test.local');
    await http.post(`/api/tenants/${tenantId}/invitations/${id}/revoke`).set(bearer(admin)).expect(200);
    expect((await http.get(`/api/invitations/${token}/join`)).status).toBe(401);
    await register('davetli@test.local', token).expect(201);
    expect(await approvalOf('davetli@test.local')).toBe('PENDING');
    const list = await http.get(`/api/tenants/${tenantId}/invitations`).set(bearer(admin)).expect(200);
    expect(list.body.items[0].status).toBe('REVOKED');
  });

  it('negatif: kayıttaki süresi dolan davet onay vermez; liste EXPIRED', async () => {
    const { id, token } = await invite('davetli@test.local');
    await testPrisma.invitationLink.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await register('davetli@test.local', token).expect(201);
    expect(await approvalOf('davetli@test.local')).toBe('PENDING');
    const list = await http.get(`/api/tenants/${tenantId}/invitations`).set(bearer(admin)).expect(200);
    expect(list.body.items[0].status).toBe('EXPIRED');
  });

  it('negatif: kullanılmış davet iptal edilemez (404)', async () => {
    const { id, token } = await invite('davetli@test.local');
    await register('davetli@test.local', token).expect(201);
    expect((await http.post(`/api/tenants/${tenantId}/invitations/${id}/revoke`).set(bearer(admin))).status).toBe(404);
  });

  it('aynı e-postaya yeniden davet öncekini iptal eder (yalnız son bağlantı çalışır)', async () => {
    const first = await invite('davetli@test.local');
    const second = await invite('davetli@test.local');
    expect((await testPrisma.invitationLink.findUnique({ where: { id: first.id } }))?.revokedAt).not.toBeNull();
    await register('davetli@test.local', first.token).expect(201);
    expect(await approvalOf('davetli@test.local')).toBe('PENDING');
    expect((await testPrisma.invitationLink.findUnique({ where: { id: second.id } }))?.usedAt).toBeNull();
  });

  it('OAuth: sağlayıcı e-postası davetle aynıysa APPROVED + tüketilir; farklıysa PENDING', async () => {
    const { id, token } = await invite('oauth-davetli@test.local');
    const other = 'oauth-baskasi@test.local';
    await handleOAuthCallback(
      { providerUserId: 'g-1', email: other, fullName: 'OAuth Başka', provider: 'GOOGLE' },
      { tenantSlug: slug, role: 'MENTI', nonce: 'n', kvkkConsent: true, inviteToken: token },
    );
    expect(await approvalOf(other)).toBe('PENDING');
    expect((await testPrisma.invitationLink.findUnique({ where: { id } }))?.usedAt).toBeNull();

    await handleOAuthCallback(
      { providerUserId: 'g-2', email: 'OAuth-Davetli@test.local', fullName: 'OAuth Davetli', provider: 'GOOGLE' },
      { tenantSlug: slug, role: 'MENTI', nonce: 'n', kvkkConsent: true, inviteToken: token },
    );
    expect(await approvalOf('OAuth-Davetli@test.local')).toBe('APPROVED');
    expect((await testPrisma.invitationLink.findUnique({ where: { id } }))?.usedAt).not.toBeNull();
  });

  it('toplu bağlantı aynen çalışır (kişiye özel değil, herkes için APPROVED; tüketilmez)', async () => {
    const res = await http.post(`/api/tenants/${tenantId}/invitations`).set(bearer(admin)).send({ role: 'MENTI' }).expect(201);
    await register('toplu1@test.local', res.body.token).expect(201);
    await register('toplu2@test.local', res.body.token).expect(201);
    expect(await approvalOf('toplu1@test.local')).toBe('APPROVED');
    expect(await approvalOf('toplu2@test.local')).toBe('APPROVED');
    const preview = await http.get(`/api/invitations/${res.body.token}/join`).expect(200);
    expect(preview.body).toMatchObject({ personal: false, emailHint: null });
  });

  it('negatif: başka kurumun yöneticisi / mentör davet gönderemez, kayıt oluşmaz', async () => {
    const otherTenant = await createTenant();
    const otherAdmin = await createAdminUser(otherTenant.id);
    const r1 = await http.post(`/api/tenants/${tenantId}/invitations/personal`).set(bearer(otherAdmin)).send({ email: 'x@test.local', role: 'MENTI' });
    expect(r1.status).toBe(403);
    const mentor = await createMentor(tenantId);
    const r2 = await http.post(`/api/tenants/${tenantId}/invitations/personal`).set(bearer(mentor)).send({ email: 'x@test.local', role: 'MENTI' });
    expect([401, 403]).toContain(r2.status);
    const r3 = await http.post(`/api/tenants/${tenantId}/invitations/personal`).send({ email: 'x@test.local', role: 'MENTI' });
    expect(r3.status).toBe(401);
    expect(await testPrisma.invitationLink.count()).toBe(0);
  });

  it('negatif: geçersiz e-posta / ADMIN rolü / fazla alan 400', async () => {
    for (const body of [
      { email: 'gecersiz', role: 'MENTI' },
      { email: 'a@test.local', role: 'ADMIN' },
      { email: 'a@test.local', role: 'MENTI', tenantId: 'baska' },
    ]) {
      const res = await http.post(`/api/tenants/${tenantId}/invitations/personal`).set(bearer(admin)).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await testPrisma.invitationLink.count()).toBe(0);
  });

  it('negatif: zaten kurum üyesi olan e-postaya davet 409', async () => {
    const mentor = await createMentor(tenantId);
    const res = await http.post(`/api/tenants/${tenantId}/invitations/personal`).set(bearer(admin)).send({ email: mentor.email.toUpperCase(), role: 'MENTI' });
    expect(res.status).toBe(409);
  });

  it('negatif: onaylanmamış kurum davet gönderemez (403)', async () => {
    await testPrisma.tenant.update({ where: { id: tenantId }, data: { verificationStatus: 'PENDING_REVIEW' } });
    const res = await http.post(`/api/tenants/${tenantId}/invitations/personal`).set(bearer(admin)).send({ email: 'a@test.local', role: 'MENTI' });
    expect(res.status).toBe(403);
  });

  it('negatif: yönetici başı dakikalık sınır 429', async () => {
    process.env['PERSONAL_INVITE_RATE_RPM'] = '1';
    await invite('bir@test.local');
    const res = await http.post(`/api/tenants/${tenantId}/invitations/personal`).set(bearer(admin)).send({ email: 'iki@test.local', role: 'MENTI' });
    expect(res.status).toBe(429);
  });
});
