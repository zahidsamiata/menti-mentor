/**
 * Uçtan uca kopuk alanlar (PO 2026-12-23 "Hepsi düzelsin"):
 *   1) kurum anketi cevapları yöneticiye toplu döner (isimsiz, en az 3 cevap; başka kurumun cevabı girmez)
 *   2) hareketsiz eşleşme AKTİF Match + son görüşmeden hesaplanır
 *   3) mentinin tanıtımı mentöre görünür (talep listesi + aday listesi), başkasına görünmez
 *   4) profilde silinen Json? metin gerçekten silinir, gönderilmeyen alan korunur
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { MeetingStatus, User } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMenti, createMentor } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { buildInstitutionQuestionResult } from '../src/services/institutionSurveyResults.service.js';

const DAY = 86_400_000;

function h(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): Record<string, string> {
  return tenantHeaders(u.tenantId, signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName }));
}

const answers = (...values: number[]) => values.map((value, i) => ({ userId: `u${i}`, value }));

describe('buildInstitutionQuestionResult (saf)', () => {
  const likert = { id: 'q', text: 'Soru', answerType: 'LIKERT' as const, options: [] };
  const choice = { id: 'q', text: 'Soru', answerType: 'MULTIPLE_CHOICE' as const, options: ['A', 'B'] };

  it('cevap yoksa gizli değil, boş', () => {
    expect(buildInstitutionQuestionResult(likert, [])).toMatchObject({ suppressed: false, respondentCount: 0, options: [] });
  });

  it('3 cevaptan azında sayı ve ortalama dönmez', () => {
    expect(buildInstitutionQuestionResult(likert, answers(5, 1))).toEqual({
      questionId: 'q', text: 'Soru', respondentCount: 0, suppressed: true, average: null, options: [],
    });
  });

  it('Likert: ortalama döner; az kişinin seçtiği puan gizlenir', () => {
    const r = buildInstitutionQuestionResult(likert, answers(4, 4, 4, 5, 5, 5, 1));
    expect(r).toMatchObject({ respondentCount: 7, average: 4 });
    expect(r.options.find((o) => o.value === 1)).toEqual({ value: 1, label: null, percent: null, suppressed: true });
    expect(r.options.find((o) => o.value === 4)?.percent).toBe(43);
  });

  it('çoktan seçmeli: ortalama yok, şık sırasıyla yüzde; aralık dışı eski değer sayılmaz', () => {
    const r = buildInstitutionQuestionResult(choice, answers(1, 1, 1, 2, 2, 2, 9));
    expect(r).toMatchObject({ respondentCount: 6, average: null });
    expect(r.options).toEqual([
      { value: 1, label: 'A', percent: 50, suppressed: false }, { value: 2, label: 'B', percent: 50, suppressed: false },
    ]);
  });
});

describe('uçtan uca kopuk alanlar', () => {
  let http: TestAgent;
  let tenantId: string;
  let admin: User;
  let mentor: User;
  let menti: User;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    admin = await createAdminUser(tenantId);
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
  });

  describe('GET /api/questions/institution/results', () => {
    const get = (u: User) => http.get('/api/questions/institution/results').set(h(u));

    it('yönetici toplu sonucu görür; yanıtta kişi kimliği yok; mentör/menti 403, girişsiz 401', async () => {
      const q = await testPrisma.question.create({ data: { tenantId, text: 'Memnun musun?', category: 'STK_CUSTOM' } });
      const people = [menti, mentor, await createMenti(tenantId)];
      await testPrisma.userResponse.createMany({ data: people.map((p, i) => ({ userId: p.id, questionId: q.id, value: 3 + i })) });

      const res = await get(admin).expect(200);
      expect(res.body.minGroupSize).toBe(3);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({ questionId: q.id, respondentCount: 3, suppressed: false, average: 4 });
      for (const p of people) expect(JSON.stringify(res.body)).not.toContain(p.id);

      expect((await get(mentor)).status).toBe(403);
      expect((await get(menti)).status).toBe(403);
      expect((await http.get('/api/questions/institution/results').set({ 'X-Tenant-Id': tenantId })).status).toBe(401);
    });

    it('negatif: başka kurumun sorusu dönmez, ortak soruya başka kurumda verilen cevap sayılmaz', async () => {
      const other = await createTenant();
      await testPrisma.question.create({ data: { tenantId: other.id, text: 'Başka kurum', category: 'STK_CUSTOM' } });
      const global = await testPrisma.question.create({ data: { tenantId: null, text: 'Ortak soru', category: 'STK_CUSTOM' } });
      const outsiders = [await createMenti(other.id), await createMenti(other.id)];
      await testPrisma.userResponse.createMany({
        data: [menti, ...outsiders].map((p) => ({ userId: p.id, questionId: global.id, value: 5 })),
      });
      const res = await get(admin).expect(200);
      expect(res.body.items).toEqual([
        { questionId: global.id, text: 'Ortak soru', respondentCount: 0, suppressed: true, average: null, options: [] },
      ]);
    });
  });

  describe('hareketsiz eşleşme (GET /api/admin/health-metrics)', () => {
    async function profileId(userId: string): Promise<string> {
      const row = await testPrisma.userProfile.upsert({ where: { userId }, create: { userId }, update: {}, select: { id: true } });
      return row.id;
    }
    async function match(ageDays: number, status: 'ACTIVE' | 'DISSOLVED' = 'ACTIVE') {
      return testPrisma.match.create({
        data: {
          tenantId, status, mentorId: await profileId(mentor.id), mentiId: await profileId(menti.id),
          predictedScore: 80, sectorScore: 80, characterScore: 80, mentorArchetype: '-', mentiArchetype: '-',
          createdAt: new Date(Date.now() - ageDays * DAY),
        },
      });
    }
    const meeting = (matchId: string, offsetDays: number, status: MeetingStatus) => {
      const startsAt = new Date(Date.now() + offsetDays * DAY);
      return testPrisma.meeting.create({
        data: { tenantId, matchId, mentorUserId: mentor.id, mentiUserId: menti.id, status, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) },
      });
    };
    const dead = async () => (await http.get('/api/admin/health-metrics').set(h(admin)).expect(200)).body.deadMatches as {
      count: number; items: Array<Record<string, unknown>>;
    };

    it('son görüşmesi 14 günden eski aktif eşleşme listelenir, tarih son görüşmenindir', async () => {
      const m = await match(40);
      await meeting(m.id, -30, 'COMPLETED');
      const last = await meeting(m.id, -20, 'COMPLETED');
      await meeting(m.id, -2, 'CANCELLED');
      const d = await dead();
      expect(d.count).toBe(1);
      expect(d.items[0]).toMatchObject({
        matchId: m.id, mentorId: mentor.id, mentiId: menti.id, hasMet: true, since: last.startsAt.toISOString(),
      });
    });

    it('negatif: yakın ya da ileri tarihli görüşme, yeni eşleşme ve kapanmış eşleşme sayılmaz', async () => {
      const m = await match(40);
      const soon = await meeting(m.id, 3, 'SCHEDULED');
      expect((await dead()).count).toBe(0);
      await testPrisma.meeting.delete({ where: { id: soon.id } });
      expect((await dead()).count).toBe(1);
      await testPrisma.match.update({ where: { id: m.id }, data: { status: 'DISSOLVED' } });
      expect((await dead()).count).toBe(0);
      await testPrisma.match.delete({ where: { id: m.id } });
      await match(3);
      expect((await dead()).count).toBe(0);
    });
  });

  describe('mentinin tanıtımı', () => {
    const intro = { bioSummary: 'Endüstri mühendisliği son sınıfım.', websiteUrl: 'https://ornek.com' };
    beforeEach(async () => {
      await testPrisma.user.update({ where: { id: menti.id }, data: { ...intro, skills: ['excel'] } });
    });

    it('talebin mentörü görür; yönetici ve mentinin kendisi görüşme listesinde görmez; iptalde kapanır', async () => {
      const startsAt = new Date(Date.now() + 2 * DAY);
      const m = await testPrisma.meeting.create({
        data: { tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'PENDING', startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) },
      });
      const first = async (u: User) => (await http.get('/api/meetings').set(h(u)).expect(200)).body.items[0].menti as Record<string, unknown>;
      expect(await first(mentor)).toMatchObject({ ...intro, skills: ['excel'] });
      for (const u of [admin, menti]) {
        for (const key of ['bioSummary', 'websiteUrl', 'skills']) expect(await first(u)).not.toHaveProperty(key);
      }
      await testPrisma.meeting.update({ where: { id: m.id }, data: { status: 'CANCELLED' } });
      expect(await first(mentor)).not.toHaveProperty('bioSummary');
    });

    it('mentörün aday listesinde yalnız `about` içinde döner', async () => {
      const res = await http.get(`/api/mentors/${mentor.id}/candidates`).set(h(mentor)).expect(200);
      const item = (res.body.items as Array<Record<string, unknown>>).find((i) => i['mentiId'] === menti.id);
      expect(item?.['about']).toEqual(intro);
      expect(item).not.toHaveProperty('bioSummary');
    });
  });

  it('PATCH /users/me/profile: boş metin alanı temizler, gönderilmeyen alan korunur', async () => {
    await testPrisma.user.update({ where: { id: menti.id }, data: { education: 'Lisans', pastProjects: 'Proje' } });
    await http.patch('/api/users/me/profile').set(h(menti)).send({ education: '' }).expect(200);
    const row = await testPrisma.user.findUniqueOrThrow({ where: { id: menti.id }, select: { education: true, pastProjects: true } });
    expect(row).toEqual({ education: null, pastProjects: 'Proje' });
  });
});
