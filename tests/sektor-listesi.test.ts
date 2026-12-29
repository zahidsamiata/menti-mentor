/** Ortak sektör listesi: kurumun listesi, listeden seçme zorunluluğu ve onaylanan önerinin listeye girmesi. */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Tenant } from '@prisma/client';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createAdminUser, createTenant, createUser } from './helpers/factories.js';
import { SECTOR_CATALOG } from '../src/services/sectorCatalog.js';

const createPendingTag = (tenantId: string, submittedBy: string, value: string) =>
  testPrisma.pendingTag.create({ data: { tenantId, submittedBy, value } });

describe('ortak sektör listesi', () => {
  let http: TestAgent;
  let tenant: Tenant;
  let userId: string;
  let token: string;
  let adminToken: string;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenant = await createTenant();
    const user = await createUser({ tenantId: tenant.id, role: 'MENTI', approvalStatus: 'APPROVED', sectorTags: ['eski etiket'] });
    userId = user.id;
    token = (await loginAs(http, user.email, user.rawPassword)).accessToken;
    const admin = await createAdminUser(tenant.id);
    adminToken = (await loginAs(http, admin.email, admin.rawPassword)).accessToken;
  });

  const getList = async () =>
    ((await http.get('/api/tags/sectors').set(tenantHeaders(tenant.id, token)).expect(200)).body as { sectors: string[] }).sectors;
  const saveSectors = (sectorTags: string[]) =>
    http.patch('/api/users/me/profile').set(tenantHeaders(tenant.id, token)).send({ sectorTags });
  const suggest = (value: string) =>
    http.post('/api/tags/suggest').set(tenantHeaders(tenant.id, token)).send({ value });

  it('girişsiz istek 401 alır', async () => {
    await http.get('/api/tags/sectors').set('X-Tenant-Id', tenant.id).expect(401);
  });

  it('sabit listeyi döner; bekleyen, reddedilen ve başka kurumun etiketi listeye girmez', async () => {
    const other = await createTenant();
    const otherUser = await createUser({ tenantId: other.id, role: 'MENTI' });
    const foreign = await createPendingTag(other.id, otherUser.id, 'denizcilik');
    await testPrisma.pendingTag.update({ where: { id: foreign.id }, data: { status: 'APPROVED' } });
    await createPendingTag(tenant.id, userId, 'bekleyen alan');
    const rejected = await createPendingTag(tenant.id, userId, 'reddedilen alan');
    await testPrisma.pendingTag.update({ where: { id: rejected.id }, data: { status: 'REJECTED' } });

    expect(await getList()).toHaveLength(SECTOR_CATALOG.length);
  });

  it('onaylanan öneri listeye girer ve başka bir üye onu seçebilir', async () => {
    const proposer = await createUser({ tenantId: tenant.id, role: 'MENTOR' });
    const tag = await createPendingTag(tenant.id, proposer.id, 'oyun tasarımı');
    await saveSectors(['oyun tasarımı']).expect(400);
    await http.post(`/api/admin/tags/${tag.id}/approve`).set(tenantHeaders(tenant.id, adminToken)).expect(200);

    expect(await getList()).toContain('oyun tasarımı');
    await saveSectors(['Oyun Tasarımı']).expect(200);
  });

  it('birleştirmede hedef listeye girer, birleştirilen yazım girmez', async () => {
    const tag = await createPendingTag(tenant.id, userId, 'oyun tasarimcisi');
    await http.post(`/api/admin/tags/${tag.id}/merge`).set(tenantHeaders(tenant.id, adminToken))
      .send({ targetTag: 'oyun tasarımı' }).expect(200);
    const list = await getList();
    expect(list).toContain('oyun tasarımı');
    expect(list).not.toContain('oyun tasarimcisi');
  });

  it('listede olmayan alan kaydedilmez; kişinin mevcut etiketi korunabilir', async () => {
    const rejected = await saveSectors(['uydurma alan']).expect(400);
    expect((rejected.body as { error: string }).error).toBe('SEKTOR_LISTEDE_YOK');
    const saved = await saveSectors(['eski etiket', 'TEKNOLOJİ']).expect(200);
    expect((saved.body as { sectorTags: string[] }).sectorTags).toEqual(['eski etiket', 'teknoloji']);
    const profile = await testPrisma.userProfile.findUnique({ where: { userId } });
    expect(profile?.industryCode).toBe('TEK');
  });

  it('görünmez noktayla kayıtlı eski "insan kaynakları" profili kaydetmeyi engellemez', async () => {
    const legacy = 'İnsan Kaynakları'.toLowerCase();
    await testPrisma.user.update({ where: { id: userId }, data: { sectorTags: [legacy] } });
    const saved = await saveSectors([legacy, 'finans']).expect(200);
    expect((saved.body as { sectorTags: string[] }).sectorTags).toEqual(['insan kaynakları', 'finans']);
  });

  it('kayıt adımı da listede olmayan sektörü kabul etmez', async () => {
    await http.post('/api/users/profile/complete').set(tenantHeaders(tenant.id, token))
      .send({ sector: 'uydurma alan' }).expect(400);
  });

  it('listede olan alan öneri kuyruğuna girmez, farklı yazılan öneri ikinci kez açılmaz', async () => {
    const listed = await suggest('SAGLIK').expect(200);
    expect(listed.body).toMatchObject({ inList: true, value: 'sağlık' });
    await suggest('yazılım').expect(201);
    expect((await suggest('YAZILIM').expect(200)).body).toMatchObject({ status: 'PENDING' });
    expect(await testPrisma.pendingTag.count({ where: { tenantId: tenant.id } })).toBe(1);
  });

  describe('yöneticinin doğrudan eklemesi', () => {
    const add = (value: string, as = adminToken) =>
      http.post('/api/admin/tags').set(tenantHeaders(tenant.id, as)).send({ value });

    it('eklenen alan listeye girer, üye seçebilir; başka kurumun listesi değişmez', async () => {
      await add('Denizcilik & Liman').expect(201);
      expect((await getList()).slice(-2)).toEqual(['denizcilik & liman', 'diğer']);
      await saveSectors(['denizcilik & liman']).expect(200);

      const other = await createTenant();
      const outsider = await createAdminUser(other.id);
      const outsiderToken = (await loginAs(http, outsider.email, outsider.rawPassword)).accessToken;
      const list = await http.get('/api/tags/sectors').set(tenantHeaders(other.id, outsiderToken)).expect(200);
      expect((list.body as { sectors: string[] }).sectors).not.toContain('denizcilik & liman');
    });

    it('üye doğrudan ekleyemez', async () => {
      await add('denizcilik', token).expect(403);
    });

    it('listede olan alan ikinci kez eklenmez', async () => {
      await add('SAGLIK').expect(409);
    });

    it('bekleyen öneriyi onaylar ve önerene de yazar', async () => {
      await suggest('denizcilik').expect(201);
      await add('Denizcilik').expect(201);
      const user = await testPrisma.user.findUnique({ where: { id: userId } });
      expect(user?.sectorTags).toContain('denizcilik');
      expect(await testPrisma.pendingTag.count({ where: { tenantId: tenant.id } })).toBe(1);
    });

    it('çıkarılan alan listeden düşer, seçen üyede kalır ve yeniden eklenebilir', async () => {
      await add('denizcilik').expect(201);
      await saveSectors(['denizcilik']).expect(200);
      const tag = await testPrisma.pendingTag.findFirstOrThrow({ where: { tenantId: tenant.id } });
      const remove = () => http.post(`/api/admin/tags/${tag.id}/remove`).set(tenantHeaders(tenant.id, adminToken));
      await remove().expect(200);
      await remove().expect(404);
      expect(await getList()).not.toContain('denizcilik');
      await saveSectors(['denizcilik', 'finans']).expect(200);
      await add('denizcilik').expect(201);
      expect(await getList()).toContain('denizcilik');
    });
  });
});
