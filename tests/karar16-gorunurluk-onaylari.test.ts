/**
 * KARAR-16 B — yönetici, onay bekleyen görünürlük kayıtlarını listeler ve tek tıkla onaylar.
 * Liste yalnız kendi kurumunun PENDING kayıtlarını döner; kişiler arası mesaj (buzkıran /
 * talep mesajı) dönmez; ADMIN olmayan erişemez.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

const tokenFor = (u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>) =>
  signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });

type Item = { id: string; mentor: { fullName: string }; menti: { fullName: string } } & Record<string, unknown>;

describe('KARAR-16 B: GET /api/admin/visibility-optins', () => {
  let http: TestAgent;
  let tenantId: string;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;
  let pendingId: string;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    admin = await createAdminUser(tenantId);
    const mentor = await createMentor(tenantId);
    const menti = await createMenti(tenantId);
    const menti2 = await createMenti(tenantId);
    pendingId = (await testPrisma.visibilityOptIn.create({
      data: { tenantId, mentorId: mentor.id, mentiId: menti.id, iceBreaker: 'gizli buzkıran', requestMessage: 'gizli mesaj' },
    })).id;
    await testPrisma.visibilityOptIn.create({ data: { tenantId, mentorId: mentor.id, mentiId: menti2.id, status: 'APPROVED' } });

    // Başka kurumun bekleyen kaydı listede görünmemeli.
    const other = (await createTenant()).id;
    await testPrisma.visibilityOptIn.create({
      data: { tenantId: other, mentorId: (await createMentor(other)).id, mentiId: (await createMenti(other)).id },
    });
  });

  it('yalnız kendi kurumunun bekleyen kaydı döner; mesajlar dönmez; onaylayınca listeden düşer', async () => {
    const headers = tenantHeaders(tenantId, tokenFor(admin));
    const list = await http.get('/api/admin/visibility-optins').set(headers).expect(200);
    const items = list.body.items as Item[];
    expect(items.map((i) => i.id)).toEqual([pendingId]);
    expect(JSON.stringify(items)).not.toContain('gizli');

    await http.post(`/api/admin/visibility-optin/${pendingId}/confirm`).set(headers).expect(200);
    const after = await http.get('/api/admin/visibility-optins').set(headers).expect(200);
    expect(after.body.items).toEqual([]);
  });

  it('negatif: mentör (ADMIN değil) listeye erişemez', async () => {
    const mentor = await createMentor(tenantId);
    await http.get('/api/admin/visibility-optins').set(tenantHeaders(tenantId, tokenFor(mentor))).expect(403);
  });
});
