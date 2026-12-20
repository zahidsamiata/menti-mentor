/**
 * K2 — OAuth kvkkConsentAt regresyon testi (KVKK Md.5, ispat yükü).
 *
 * Açık: OAuth ile oluşturulan kullanıcıda `kvkkConsentAt` set edilmiyordu (NULL kalıyordu) —
 * local register / self-serve `new Date()` ile set ederken OAuth yolu atlıyordu. KVKK Md.5
 * rıza anının kanıtlanmasını gerektirir. Bu test, OAuth yeni-kullanıcı yolunda rıza anının
 * yazıldığını doğrular ve açığın geri gelmesini önler (regression guard).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { handleOAuthCallback, OAUTH_CONSENT_REQUIRED_CODE } from '../src/services/oauth/oauthService.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant } from './helpers/factories.js';
import type { Tenant } from '@prisma/client';

describe('OAuth — yeni kullanıcıda kvkkConsentAt set edilir (K2)', () => {
  let tenant: Tenant;

  beforeEach(async () => {
    await cleanDb();
    tenant = await createTenant();
  });

  it('OAuth ile oluşturulan yeni kullanıcının kvkkConsentAt değeri NULL değildir', async () => {
    const email = `oauth-yeni-${Date.now()}@test.local`;

    const result = await handleOAuthCallback(
      { providerUserId: 'g-123', email, fullName: 'OAuth Test', provider: 'GOOGLE' },
      { tenantSlug: tenant.slug, role: 'MENTI', nonce: 'test-nonce', kvkkConsent: true },
    );
    expect(result.isNewUser).toBe(true);

    const user = await testPrisma.user.findUnique({
      where: { email },
      select: { kvkkConsentAt: true, authProvider: true },
    });
    expect(user).not.toBeNull();
    expect(user?.authProvider).toBe('GOOGLE');
    // Asıl güvence: rıza anı yazıldı (local register deseniyle aynı).
    expect(user?.kvkkConsentAt).not.toBeNull();
    expect(user?.kvkkConsentAt).toBeInstanceOf(Date);
  });

  // Davet token'ı OLMAYAN OAuth yeni kullanıcı PENDING yazılır. ⚠️ GÜNCELLEME (2026-09-25, U-06):
  // davetli OAuth kaydı artık APPROVED olur — bkz. tests/oauth-invite-approval.test.ts.
  it('OAuth yeni kullanıcı APPROVED DEĞİL → PENDING kalır (LOCAL fix OAuth\'u etkilemez)', async () => {
    const email = `oauth-pending-${Date.now()}@test.local`;

    await handleOAuthCallback(
      { providerUserId: 'g-456', email, fullName: 'OAuth Pending', provider: 'GOOGLE' },
      { tenantSlug: tenant.slug, role: 'MENTI', nonce: 'test-nonce', kvkkConsent: true },
    );

    const user = await testPrisma.user.findUnique({
      where: { email },
      select: { approvalStatus: true },
    });
    expect(user?.approvalStatus).toBe('PENDING');
  });

  // GUV: onay kayıt sayfasındaki KVKK kutusundan imzalı state'e gelir; yoksa YENİ hesap açılmaz.
  it('KVKK onayı olmayan state ile yeni kullanıcı OLUŞMAZ (KVKK_ONAYI_GEREKLI), hesap açılmaz', async () => {
    const email = `oauth-onaysiz-${Date.now()}@test.local`;

    await expect(
      handleOAuthCallback(
        { providerUserId: 'g-789', email, fullName: 'OAuth Onaysiz', provider: 'GOOGLE' },
        { tenantSlug: tenant.slug, role: 'MENTI', nonce: 'test-nonce' },
      ),
    ).rejects.toMatchObject({ code: OAUTH_CONSENT_REQUIRED_CODE });

    expect(await testPrisma.user.count({ where: { email } })).toBe(0);
  });

  it('mevcut OAuth hesabı KVKK onayı olmadan da giriş yapar (giriş sayfası)', async () => {
    const email = `oauth-mevcut-${Date.now()}@test.local`;
    const p = { providerUserId: 'g-321', email, fullName: 'OAuth Mevcut', provider: 'GOOGLE' as const };
    await handleOAuthCallback(p, { tenantSlug: tenant.slug, role: 'MENTI', nonce: 'n1', kvkkConsent: true });

    const res = await handleOAuthCallback(p, { tenantSlug: tenant.slug, role: 'MENTI', nonce: 'n2' });
    expect(res.isNewUser).toBe(false);
    expect(res.accessToken).toBeTruthy();
  });
});
