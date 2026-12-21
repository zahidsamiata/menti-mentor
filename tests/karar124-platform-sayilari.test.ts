/**
 * KARAR-124 C — platform panelindeki mentör/menti sayıları iki sayı birden döner:
 * "kişi" (en az bir kurumda aktif MENTOR/MENTI üyeliği olan tekil kullanıcı) ve
 * "üyelik" (aktif kurum-rol çifti — kurum panellerinin toplamıyla tutarlı).
 * Kaynak TenantMembership.role'dür; User.role (kişi-genel) sayıma girmez.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken, PLATFORM_AUDIENCE } from '../src/middleware/jwtAuth.js';

function platformCookie(): string {
  const token = signToken(
    { sub: 'platform-admin', tenantId: '__platform__', role: 'ADMIN', fullName: 'Platform Yöneticisi', isPlatformAdmin: true },
    { audience: PLATFORM_AUDIENCE },
  );
  return `platform_token=${encodeURIComponent(token)}`;
}

describe('KARAR-124 C: platform mentör/menti sayıları (kişi · üyelik)', () => {
  beforeEach(async () => {
    await cleanDb();
    const tenantA = await createTenant();
    const tenantB = await createTenant();
    // A'da mentör olan kişi B'de de mentör (aynı kişi, iki üyelik).
    const twoTenantMentor = await createMentor(tenantA.id);
    await testPrisma.tenantMembership.create({ data: { userId: twoTenantMentor.id, tenantId: tenantB.id, role: 'MENTOR' } });
    await createMentor(tenantB.id);
    // A'da menti olan kişi B'de mentör — iki grupta da kişi olarak sayılır.
    const mixed = await createMenti(tenantA.id);
    await testPrisma.tenantMembership.create({ data: { userId: mixed.id, tenantId: tenantB.id, role: 'MENTOR' } });
    await createMenti(tenantB.id);
  });

  it('GET /api/platform/stats → mentors/mentis tekil kişi, *Memberships kurum-rol çifti', async () => {
    const res = await agent().get('/api/platform/stats').set('Cookie', platformCookie()).expect(200);
    expect(res.body.totals.mentors).toBe(3);
    expect(res.body.totals.mentorMemberships).toBe(4);
    expect(res.body.totals.mentis).toBe(2);
    expect(res.body.totals.mentiMemberships).toBe(2);
  });

  it('GET /api/super-admin/dashboard → aynı iki sayı (aktif kullanıcılar)', async () => {
    const res = await agent().get('/api/super-admin/dashboard').set('Cookie', platformCookie()).expect(200);
    expect(res.body.platform.totalMentors).toBe(3);
    expect(res.body.platform.totalMentorMemberships).toBe(4);
    expect(res.body.platform.totalMentis).toBe(2);
    expect(res.body.platform.totalMentiMemberships).toBe(2);
  });
});
