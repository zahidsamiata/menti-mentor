/**
 * Sınavda kalıp molada olan mentör: durum kaydı FAILED'dır, "bekliyor" bilgisi `cooldownUntil`den okunur.
 * Yönetici listesi, liste filtresi ve platform üye listesi aynı kuralı kullanmalı.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { CertificationStatus } from '@prisma/client';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor } from './helpers/factories.js';
import { displayCertificationStatus } from '../src/services/certAttemptWindow.js';

const HOUR_MS = 60 * 60 * 1000;

describe('displayCertificationStatus', () => {
  const now = new Date('2026-01-10T12:00:00Z');
  const later = new Date(now.getTime() + HOUR_MS);

  it.each<[CertificationStatus, Date | null, CertificationStatus]>([
    ['FAILED', later, 'COOLDOWN'],
    ['FAILED', now, 'FAILED'],
    ['FAILED', null, 'FAILED'],
    ['CERTIFIED', later, 'CERTIFIED'],
  ])('%s, mola sonu %s → %s', (certificationStatus, cooldownUntil, expected) => {
    expect(displayCertificationStatus({ certificationStatus, cooldownUntil }, now)).toBe(expected);
  });
});

describe('GET /api/admin/mentors/certification-results durum filtresi', () => {
  let http: TestAgent;
  let headers: Record<string, string>;
  let waitingId: string;
  let failedId: string;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    const tenant = await createTenant();
    const admin = await createAdminUser(tenant.id);
    headers = tenantHeaders(tenant.id, (await loginAs(http, admin.email, admin.rawPassword)).accessToken);

    const setFailed = async (cooldownUntil: Date) => {
      const mentor = await createMentor(tenant.id);
      await testPrisma.tenantMembership.updateMany({
        where: { userId: mentor.id, tenantId: tenant.id },
        data: { certificationStatus: 'FAILED', certAttempts: 2, cooldownUntil },
      });
      return mentor.id;
    };
    waitingId = await setFailed(new Date(Date.now() + HOUR_MS));
    failedId = await setFailed(new Date(Date.now() - HOUR_MS));
  });

  it.each(['COOLDOWN', 'FAILED'] as const)('%s filtresi yalnız o durumdaki mentörü verir', async (status) => {
    const res = await http.get(`/api/admin/mentors/certification-results?status=${status}`).set(headers).expect(200);
    const items = (res.body as { items: { certificationStatus: string }[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.certificationStatus).toBe(status);
    expect(JSON.stringify(items[0])).toContain(status === 'COOLDOWN' ? waitingId : failedId);
  });
});
