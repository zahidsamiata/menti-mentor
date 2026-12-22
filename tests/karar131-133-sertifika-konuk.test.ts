/**
 * KARAR-131 A — mentör panelindeki sertifika bilgisi kişi-geneldir (başka kurumda alınan sayılır).
 * KARAR-133 A — yönetici üye listesi konuk üyeyi `isGuest` ile işaretler; ana kurum kimliği dönmez.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

function tokenFor(u: Pick<User, 'id' | 'role' | 'fullName'>, tenantId: string): string {
  return signToken({ sub: u.id, tenantId, role: u.role, fullName: u.fullName });
}

describe('KARAR-131 / KARAR-133 — çok kurumlu mentör', () => {
  let http: TestAgent;
  let homeTenantId: string;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    homeTenantId = (await createTenant()).id;
    tenantId     = (await createTenant()).id;
    mentor = await createMentor(homeTenantId);
    await testPrisma.tenantMembership.create({ data: { userId: mentor.id, tenantId, role: 'MENTOR' } });
  });

  async function panelIsCertified(): Promise<boolean> {
    const res = await http
      .get(`/api/mentors/${mentor.id}/dashboard-metrics`)
      .set(tenantHeaders(tenantId, tokenFor(mentor, tenantId)))
      .expect(200);
    return (res.body as { isCertified: boolean }).isCertified;
  }

  it('sertifikası yok → false; başka kurumda sertifikalı → bu kurumun panelinde de true', async () => {
    expect(await panelIsCertified()).toBe(false);
    await testPrisma.tenantMembership.update({
      where: { userId_tenantId: { userId: mentor.id, tenantId: homeTenantId } },
      data:  { isCertified: true },
    });
    expect(await panelIsCertified()).toBe(true);
  });

  it('konuk üye isGuest:true, kurumun kendi üyesi false; ana kurum kimliği yanıtta yok', async () => {
    const admin = await createAdminUser(tenantId);
    const own   = await createMentor(tenantId);
    const res = await http
      .get('/api/admin/users')
      .set(tenantHeaders(tenantId, tokenFor(admin, tenantId)))
      .expect(200);
    const items = (res.body as { items: { id: string; isGuest: boolean }[] }).items;
    expect(items.find((u) => u.id === mentor.id)?.isGuest).toBe(true);
    expect(items.find((u) => u.id === own.id)?.isGuest).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(homeTenantId);
  });
});
