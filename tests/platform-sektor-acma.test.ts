/** Bir kurumun eklediği sektörü platform yöneticisinin bütün kurumlara açması ve geri çekmesi. */
import { beforeEach, describe, expect, it } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createAdminUser, createTenant } from './helpers/factories.js';
import { PLATFORM_AUDIENCE, signToken } from '../src/middleware/jwtAuth.js';

const platformCookie = () =>
  `platform_token=${encodeURIComponent(signToken(
    { sub: 'platform-admin', tenantId: '__platform__', role: 'ADMIN', fullName: 'Platform Yöneticisi', isPlatformAdmin: true },
    { audience: PLATFORM_AUDIENCE },
  ))}`;

interface Sectors {
  shared: { id: string; value: string }[];
  additions: { id: string; value: string; tenantId: string; tenantName: string; shared: boolean }[];
}
interface Institution { id: string; name: string; adminId: string; token: string }

describe('sektörü bütün kurumlara açma', () => {
  let http: TestAgent;
  let owner: Institution;
  let other: Institution;

  const createInstitution = async (): Promise<Institution> => {
    const tenant = await createTenant();
    const admin = await createAdminUser(tenant.id);
    const { accessToken } = await loginAs(http, admin.email, admin.rawPassword);
    return { id: tenant.id, name: tenant.name, adminId: admin.id, token: accessToken };
  };
  const add = (to: Institution, value: string) =>
    http.post('/api/admin/tags').set(tenantHeaders(to.id, to.token)).send({ value });
  const listOf = async (of: Institution) =>
    ((await http.get('/api/tags/sectors').set(tenantHeaders(of.id, of.token)).expect(200)).body as { sectors: string[] }).sectors;
  const platformList = async () =>
    (await http.get('/api/platform/sectors').set('Cookie', platformCookie()).expect(200)).body as Sectors;
  const act = (id: string, action: 'share' | 'unshare') =>
    http.post(`/api/platform/sectors/${id}/${action}`).set('Cookie', platformCookie());

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    owner = await createInstitution();
    other = await createInstitution();
    await add(owner, 'denizcilik').expect(201);
  });

  it('platform oturumu olmadan kapalıdır; kurum yöneticisi de açamaz', async () => {
    const [addition] = (await platformList()).additions;
    const asAdmin = tenantHeaders(owner.id, owner.token);
    await http.get('/api/platform/sectors').set(asAdmin).expect(401);
    await http.post(`/api/platform/sectors/${addition!.id}/share`).set(asAdmin).expect(401);
    expect(await testPrisma.sharedSector.count()).toBe(0);
  });

  it('kurumun eklediğini kurum adıyla gösterir; bekleyen öneri ve sabit listedeki alan görünmez', async () => {
    await testPrisma.pendingTag.createMany({
      data: [
        { tenantId: owner.id, submittedBy: owner.adminId, value: 'bekleyen alan' },
        { tenantId: owner.id, submittedBy: owner.adminId, value: 'saglik isleri', status: 'MERGED', mergedInto: 'sağlık' },
      ],
    });
    const { shared, additions } = await platformList();
    expect(shared).toEqual([]);
    expect(additions).toHaveLength(1);
    expect(additions[0]).toMatchObject({ value: 'denizcilik', tenantId: owner.id, tenantName: owner.name, shared: false });
  });

  it('açılan alan öteki kurumun ve sonradan açılan kurumun listesine girer', async () => {
    expect(await listOf(other)).not.toContain('denizcilik');
    const [addition] = (await platformList()).additions;
    await act(addition!.id, 'share').expect(200, { ok: true });
    await act(addition!.id, 'share').expect(200, { ok: true });

    expect((await listOf(other)).slice(-2)).toEqual(['denizcilik', 'diğer']);
    expect(await listOf(await createInstitution())).toContain('denizcilik');
    expect((await listOf(owner)).filter((sector) => sector === 'denizcilik')).toHaveLength(1);
    await add(other, 'DENİZCİLİK').expect(409);

    const after = await platformList();
    expect(after.shared.map((sector) => sector.value)).toEqual(['denizcilik']);
    expect(after.additions[0]!.shared).toBe(true);
  });

  it('açıkken ekleyen kurum listeden çıkaramaz; geri çekilince yalnız onda kalır', async () => {
    const [addition] = (await platformList()).additions;
    await act(addition!.id, 'share').expect(200);
    const remove = () => http.post(`/api/admin/tags/${addition!.id}/remove`).set(tenantHeaders(owner.id, owner.token));
    expect((await remove().expect(409)).body).toMatchObject({ error: 'HERKESE_ACIK' });

    const [shared] = (await platformList()).shared;
    await act(shared!.id, 'unshare').expect(200, { ok: true });
    await act(shared!.id, 'unshare').expect(404);
    expect(await listOf(other)).not.toContain('denizcilik');
    expect(await listOf(owner)).toContain('denizcilik');
    await remove().expect(200);
  });

  it('bekleyen ya da olmayan kayıt açılamaz', async () => {
    const pending = await testPrisma.pendingTag.create({
      data: { tenantId: owner.id, submittedBy: owner.adminId, value: 'bekleyen alan' },
    });
    await act(pending.id, 'share').expect(404);
    await act('yok', 'share').expect(404);
  });
});
