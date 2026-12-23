/**
 * Aynı çift her ekranda aynı puanı görür + puanın gerekçesi doğrudur.
 *
 * Tam tarama testinde bulunan hataların kalıcı kontrolü: yönetici ekranındaki eşleşme puanı,
 * mentörün talep kartı, "Diğer" sektörü, baraj altı liste ve kayıtta sektör düzeltme.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '@prisma/client';
import { signToken } from '../src/middleware/jwtAuth.js';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, disconnectDb, testPrisma } from './helpers/db.js';
import { createAdminUser, createMenti, createMentor, createTenant } from './helpers/factories.js';

const DAY = 86_400_000;
const ocean = (o: number, c: number, e: number, a: number, n: number) => ({ o, c, e, a, n });

function headers(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>) {
  return tenantHeaders(u.tenantId, signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName }));
}

let http: TestAgent;
let tenantId: string;

beforeEach(async () => {
  await cleanDb();
  http = agent();
  tenantId = (await createTenant()).id;
});
afterAll(async () => {
  await cleanDb();
  await disconnectDb();
});

async function withBigFive<T extends User>(user: T, profile: ReturnType<typeof ocean>): Promise<T> {
  await testPrisma.user.update({ where: { id: user.id }, data: { bigFiveProfile: profile } });
  return user;
}

const mentorList = async (menti: User) =>
  (await http.get(`/api/mentis/${menti.id}/mentor-matches`).set(headers(menti)).expect(200)).body.items;
const mentiList = async (mentor: User) =>
  (await http.get(`/api/mentors/${mentor.id}/candidates`).set(headers(mentor)).expect(200)).body.items;

async function requestMeeting(mentor: User, menti: User) {
  const startsAt = new Date(Date.now() + 3 * DAY);
  return testPrisma.meeting.create({
    data: {
      tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'PENDING', format: 'ONLINE',
      startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000),
    },
  });
}

describe('Aynı çift, dört ekran, tek puan', () => {
  it('mentör listesi, menti listesi, mentörün talep kartı ve yönetici eşleşmesi aynı', async () => {
    const mentor = await withBigFive(await createMentor(tenantId), ocean(60, 70, 50, 80, 40));
    const menti = await withBigFive(await createMenti(tenantId), ocean(40, 80, 60, 70, 50));
    const admin = await createAdminUser(tenantId);
    const expected = 95.2; // sektör 100 × 0,6 + kişilik 88 × 0,4

    expect((await mentorList(menti))[0].matchScore).toBe(Math.round(expected));
    expect((await mentiList(mentor))[0].totalScore).toBe(expected);

    const meeting = await requestMeeting(mentor, menti);
    const pending = await http.get('/api/meetings?status=PENDING').set(headers(mentor)).expect(200);
    expect(pending.body.items[0].fit).toEqual({
      score: Math.round(expected),
      reason: 'Ortak sektör ve ilgi alanları · İletişim tarzları uyumlu',
    });

    await http.post(`/api/meetings/${meeting.id}/approve`).set(headers(mentor))
      .send({ locationUrl: 'https://meet.google.com/abc-defg-hij' }).expect(200);
    const matches = await http.get('/api/admin/matches').set(headers(admin)).expect(200);
    expect(matches.body.items[0]).toMatchObject({ predictedScore: expected, sectorScore: 100, characterScore: 88 });
  });

  it('talep kartındaki uyum yalnız talebin mentörüne gider', async () => {
    const mentor = await createMentor(tenantId);
    const menti = await createMenti(tenantId);
    await requestMeeting(mentor, menti);
    const res = await http.get('/api/meetings?status=PENDING').set(headers(menti)).expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).not.toHaveProperty('fit');
  });
});

describe('Puanın gerekçesi', () => {
  it('"Diğer" seçen iki kişi ortak sektörde sayılmaz; gerçek ortak etiket sayılır', async () => {
    const menti = await createMenti(tenantId, { sectorTags: ['diğer'] });
    const other = await createMentor(tenantId, { sectorTags: ['diğer'] });
    expect((await mentorList(menti))[0].compatibilityReason).not.toContain('Ortak sektör');

    await testPrisma.user.updateMany({ where: { id: { in: [menti.id, other.id] } }, data: { sectorTags: ['diğer', 'lojistik'] } });
    const [item] = await mentorList(menti);
    expect(item.compatibilityReason).toContain('Ortak sektör');
    expect(item.matchScore).toBe(94); // sektör 100 × 0,6 + kişilik (C mentör, D menti) 85 × 0,4
  });

  it('kişilikler birbirine uzaksa "iletişim tarzları uyumlu" denmez', async () => {
    await withBigFive(await createMentor(tenantId), ocean(100, 100, 100, 100, 100));
    const menti = await withBigFive(await createMenti(tenantId), ocean(20, 20, 20, 20, 20));
    expect((await mentorList(menti))[0].compatibilityReason).toBe('Ortak sektör ve ilgi alanları');
  });

  it('kimse barajı geçmezse liste yine kişilik uyumuna göre sıralanır ve doğru sebebi söyler', async () => {
    const mentor = await withBigFive(await createMentor(tenantId, { sectorTags: ['hukuk'] }), ocean(80, 80, 80, 80, 80));
    const far = await withBigFive(await createMenti(tenantId), ocean(20, 20, 20, 20, 20));
    const near = await withBigFive(await createMenti(tenantId), ocean(80, 80, 80, 80, 80));

    const items = await mentiList(mentor);
    expect(items.map((i: { mentiId: string }) => i.mentiId)).toEqual([near.id, far.id]);
    expect(items.map((i: { totalScore: number }) => i.totalScore)).toEqual([40, 16]);
    expect(items[0].fallbackLevel).toBe(3);
    expect(items[0].warnings[0]).not.toContain('Kişilik');
  });
});

describe('Kayıtta sektör düzeltme', () => {
  it('yeni sektör eskisinin yerine geçer; yöneticinin onayladığı özel etiket kalır', async () => {
    const menti = await createMenti(tenantId, { sectorTags: ['lojistik'] });
    const save = (sector: string) =>
      http.post('/api/users/profile/complete').set(headers(menti)).send({ sector }).expect(200);
    await save('Teknoloji');
    const res = await save('Sağlık');
    expect(res.body.user.sectorTags).toEqual(['lojistik', 'sağlık']);
  });
});

describe('Yönetici havuzu: kalite puanı', () => {
  it('değerlendirmesi olmayan mentörde puan yoktur; 3 değerlendirme ortalaması 3 ise puan görünür', async () => {
    const mentor = await createMentor(tenantId);
    const admin = await createAdminUser(tenantId);
    const quality = async () => {
      const res = await http.get('/api/admin/users?role=MENTOR').set(headers(admin)).expect(200);
      return res.body.items[0].qualityMultiplier;
    };
    expect(await quality()).toBeNull();

    for (let i = 0; i < 3; i++) {
      const menti = await createMenti(tenantId);
      const meeting = await requestMeeting(mentor, menti);
      await testPrisma.meetingCheckIn.create({
        data: { tenantId, meetingId: meeting.id, userId: menti.id, role: 'MENTI', overallRating: 3, progressRating: 3, continueIntent: 'EVET' },
      });
    }
    expect(await quality()).toBe(1);
  });
});
