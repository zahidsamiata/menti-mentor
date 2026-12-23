/**
 * I-11 — GET /api/mentis/:mentiId/mentor-matches/:mentorId ("Neden bu mentör?" ayrıntısı).
 *
 * Güvence altına alınanlar:
 *  - Yalnız ÖRTÜŞEN cevaplar döner; mentörün farklı cevabı yanıtın hiçbir yerinde geçmez.
 *  - Mentör mentinin listesinde değilse (başka kurum, onaysız) 404.
 *  - IDOR: başka menti ve mentör 403; onaysız menti listedeki gibi kapıda kalır.
 *  - KARAR 5: DISC tipi/puanı ve mentinin S1 cevabı yanıtta yok.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Tenant, User } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { classifyArchetype } from '../src/services/archetypeClassifier.js';
import { buildCommonGround } from '../src/services/mentorMatchDetail.service.js';

const tokenFor = (u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>) =>
  signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });

describe('buildCommonGround (saf)', () => {
  it('iki tarafta da cevap yoksa hiçbir ortak nokta üretmez', () => {
    const empty = { sectorTags: [], supportApproach: null, priorityValue: null };
    expect(buildCommonGround({ ...empty, mentiNeeds: [] }, { ...empty, mentorStrengths: [] })).toEqual({
      sharedSectors: [], sharedSupport: [], sharedApproach: null, sharedPriority: null,
    });
  });

  it('ihtiyaç ile destek karşılık tablosundan eşleşir; sektör büyük/küçük harf duyarsız', () => {
    const r = buildCommonGround(
      { sectorTags: ['Teknoloji', ' '], mentiNeeds: ['INSANLARI_TANIMIYORUM', 'GUVENMIYORUM'], supportApproach: 'DINLEME', priorityValue: 'RESULT' },
      { sectorTags: ['teknoloji', 'finans', 'TEKNOLOJI', ' '], mentorStrengths: ['AG_KURMA', 'BECERI'], supportApproach: 'YOL_GOSTERME', priorityValue: 'RESULT' },
    );
    expect(r).toEqual({
      sharedSectors: ['teknoloji'], sharedSupport: ['AG_KURMA'], sharedApproach: null, sharedPriority: 'RESULT',
    });
  });
});

describe('GET /mentis/:mentiId/mentor-matches/:mentorId', () => {
  let http: TestAgent;
  let tenant: Tenant;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenant = await createTenant();
  });

  async function pair() {
    const menti = await createMenti(tenant.id, { sectorTags: ['teknoloji'] });
    const mentor = await createMentor(tenant.id, { sectorTags: ['teknoloji', 'finans'] });
    await testPrisma.user.update({
      where: { id: menti.id },
      data: { mentiNeeds: ['GUVENMIYORUM'], supportApproach: 'BIRLIKTE_DUSUNME', priorityValue: 'LEARNING' },
    });
    await testPrisma.user.update({
      where: { id: mentor.id },
      data: { mentorStrengths: ['OZGUVEN', 'AG_KURMA'], supportApproach: 'BIRLIKTE_DUSUNME', priorityValue: 'UNDERSTOOD' },
    });
    return { menti, mentor };
  }
  const url = (mentiId: string, mentorId: string) => `/api/mentis/${mentiId}/mentor-matches/${mentorId}`;

  it('yalnız örtüşen cevapları döner; mentörün farklı cevabı ve DISC alanları sızmaz', async () => {
    const { menti, mentor } = await pair();
    const res = await http.get(url(menti.id, mentor.id)).set(tenantHeaders(tenant.id, tokenFor(menti))).expect(200);

    expect(res.body.mentor.mentorId).toBe(mentor.id);
    expect(res.body.commonGround).toEqual({
      sharedSectors: ['teknoloji'], sharedSupport: ['OZGUVEN'], sharedApproach: 'BIRLIKTE_DUSUNME', sharedPriority: null,
    });
    const raw = JSON.stringify(res.body);
    for (const leaked of ['AG_KURMA', 'UNDERSTOOD', 'GUVENMIYORUM', 'discType', 'discScore', 'qualityMultiplier']) {
      expect(raw).not.toContain(leaked);
    }
  });

  it('AN-05: mentinin kendi kişilik kodu döner, ham puan dönmez; test çözülmediyse null', async () => {
    const { menti, mentor } = await pair();
    const get = () => http.get(url(menti.id, mentor.id)).set(tenantHeaders(tenant.id, tokenFor(menti))).expect(200);
    expect((await get()).body.mentiArchetype).toBeNull();

    const profile = { o: 61, c: 52, e: 50, a: 47, n: 44, answered: 5 };
    await testPrisma.user.update({ where: { id: menti.id }, data: { bigFiveProfile: profile } });
    const { body } = await get();
    expect(body.mentiArchetype).toBe(classifyArchetype(profile, 'MENTI').primary);
    expect(JSON.stringify(body)).not.toContain('bigFiveProfile');
  });

  it('başka kurumun mentörü ve onaysız mentör 404', async () => {
    const { menti } = await pair();
    const otherTenant = await createTenant();
    const foreign = await createMentor(otherTenant.id);
    const pending = await createMentor(tenant.id);
    await testPrisma.user.update({ where: { id: pending.id }, data: { approvalStatus: 'PENDING' } });

    for (const id of [foreign.id, pending.id]) {
      await http.get(url(menti.id, id)).set(tenantHeaders(tenant.id, tokenFor(menti))).expect(404);
    }
  });

  it('IDOR: başka menti ve mentör 403; onaysız menti 403', async () => {
    const { menti, mentor } = await pair();
    const other = await createMenti(tenant.id);
    for (const caller of [other, mentor]) {
      await http.get(url(menti.id, mentor.id)).set(tenantHeaders(tenant.id, tokenFor(caller))).expect(403);
    }
    await testPrisma.user.update({ where: { id: menti.id }, data: { approvalStatus: 'PENDING' } });
    await http.get(url(menti.id, mentor.id)).set(tenantHeaders(tenant.id, tokenFor(menti))).expect(403);
  });
});
