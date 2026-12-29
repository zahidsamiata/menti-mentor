/**
 * GV-04 — GET /api/meetings/:meetingId/check-ins erişim kapsamı.
 *
 * Kural: görüşmenin tarafı yalnız KENDİ kaydını görür; karşı tarafın kaydını görmez.
 * Kurum yöneticisi hepsini görür. Görüşmenin tarafı olmayan kurum üyesi 403 alır.
 * Başka kurumun görüşmesi hiç bulunamaz.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

describe('GV-04: check-in kayıtlarını kim görür', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let outsider: Awaited<ReturnType<typeof createMenti>>;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;
  let meetingId: string;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    mentor   = await createMentor(tenantId);
    menti    = await createMenti(tenantId);
    outsider = await createMenti(tenantId); // aynı kurum, bu görüşmenin tarafı değil
    admin    = await createAdminUser(tenantId);

    const meeting = await testPrisma.meeting.create({
      data: {
        tenantId,
        mentorUserId: mentor.id,
        mentiUserId:  menti.id,
        status:       'COMPLETED',
        format:       'ONLINE',
        startsAt:     new Date(Date.now() - 2 * 60 * 60 * 1000),
        endsAt:       new Date(Date.now() - 1 * 60 * 60 * 1000),
      },
    });
    meetingId = meeting.id;

    await http.post(`/api/meetings/${meetingId}/check-in`).set(tenantHeaders(tenantId, tokenFor(mentor)))
      .send({ overallRating: 4, continueIntent: 'EVET', menteePreparedness: 2, openNote: 'mentör notu', nextStep: 'mentör adımı', stepResult: 'YAPTIM' })
      .expect(201);
    await http.post(`/api/meetings/${meetingId}/check-in`).set(tenantHeaders(tenantId, tokenFor(menti)))
      .send({ overallRating: 5, continueIntent: 'EVET', openNote: 'menti notu', nextStep: '  menti adımı ', stepResult: 'BASLADIM' })
      .expect(201);
  });

  it('mentör yalnız kendi kaydını görür; mentinin notu dönmez', async () => {
    const res = await http.get(`/api/meetings/${meetingId}/check-ins`).set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].userId).toBe(mentor.id);
    expect(JSON.stringify(res.body)).not.toContain('menti notu');
    // Adım yalnız mentinindir: mentör ne mentininkini görür ne de kendi kaydına adım yazabilir.
    expect(JSON.stringify(res.body)).not.toContain('adımı');
    expect(res.body.items[0]).toMatchObject({ nextStep: null, stepResult: null });
  });

  it('menti yalnız kendi kaydını görür; mentörün hazırlık puanı ve notu dönmez', async () => {
    const res = await http.get(`/api/meetings/${meetingId}/check-ins`).set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].userId).toBe(menti.id);
    expect(JSON.stringify(res.body)).not.toContain('mentör notu');
    expect(res.body.items[0].menteePreparedness ?? null).toBeNull();
    expect(res.body.items[0]).toMatchObject({ nextStep: 'menti adımı', stepResult: 'BASLADIM' });
  });

  it('kurum yöneticisi görüşmenin tüm kayıtlarını görür — serbest not HARİÇ (KARAR-67 A)', async () => {
    const res = await http.get(`/api/meetings/${meetingId}/check-ins`).set(tenantHeaders(tenantId, tokenFor(admin))).expect(200);
    expect(res.body.total).toBe(2);
    // Puanlar ve durum alanları görünür…
    expect(res.body.items.map((i: { overallRating: number }) => i.overallRating).sort()).toEqual([4, 5]);
    expect(res.body.items.some((i: { menteePreparedness: number | null }) => i.menteePreparedness === 2)).toBe(true);
    // …serbest metin yanıta HİÇ girmez.
    for (const item of res.body.items) {
      expect(item).not.toHaveProperty('openNote');
      expect(item).not.toHaveProperty('nextTopicNote');
      expect(item).not.toHaveProperty('nextStep');
      expect(item).not.toHaveProperty('stepResult');
    }
    expect(JSON.stringify(res.body)).not.toContain('notu');
    expect(JSON.stringify(res.body)).not.toContain('adımı');
  });

  it('negatif: görüşmenin tarafı olmayan kurum üyesi 403 alır ve hiçbir kayıt görmez', async () => {
    const res = await http.get(`/api/meetings/${meetingId}/check-ins`).set(tenantHeaders(tenantId, tokenFor(outsider))).expect(403);
    expect(res.body.items).toBeUndefined();
  });

  it('negatif: başka kurumun yöneticisi görüşmeyi bulamaz (404)', async () => {
    const other = await createTenant();
    const otherAdmin = await createAdminUser(other.id);
    const res = await http.get(`/api/meetings/${meetingId}/check-ins`).set(tenantHeaders(other.id, tokenFor(otherAdmin))).expect(404);
    expect(res.body.items).toBeUndefined();
  });

  it('negatif: kimliksiz istek 401', async () => {
    await http.get(`/api/meetings/${meetingId}/check-ins`).set(tenantHeaders(tenantId)).expect(401);
  });

  it('"net bir adım çıkmadı" boş adım olarak kaydedilir; uzun ya da geçersiz cevap reddedilir', async () => {
    const send = (body: object) => http.post(`/api/meetings/${meetingId}/check-in`)
      .set(tenantHeaders(tenantId, tokenFor(menti))).send({ overallRating: 4, continueIntent: 'EVET', ...body });
    expect((await send({ nextStep: null }).expect(201)).body.nextStep).toBeNull();
    expect((await send({ nextStep: '   ' }).expect(201)).body.nextStep).toBeNull();
    await send({ nextStep: 'a'.repeat(201) }).expect(400);
    await send({ stepResult: 'BELKI' }).expect(400);
  });
});
