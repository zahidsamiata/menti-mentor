/**
 * BF-3 — Big Five senaryo akışı uçları + eşleştirme entegrasyonu + KVKK muamelesi.
 *
 * Kapsam: bayrak kapalıyken uçlar eski davranışı korur ({enabled:false} / 404); sabit sıra
 * (sıra dışı 409, tekrar 409); kimlik OTURUMDAN (gövdedeki sahte userId yok sayılır); geçersiz
 * girdi 400 VALIDATION (AJ-62 biçimi); 5 çekirdek bitince profil yazılır, kişiye puan dönmez;
 * eşleştirme bayrak kapalıyken Big Five profilini YOK sayar; dışa aktarma + anonimleştirme.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import supertest from 'supertest';
import express from 'express';
import { tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import bigFiveRoutes from '../src/routes/bigFiveRoutes.js';
import { notFoundHandler, globalErrorHandler } from '../src/middleware/errorHandler.js';
import { config } from '../src/config.js';
import { BIG_FIVE_CORE } from '../src/data/bigFiveBank.js';
import { rankMentorsForMenti } from '../src/services/matching.js';
import { computeDiscScore } from '../src/services/scoring.js';
import { anonymizeUser, exportUserData } from '../src/services/gdprService.js';
import type { User } from '@prisma/client';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/personality', bigFiveRoutes);
  app.use(notFoundHandler);
  app.use(globalErrorHandler);
  return app;
}

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

const ORIGINAL_FLAG = config.features.bigFiveTestEnabled;
const setFlag = (on: boolean) => { (config.features as { bigFiveTestEnabled: boolean }).bigFiveTestEnabled = on; };

describe('BF-3: /api/personality uçları', () => {
  let http: TestAgent;
  let tenantId: string;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let other: Awaited<ReturnType<typeof createMenti>>;

  beforeEach(async () => {
    await cleanDb();
    setFlag(true);
    http = supertest.agent(createApp());
    const tenant = await createTenant();
    tenantId = tenant.id;
    menti = await createMenti(tenantId);
    other = await createMenti(tenantId);
  });
  afterEach(() => setFlag(ORIGINAL_FLAG));

  const answer = (u: typeof menti, body: Record<string, unknown>) =>
    http.post('/api/personality/answers').set(tenantHeaders(tenantId, tokenFor(u))).send(body);

  it('kimliksiz → 401', async () => {
    const res = await http.get('/api/personality/status').set({ 'X-Tenant-Id': tenantId });
    expect(res.status).toBe(401);
  });

  it('onay bekleyen kişi 5 çekirdek senaryoyu çözer; karşı taraf rehberi kapalı kalır', async () => {
    const pending = await createMenti(tenantId, { approvalStatus: 'PENDING' });
    const h = tenantHeaders(tenantId, tokenFor(pending));
    let status = (await http.get('/api/personality/status').set(h).expect(200)).body;
    for (let i = 0; i < BIG_FIVE_CORE.length; i++) {
      const [most, least] = status.next.options;
      status = (await answer(pending, { scenarioCode: status.next.code, mostKey: most.key, leastKey: least.key }).expect(201)).body;
    }
    expect(status.progress.coreComplete).toBe(true);
    expect((await http.get('/api/personality/approach-guides').set(h)).status).toBe(403);
  });

  it('bayrak kapalı → status {enabled:false}, cevap 404, DB\'ye yazım yok', async () => {
    setFlag(false);
    const s = await http.get('/api/personality/status').set(tenantHeaders(tenantId, tokenFor(menti)));
    expect(s.status).toBe(200);
    expect(s.body).toEqual({ enabled: false });
    const a = await answer(menti, { scenarioCode: 'BF_CORE_1', mostKey: 'A', leastKey: 'B' });
    expect(a.status).toBe(404);
    expect(await testPrisma.bigFiveResponse.count()).toBe(0);
  });

  it('ilk durum: %0, çekirdek eksik, sıradaki BF_CORE_1 (etiket/ağırlık yok)', async () => {
    const res = await http.get('/api/personality/status').set(tenantHeaders(tenantId, tokenFor(menti)));
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.progress).toMatchObject({ answered: 0, coreComplete: false, completionPercent: 0 });
    expect(res.body.next.code).toBe('BF_CORE_1');
    expect(res.body.coreCompletedAt).toBeNull();
    expect(res.body.next.options[0]).not.toHaveProperty('weights');
    expect(res.body.next.options[0]).not.toHaveProperty('tag');
  });

  it('sıra dışı senaryo → 409 SIRA_DISI; tekrar cevap → 409 ZATEN_YANITLANDI', async () => {
    expect((await answer(menti, { scenarioCode: 'BF_CORE_2', mostKey: 'A', leastKey: 'B' })).status).toBe(409);
    expect((await answer(menti, { scenarioCode: 'BF_CORE_1', mostKey: 'A', leastKey: 'B' })).status).toBe(201);
    const again = await answer(menti, { scenarioCode: 'BF_CORE_1', mostKey: 'B', leastKey: 'C' });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('ZATEN_YANITLANDI');
  });

  it.each([
    [{ scenarioCode: 'BF_CORE_1', mostKey: 'A', leastKey: 'A' }],
    [{ scenarioCode: 'BF_CORE_1', mostKey: 'D', leastKey: 'A' }],
    [{ scenarioCode: 'BF_CORE_1' }],
    [{ scenarioCode: 'YOK_BOYLE', mostKey: 'A', leastKey: 'B' }],
  ])('geçersiz girdi → 400 VALIDATION (%j)', async (body) => {
    const res = await answer(menti, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION');
  });

  it('kimlik oturumdan: gövdedeki sahte userId başkasına yazdırmaz', async () => {
    await answer(menti, { scenarioCode: 'BF_CORE_1', mostKey: 'A', leastKey: 'B', userId: other.id });
    expect(await testPrisma.bigFiveResponse.count({ where: { userId: menti.id } })).toBe(1);
    expect(await testPrisma.bigFiveResponse.count({ where: { userId: other.id } })).toBe(0);
  });

  it('5 çekirdek bitince kilit açılır, profil yazılır; yanıtta kişilik puanı YOK', async () => {
    let last: supertest.Response | undefined;
    for (const s of BIG_FIVE_CORE) {
      last = await answer(menti, { scenarioCode: s.code, mostKey: 'A', leastKey: 'C' });
      expect(last.status).toBe(201);
    }
    expect(last!.body.progress).toMatchObject({ answered: 5, coreComplete: true, completionPercent: 13 });
    expect(last!.body.next.code).toBe('BF_P01');
    // SADE: çekirdeğin bittiği an döner (ön yüz ilk gün "günün senaryosu"nu göstermez).
    expect(typeof last!.body.coreCompletedAt).toBe('string');
    expect(Number.isNaN(Date.parse(last!.body.coreCompletedAt))).toBe(false);
    expect(JSON.stringify(last!.body)).not.toMatch(/"[ocean]":/);
    // PN-06: sonuç kartı — ana + yakın tip KODU (menti ailesi), puan yok.
    expect(last!.body.archetype).toEqual({
      primary: expect.stringMatching(/^m[1-4]$/),
      secondary: expect.stringMatching(/^m[1-4]$/),
      isClose: expect.any(Boolean),
    });
    expect(last!.body.archetype.primary).not.toBe(last!.body.archetype.secondary);
    const u = await testPrisma.user.findUnique({ where: { id: menti.id }, select: { bigFiveProfile: true } });
    expect(u!.bigFiveProfile).toMatchObject({ answered: 5 });
    // Başka kullanıcının profili etkilenmez
    const o = await testPrisma.user.findUnique({ where: { id: other.id }, select: { bigFiveProfile: true } });
    expect(o!.bigFiveProfile).toBeNull();
  });
});

describe('I-01: /api/personality/approach-guides', () => {
  let http: TestAgent;
  beforeEach(async () => { await cleanDb(); setFlag(true); http = supertest.agent(createApp()); });
  afterEach(() => setFlag(ORIGINAL_FLAG));

  const PROFILE = { o: 40, c: 80, e: 50, a: 50, n: 50, answered: 5 }; // menti → m1, mentör → M1/M4 ailesi

  async function meeting(tenantId: string, mentorUserId: string, mentiUserId: string, status: 'APPROVED' | 'PENDING') {
    const startsAt = new Date('2026-12-01T10:00:00Z');
    await testPrisma.meeting.create({
      data: { tenantId, mentorUserId, mentiUserId, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), status },
    });
  }

  it('onaylı görüşmedeki karşı tarafın arketip kodu döner; ham profil dönmez; onaysız/başka çift görünmez', async () => {
    const tenant = await createTenant();
    const mentor = await createMentor(tenant.id);
    const menti = await createMenti(tenant.id);
    const pendingMenti = await createMenti(tenant.id);
    for (const u of [mentor, menti, pendingMenti]) {
      await testPrisma.user.update({ where: { id: u.id }, data: { bigFiveProfile: PROFILE } });
    }
    await meeting(tenant.id, mentor.id, menti.id, 'APPROVED');
    await meeting(tenant.id, mentor.id, pendingMenti.id, 'PENDING');

    const asMentor = await http.get('/api/personality/approach-guides').set(tenantHeaders(tenant.id, tokenFor(mentor))).expect(200);
    expect(asMentor.body.items).toEqual([
      { counterpartUserId: menti.id, counterpartName: menti.fullName, counterpartRole: 'MENTI', archetype: 'm1' },
    ]);
    expect(JSON.stringify(asMentor.body)).not.toContain('"c":80');

    const asMenti = await http.get('/api/personality/approach-guides').set(tenantHeaders(tenant.id, tokenFor(menti))).expect(200);
    expect(asMenti.body.items).toHaveLength(1);
    expect(asMenti.body.items[0]).toMatchObject({ counterpartUserId: mentor.id, counterpartRole: 'MENTOR' });
    expect(asMenti.body.items[0].archetype).toMatch(/^M[1-4]$/);

    // Onaysız görüşmenin mentisi kimseyi görmez.
    const asPending = await http.get('/api/personality/approach-guides').set(tenantHeaders(tenant.id, tokenFor(pendingMenti))).expect(200);
    expect(asPending.body.items).toEqual([]);
  });

  it('bayrak kapalı → boş liste', async () => {
    setFlag(false);
    const tenant = await createTenant();
    const menti = await createMenti(tenant.id);
    const res = await http.get('/api/personality/approach-guides').set(tenantHeaders(tenant.id, tokenFor(menti))).expect(200);
    expect(res.body.items).toEqual([]);
  });
});

describe('BF-3: eşleştirme — kişilik payı', () => {
  afterEach(() => setFlag(ORIGINAL_FLAG));

  it('bayrak kapalı: Big Five profili yok sayılır (DISC); açık: iki tarafta varsa Big Five', async () => {
    await cleanDb();
    const tenant = await createTenant();
    const menti = await createMenti(tenant.id, { discType: 'D', sectorTags: ['teknoloji'] });
    const mentor = await createMentor(tenant.id, { discType: 'S', sectorTags: ['teknoloji'] });
    const same = { o: 50, c: 50, e: 50, a: 50, n: 50, answered: 5 };
    await testPrisma.user.update({ where: { id: menti.id }, data: { bigFiveProfile: same } });
    await testPrisma.user.update({ where: { id: mentor.id }, data: { bigFiveProfile: same } });

    setFlag(false);
    const off = await rankMentorsForMenti({ mentiId: menti.id, mentiTenantId: tenant.id });
    const discOnly = computeDiscScore('D', 'S'); // DISC matrisi: S mentör satırı, D menti sütunu
    expect(off.items[0]!.discScore).toBe(discOnly);
    expect(discOnly).not.toBe(100);

    setFlag(true);
    const on = await rankMentorsForMenti({ mentiId: menti.id, mentiTenantId: tenant.id });
    expect(on.items[0]!.discScore).toBe(100); // aynı Big Five profili

    // Bir tarafın profili yoksa DISC'e düşer
    await testPrisma.$executeRaw`UPDATE "User" SET "bigFiveProfile" = NULL WHERE id = ${mentor.id}`;
    const fallback = await rankMentorsForMenti({ mentiId: menti.id, mentiTenantId: tenant.id });
    expect(fallback.items[0]!.discScore).toBe(discOnly);
  });
});

describe('BF-3: KVKK muamelesi', () => {
  it('dışa aktarımda görünür; anonymizeUser sonrası cevaplar ve profil SİLİNİR', async () => {
    await cleanDb();
    const tenant = await createTenant();
    const menti = await createMenti(tenant.id);
    await testPrisma.bigFiveResponse.create({
      data: { userId: menti.id, scenarioCode: 'BF_CORE_1', mostKey: 'A', leastKey: 'B' },
    });
    await testPrisma.user.update({
      where: { id: menti.id },
      data: { bigFiveProfile: { o: 50, c: 60, e: 40, a: 70, n: 30, answered: 5 } },
    });

    const exported = await exportUserData(menti.id, tenant.id);
    expect(exported.bigFiveResponses).toHaveLength(1);
    expect(exported.bigFiveResponses[0]).toMatchObject({ scenarioCode: 'BF_CORE_1', mostKey: 'A', leastKey: 'B' });
    expect(exported.bigFiveResponses[0]).not.toHaveProperty('userId');
    expect(exported.profile).toHaveProperty('bigFiveProfile');

    await anonymizeUser(menti.id, tenant.id);
    expect(await testPrisma.bigFiveResponse.count({ where: { userId: menti.id } })).toBe(0);
    const u = await testPrisma.user.findUnique({ where: { id: menti.id }, select: { bigFiveProfile: true } });
    expect(u!.bigFiveProfile).toBeNull();
  });
});
