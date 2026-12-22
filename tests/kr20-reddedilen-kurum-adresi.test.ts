/**
 * KR-20 — Reddedilen kurumun adresi (slug) yeniden alınabilir.
 * Önceden kayıt ucu reddedilen kurumun adresine izin veriyor ama `slug` tekil olduğu için kayıt
 * 500 ile düşüyordu; adres sorgusu da "dolu" diyordu. Reddedilmemiş kurumun adresi korunur.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type { TenantVerificationStatus } from '@prisma/client';
import { agent, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser } from './helpers/factories.js';
import { resetRateLimiters } from '../src/middleware/rateLimiter.js';

const SLUG = 'kr20-kurum';

function payload(email: string) {
  return {
    email, password: 'Test1234!', name: 'Test Admin', tenantName: 'Test Kurum',
    slug: SLUG, programTemplate: 'OZEL', kvkkConsent: true,
  };
}

describe('KR-20 — reddedilen kurumun adresi', () => {
  let http: TestAgent;
  let oldTenantId: string;

  beforeEach(async () => {
    await cleanDb();
    resetRateLimiters();
    http = agent();
    oldTenantId = (await createTenant()).id;
  });

  const setOld = (verificationStatus: TenantVerificationStatus) =>
    testPrisma.tenant.update({ where: { id: oldTenantId }, data: { slug: SLUG, verificationStatus } });

  const slugAvailable = async () => {
    const res = await http.get('/api/tenants/self-serve/check-slug').query({ slug: SLUG }).expect(200);
    return (res.body as { available: boolean }).available;
  };

  it('reddedilen kurumun adresi "boş" görünür ve yeni başvuru onu alır; eski kurum silinmez', async () => {
    await setOld('REJECTED');
    expect(await slugAvailable()).toBe(true);

    const res = await http.post('/api/tenants/self-serve/register').send(payload('yeni@dernek-ornek.org')).expect(201);
    expect((res.body as { tenant: { slug: string } }).tenant.slug).toBe(SLUG);

    const old = await testPrisma.tenant.findUnique({ where: { id: oldTenantId } });
    expect(old?.verificationStatus).toBe('REJECTED');
    expect(old?.slug).toMatch(/^__rej_kr20-kurum_\d+$/);
    expect(await slugAvailable()).toBe(false);
  });

  it.each(['APPROVED', 'PENDING_REVIEW', 'CORRECTION_REQUESTED'] as const)('%s kurumun adresi alınamaz → 409', async (status) => {
    await setOld(status);
    expect(await slugAvailable()).toBe(false);
    const res = await http.post('/api/tenants/self-serve/register').send(payload('yeni@dernek-ornek.org')).expect(409);
    expect((res.body as { error: string }).error).toBe('SLUG_MEVCUT');
    expect((await testPrisma.tenant.findUnique({ where: { id: oldTenantId } }))?.slug).toBe(SLUG);
  });

  it('kayıtlı e-postayla başvuru reddedilen kurumun adresine dokunmaz', async () => {
    await setOld('REJECTED');
    const admin = await createAdminUser((await createTenant()).id);
    await http.post('/api/tenants/self-serve/register').send(payload(admin.email)).expect(201);
    expect((await testPrisma.tenant.findUnique({ where: { id: oldTenantId } }))?.slug).toBe(SLUG);
  });
});
