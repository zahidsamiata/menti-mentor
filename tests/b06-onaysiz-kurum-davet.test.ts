/**
 * B-06 — Onaylanmamış kurum (PENDING_REVIEW **ve** CORRECTION_REQUESTED) davet üretemez, davet linki
 * kayda götürmez, form/OAuth kaydı açılmaz. Eskiden yalnız PENDING_REVIEW kontrol ediliyordu:
 * düzeltme istenen kurum davet üretip davetliyi APPROVED olarak içeri alabiliyordu.
 * Komşu kapılar: `isTenantSuspended` (dondurulmuş / reddedilmiş) — aynı uçlarda zaten vardı.
 * Bağımsız inceleme ek bulgusu: yönetici yazma uçları (POST /api/users, approve, promote-admin, role)
 * da aynı kapıyı uygular — aksi hâlde onaysız kurum yöneticisi davetsiz onaylı üye üretebiliyordu.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { handleOAuthCallback } from '../src/services/oauth/oauthService.js';
import { isTenantVerified } from '../src/middleware/tenantSuspension.js';

function inviteFor(tenantId: string, role: 'MENTOR' | 'MENTI'): string {
  return jwt.sign({ tenantId, role, type: 'invitation', typ: 'invitation' }, process.env['JWT_SECRET'] as string, { expiresIn: '1h' });
}

const NOT_VERIFIED = ['PENDING_REVIEW', 'CORRECTION_REQUESTED'] as const;

describe('B-06: isTenantVerified (saf karar)', () => {
  it('yalnız AUTO_APPROVED ve APPROVED onaylıdır', () => {
    expect(isTenantVerified('AUTO_APPROVED')).toBe(true);
    expect(isTenantVerified('APPROVED')).toBe(true);
    expect(isTenantVerified('PENDING_REVIEW')).toBe(false);
    expect(isTenantVerified('CORRECTION_REQUESTED')).toBe(false);
    expect(isTenantVerified('REJECTED')).toBe(false);
  });
});

describe.each(NOT_VERIFIED)('B-06: %s kurum', (status) => {
  let http: TestAgent;
  beforeEach(async () => {
    await cleanDb();
    http = agent();
  });

  it('yönetici davet linki üretemez (403 TENANT_ONAY_BEKLENIYOR), kayıt oluşmaz', async () => {
    const tenant = await createTenant({ verificationStatus: status });
    const admin = await createAdminUser(tenant.id);
    const token = signToken({ sub: admin.id, tenantId: tenant.id, role: 'ADMIN', fullName: admin.fullName });
    const res = await http
      .post(`/api/tenants/${tenant.id}/invitations`)
      .set('Authorization', `Bearer ${token}`)
      .send({ role: 'MENTI' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('TENANT_ONAY_BEKLENIYOR');
    expect(await testPrisma.invitationLink.count({ where: { tenantId: tenant.id } })).toBe(0);
  });

  it('önceden üretilmiş davet linki kayda götürmez (GET /join → 403)', async () => {
    const tenant = await createTenant({ verificationStatus: status });
    const res = await http.get(`/api/invitations/${inviteFor(tenant.id, 'MENTI')}/join`);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('TENANT_ONAY_BEKLENIYOR');
    expect(res.body.valid).toBe(false);
  });

  it('geçerli davetle form kaydı açılmaz (403), kullanıcı oluşmaz', async () => {
    const tenant = await createTenant({ verificationStatus: status });
    const email = `b06-form-${status.toLowerCase()}@test.local`;
    const res = await http.post('/api/auth/register').send({
      email,
      password: 'Test1234!',
      fullName: 'Davetli Kişi',
      role: 'MENTI',
      tenantSlug: tenant.slug,
      kvkkConsent: true,
      inviteToken: inviteFor(tenant.id, 'MENTI'),
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('TENANT_ONAY_BEKLENIYOR');
    expect(await testPrisma.user.count({ where: { email } })).toBe(0);
  });

  it('geçerli davetle OAuth kaydı açılmaz', async () => {
    const tenant = await createTenant({ verificationStatus: status });
    const email = `b06-oauth-${status.toLowerCase()}@test.local`;
    await expect(
      handleOAuthCallback(
        { providerUserId: `g-${email}`, email, fullName: 'OAuth Davetli', provider: 'GOOGLE' },
        { tenantSlug: tenant.slug, role: 'MENTI', nonce: 'n', kvkkConsent: true, inviteToken: inviteFor(tenant.id, 'MENTI') },
      ),
    ).rejects.toMatchObject({ code: 'TENANT_ONAY_BEKLENIYOR' });
    expect(await testPrisma.user.count({ where: { email } })).toBe(0);
  });
});

describe('B-06: onaylı kurumda (pozitif kontrol) davet akışı çalışır', () => {
  beforeEach(async () => { await cleanDb(); });

  it('APPROVED kurum davet üretir ve davet linki geçerlidir', async () => {
    const http = agent();
    const tenant = await createTenant({ verificationStatus: 'APPROVED' });
    const admin = await createAdminUser(tenant.id);
    const token = signToken({ sub: admin.id, tenantId: tenant.id, role: 'ADMIN', fullName: admin.fullName });
    const inv = await http
      .post(`/api/tenants/${tenant.id}/invitations`)
      .set('Authorization', `Bearer ${token}`)
      .send({ role: 'MENTI' });
    expect(inv.status).toBe(201);
    const join = await http.get(`/api/invitations/${inv.body.token as string}/join`);
    expect(join.status).toBe(200);
    expect(join.body.valid).toBe(true);
  });
});

describe.each(NOT_VERIFIED)('B-06: %s kurumda yönetici yazma uçları', (status) => {
  let http: TestAgent;
  let tenantId: string;
  let headers: Record<string, string>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant({ verificationStatus: status })).id;
    const admin = await createAdminUser(tenantId);
    headers = tenantHeaders(tenantId, signToken({ sub: admin.id, tenantId, role: 'ADMIN', fullName: admin.fullName }));
  });

  it('POST /api/users ile üye (ADMIN dahil) açılamaz (403), kullanıcı oluşmaz', async () => {
    for (const role of ['ADMIN', 'MENTI'] as const) {
      const email = `b06-create-${role.toLowerCase()}-${status.toLowerCase()}@test.local`;
      const res = await http.post('/api/users').set(headers).send({ role, email, fullName: 'Doğrudan Üye' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('TENANT_ONAY_BEKLENIYOR');
      expect(await testPrisma.user.count({ where: { email } })).toBe(0);
    }
  });

  it('bekleyen üye onaylanamaz (403), PENDING kalır', async () => {
    const pending = await createUser({ tenantId, role: 'MENTI', approvalStatus: 'PENDING' });
    const res = await http.post(`/api/admin/users/${pending.id}/approve`).set(headers);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('TENANT_ONAY_BEKLENIYOR');
    const after = await testPrisma.user.findUnique({ where: { id: pending.id }, select: { approvalStatus: true } });
    expect(after?.approvalStatus).toBe('PENDING');
  });

  it('yönetici atama ve rol değiştirme yapılamaz (403), roller değişmez', async () => {
    const member = await createUser({ tenantId, role: 'MENTI', approvalStatus: 'PENDING' });
    const promote = await http.post(`/api/admin/users/${member.id}/promote-admin`).set(headers);
    expect(promote.status).toBe(403);
    const role = await http.post(`/api/admin/users/${member.id}/role`).set(headers).send({ role: 'MENTOR' });
    expect(role.status).toBe(403);
    const m = await testPrisma.tenantMembership.findUnique({
      where: { userId_tenantId: { userId: member.id, tenantId } }, select: { role: true },
    });
    expect(m?.role).toBe('MENTI');
  });
});

describe('B-06: onaylı kurumda (pozitif kontrol) yönetici yazma uçları çalışır', () => {
  beforeEach(async () => { await cleanDb(); });

  it('APPROVED kurumda POST /api/users 201 ve bekleyen üye onaylanır', async () => {
    const http = agent();
    const tenantId = (await createTenant({ verificationStatus: 'APPROVED' })).id;
    const admin = await createAdminUser(tenantId);
    const headers = tenantHeaders(tenantId, signToken({ sub: admin.id, tenantId, role: 'ADMIN', fullName: admin.fullName }));
    const created = await http.post('/api/users').set(headers).send({ role: 'MENTI', email: 'b06-ok@test.local', fullName: 'Onaylı Kurum Üyesi' });
    expect(created.status).toBe(201);
    const pending = await createUser({ tenantId, role: 'MENTI', approvalStatus: 'PENDING' });
    const res = await http.post(`/api/admin/users/${pending.id}/approve`).set(headers);
    expect(res.status).toBe(200);
  });
});
