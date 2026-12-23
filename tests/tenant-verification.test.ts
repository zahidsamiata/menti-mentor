/**
 * Tenant Kayıt Doğrulama Testleri (İŞ 3)
 *
 * Kapsam:
 *  - Kurum domain'i → PENDING_REVIEW (alan adı kurum kanıtı sayılmaz)
 *  - .edu.tr → PENDING_REVIEW
 *  - Generic e-posta → PENDING_REVIEW
 *  - PENDING_REVIEW tenant davet gönderemiyor (backend guard)
 *  - PENDING_REVIEW tenant'a kullanıcı kaydı engellenmiş
 *  - Platform admin onaylayınca APPROVED
 *  - Reddedilen slug tekrar kullanılabiliyor
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { agent, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant } from './helpers/factories.js';
import { signToken, PLATFORM_AUDIENCE } from '../src/middleware/jwtAuth.js';

// E-4 karantina: GET /api/super-admin/tenants/pending karantinada (410). Bu dosya o ucun handler davranışını korumaya
// devam eder — kapı ortam değişkeniyle yeniden açılır (vitest pool=forks: her dosya ayrı süreç,
// değişken başka dosyaya sızmaz). Kapının kendisi `e4-karantina.test.ts`'te test edilir.
process.env['QUARANTINE_REOPEN'] = 'super-admin-tenants-pending';

// Platform cookie'si path:'/api/platform' kısıtlıdır; super-admin isteklerine
// agent otomatik göndermez. signToken() ile doğrudan token üretip set ediyoruz.
function makePlatformCookie(): string {
  const token = signToken(
    {
      sub: 'platform-admin',
      tenantId: '__platform__',
      role: 'ADMIN',
      fullName: 'Platform Yöneticisi',
      isPlatformAdmin: true,
    },
    { audience: PLATFORM_AUDIENCE },
  );
  return `platform_token=${encodeURIComponent(token)}`;
}

// ─── Yardımcı: selfServeRegister isteği ──────────────────────────────────────

function selfServeRegisterPayload(email: string, slug?: string) {
  return {
    email,
    password: 'Test1234!',
    name: 'Test Admin',
    tenantName: `Test Kurum ${Date.now()}`,
    slug: slug ?? `test-kurum-${Date.now()}`,
    programTemplate: 'OZEL',
    kvkkConsent: true,
    institutionRole: 'Kulüp Başkanı',
    verificationNote: 'https://instagram.com/testkulup',
  };
}

describe('Tenant Verification: Domain Sınıflandırma', () => {
  let http: TestAgent;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
  });

  it('kurumsal görünen domain ile kayıt da → PENDING_REVIEW', async () => {
    const res = await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload('admin@dernekadi.org'))
      .expect(201);

    expect(res.body.tenant.verificationStatus).toBe('PENDING_REVIEW');
    expect(res.body.message).toContain('inceleyecektir');
  });

  it('.edu.tr ile kayıt → PENDING_REVIEW', async () => {
    const res = await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload('baskan@kulup.istanbul.edu.tr'))
      .expect(201);

    expect(res.body.tenant.verificationStatus).toBe('PENDING_REVIEW');
    expect(res.body.message).toContain('inceleyecektir');
  });

  it('gmail ile kayıt → PENDING_REVIEW', async () => {
    const res = await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload('admin@gmail.com'))
      .expect(201);

    expect(res.body.tenant.verificationStatus).toBe('PENDING_REVIEW');
  });
});

describe('Tenant Verification: PENDING_REVIEW Kısıtlamaları', () => {
  let http: TestAgent;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
  });

  it('PENDING_REVIEW tenant davet gönderemiyor (backend guard)', async () => {
    // Kayıt: gmail → PENDING_REVIEW
    const reg = await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload('admin@gmail.com'))
      .expect(201);

    const { tenant, accessToken } = reg.body as { tenant: { id: string }; accessToken: string };

    const invRes = await http
      .post(`/api/tenants/${tenant.id}/invitations`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ role: 'MENTOR' })
      .expect(403);

    expect(invRes.body.error).toBe('TENANT_ONAY_BEKLENIYOR');
  });

  it('PENDING_REVIEW tenant slug\'ına kullanıcı kaydı engellenmiş', async () => {
    // Farklı bir tenant oluştur — PENDING_REVIEW
    const pendingTenant = await createTenant({ verificationStatus: 'PENDING_REVIEW' });

    const res = await http
      .post('/api/auth/register')
      .send({
        email: 'newuser@test.local',
        password: 'Test1234!',
        fullName: 'Yeni Kullanıcı',
        role: 'MENTI',
        tenantSlug: pendingTenant.slug,
        kvkkConsent: true,
      })
      .expect(403);

    expect(res.body.error).toBe('TENANT_ONAY_BEKLENIYOR');
  });
});

describe('Tenant Verification: Platform Admin Onay/Red', () => {
  let http: TestAgent;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
  });

  it('platform admin onaylayınca verificationStatus APPROVED olur', async () => {
    const reg = await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload('admin@gmail.com'))
      .expect(201);

    const tenantId = (reg.body as { tenant: { id: string } }).tenant.id;

    const verifyRes = await http
      .patch(`/api/super-admin/tenants/${tenantId}/verify`)
      .set('Cookie', makePlatformCookie())
      .send({ action: 'approve' })
      .expect(200);

    expect(verifyRes.body.tenant.verificationStatus).toBe('APPROVED');
  });

  it('reddedilen tenant slug\'ı serbest bırakılır — aynı slug yeniden kullanılabilir', async () => {
    const originalSlug = `test-slug-${Date.now()}`;

    const reg = await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload('admin@gmail.com', originalSlug))
      .expect(201);

    const tenantId = (reg.body as { tenant: { id: string } }).tenant.id;

    await http
      .patch(`/api/super-admin/tenants/${tenantId}/verify`)
      .set('Cookie', makePlatformCookie())
      .send({ action: 'reject', note: 'Kanıt yetersiz' })
      .expect(200);

    // Slug artık serbest — DB'de slug değişti
    const rejectedTenant = await testPrisma.tenant.findUnique({ where: { id: tenantId } });
    expect(rejectedTenant?.slug).not.toBe(originalSlug);
    expect(rejectedTenant?.slug).toContain('__rej_');

    // Aynı slug ile yeni kayıt başarılı olmalı
    const newEmail = `newadmin${Date.now()}@yenidernek.org`;
    const newReg = await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload(newEmail, originalSlug))
      .expect(201);

    expect(newReg.body.tenant.slug).toBe(originalSlug);
  });

  it('pending tenant listesi platform admin tarafından görülebilir', async () => {
    await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload('admin1@gmail.com'))
      .expect(201);

    await http
      .post('/api/tenants/self-serve/register')
      .send(selfServeRegisterPayload('admin2@gmail.com'))
      .expect(201);

    const listRes = await http
      .get('/api/super-admin/tenants/pending')
      .set('Cookie', makePlatformCookie())
      .expect(200);

    expect(listRes.body.total).toBeGreaterThanOrEqual(2);
    for (const t of listRes.body.items as { verificationStatus: string }[]) {
      expect(t.verificationStatus).toBe('PENDING_REVIEW');
    }
  });
});
