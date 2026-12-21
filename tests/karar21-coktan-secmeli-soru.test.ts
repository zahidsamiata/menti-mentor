/**
 * KARAR-21 A — kurum anketi sorusunda cevap tipi: Likert (varsayılan) + çoktan seçmeli.
 * Kurum yöneticisi şıklı soru ekler; üye kurum anketini görür ve şık seçer (UserResponse.value = şık sırası);
 * eski Likert sorular aynen çalışır.
 * NEGATİF: şıksız/tek şıklı/tekrarlı şık 400 · Likert'e şık 400 · aralık dışı cevap 400 · başka kurumun
 * sorusu 404 · gizlenmiş global soru 404 · mentör/menti soru ekleyemez 403 · çoktan seçmeli soru DISC yanıt
 * yolundan cevaplanamaz · başka kişinin cevabı listede dönmez.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMenti, createMentor } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import type { User } from '@prisma/client';

function h(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): Record<string, string> {
  return tenantHeaders(u.tenantId, signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName }));
}

const CHOICE = {
  text: 'En çok hangi konuda destek istersin?',
  category: 'STK_CUSTOM',
  answerType: 'MULTIPLE_CHOICE',
  options: ['Kariyer', 'Teknik beceri', 'Ağ kurma'],
};

describe('KARAR-21 A: çoktan seçmeli kurum anketi sorusu', () => {
  let http: TestAgent;
  let tenantId: string;
  let admin: User;
  let menti: User;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    admin = await createAdminUser(tenantId);
    menti = await createMenti(tenantId);
  });

  async function createChoice(): Promise<string> {
    const res = await http.post('/api/questions').set(h(admin)).send(CHOICE).expect(201);
    expect(res.body).toMatchObject({ answerType: 'MULTIPLE_CHOICE', options: CHOICE.options, tenantId });
    return res.body.id as string;
  }

  it('yönetici şıklı soru ekler; yönetici listesinde tip ve şıklarla görünür', async () => {
    const id = await createChoice();
    const list = await http.get('/api/questions').set(h(admin)).expect(200);
    const row = (list.body.stkQuestions as Array<{ id: string; answerType: string; options: string[] }>).find((q) => q.id === id);
    expect(row).toMatchObject({ answerType: 'MULTIPLE_CHOICE', options: CHOICE.options });
  });

  it('tip verilmezse soru Likert olur (eski davranış), şık listesi boş', async () => {
    const res = await http.post('/api/questions').set(h(admin))
      .send({ text: 'Programdan memnun musun? (1-5)', category: 'STK_CUSTOM' }).expect(201);
    expect(res.body).toMatchObject({ answerType: 'LIKERT', options: [] });
  });

  it('negatif: şıksız / tek şıklı / tekrarlı şık / Likert+şık → 400, kayıt yok', async () => {
    const bad = [
      { ...CHOICE, options: [] },
      { ...CHOICE, options: ['Tek'] },
      { ...CHOICE, options: ['Kariyer', 'kariyer'] },
      { ...CHOICE, options: ['A', ' '] },
      { ...CHOICE, answerType: 'LIKERT' },
      { ...CHOICE, options: Array.from({ length: 11 }, (_, i) => `Şık ${i}`) },
    ];
    for (const body of bad) {
      const res = await http.post('/api/questions').set(h(admin)).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await testPrisma.question.count({ where: { tenantId } })).toBe(0);
  });

  it('negatif: mentör/menti soru ekleyemez (403)', async () => {
    const mentor = await createMentor(tenantId);
    for (const u of [mentor, menti]) {
      expect((await http.post('/api/questions').set(h(u)).send(CHOICE)).status).toBe(403);
    }
  });

  it('üye kurum anketini görür, şık seçer; cevap şıkkın sırası olarak kaydedilir ve güncellenebilir', async () => {
    const id = await createChoice();
    const likert = await testPrisma.question.create({
      data: { tenantId, text: 'Programdan memnun musun?', category: 'STK_CUSTOM', order: 1 },
    });

    const list = await http.get('/api/questions/institution').set(h(menti)).expect(200);
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items.find((q: { id: string }) => q.id === id)).toMatchObject({ answerType: 'MULTIPLE_CHOICE', options: CHOICE.options, myValue: null });
    expect(list.body.items.find((q: { id: string }) => q.id === likert.id)).toMatchObject({ answerType: 'LIKERT', options: [], myValue: null });

    await http.post(`/api/questions/institution/${id}/answer`).set(h(menti)).send({ value: 2 }).expect(200);
    await http.post(`/api/questions/institution/${likert.id}/answer`).set(h(menti)).send({ value: 5 }).expect(200);
    await http.post(`/api/questions/institution/${id}/answer`).set(h(menti)).send({ value: 3 }).expect(200);

    const row = await testPrisma.userResponse.findUnique({ where: { userId_questionId: { userId: menti.id, questionId: id } } });
    expect(row?.value).toBe(3);
    const again = await http.get('/api/questions/institution').set(h(menti)).expect(200);
    expect(again.body.items.find((q: { id: string }) => q.id === id).myValue).toBe(3);
    expect(again.body.items.find((q: { id: string }) => q.id === likert.id).myValue).toBe(5);
  });

  it('negatif: aralık dışı cevap 400 (şık sayısı / Likert 1-5), kayıt yok', async () => {
    const id = await createChoice();
    const likert = await testPrisma.question.create({ data: { tenantId, text: 'Likert soru metni', category: 'STK_CUSTOM' } });
    for (const value of [0, 4, -1]) {
      expect((await http.post(`/api/questions/institution/${id}/answer`).set(h(menti)).send({ value })).status).toBe(400);
    }
    expect((await http.post(`/api/questions/institution/${likert.id}/answer`).set(h(menti)).send({ value: 6 })).status).toBe(400);
    expect((await http.post(`/api/questions/institution/${id}/answer`).set(h(menti)).send({ value: 1.5 })).status).toBe(400);
    expect(await testPrisma.userResponse.count({ where: { userId: menti.id } })).toBe(0);
  });

  it('negatif: başka kurumun sorusu listede yok, cevaplanamaz (404)', async () => {
    const otherTenant = await createTenant();
    const other = await testPrisma.question.create({
      data: { tenantId: otherTenant.id, text: 'Başka kurum sorusu', category: 'STK_CUSTOM', answerType: 'MULTIPLE_CHOICE', options: ['A', 'B'] },
    });
    const list = await http.get('/api/questions/institution').set(h(menti)).expect(200);
    expect(list.body.items).toHaveLength(0);
    expect((await http.post(`/api/questions/institution/${other.id}/answer`).set(h(menti)).send({ value: 1 })).status).toBe(404);
  });

  it('negatif: kurumun gizlediği global soru listede yok, cevaplanamaz (404); DISC sorusu bu yoldan cevaplanamaz', async () => {
    const global = await testPrisma.question.create({ data: { tenantId: null, text: 'Global STK sorusu', category: 'STK_CUSTOM' } });
    await testPrisma.questionHide.create({ data: { questionId: global.id, tenantId } });
    const disc = await testPrisma.question.create({ data: { tenantId: null, text: 'DISC sorusu metni', category: 'DISC_ASSESSMENT', discDimension: 'D' } });
    const list = await http.get('/api/questions/institution').set(h(menti)).expect(200);
    expect(list.body.items).toHaveLength(0);
    expect((await http.post(`/api/questions/institution/${global.id}/answer`).set(h(menti)).send({ value: 1 })).status).toBe(404);
    expect((await http.post(`/api/questions/institution/${disc.id}/answer`).set(h(menti)).send({ value: 1 })).status).toBe(404);
  });

  it('negatif: çoktan seçmeli soru eski DISC yanıt yolundan cevaplanamaz (aralık dışı değer yazılamasın)', async () => {
    const id = await createChoice();
    expect((await http.post(`/api/questions/${id}/respond`).set(h(menti)).send({ value: 5 })).status).toBe(404);
    expect((await http.post('/api/questions/respond').set(h(menti)).send({ responses: [{ questionId: id, value: 5 }] })).status).toBe(400);
    expect(await testPrisma.userResponse.count({ where: { userId: menti.id } })).toBe(0);
  });

  it('negatif: kişi yalnız kendi cevabını görür; gövdede başka alan 400', async () => {
    const id = await createChoice();
    const other = await createMenti(tenantId);
    await http.post(`/api/questions/institution/${id}/answer`).set(h(other)).send({ value: 1 }).expect(200);
    const list = await http.get('/api/questions/institution').set(h(menti)).expect(200);
    expect(list.body.items[0].myValue).toBeNull();
    expect((await http.post(`/api/questions/institution/${id}/answer`).set(h(menti)).send({ value: 1, userId: other.id })).status).toBe(400);
  });

  it('negatif: girişsiz istek 401', async () => {
    expect((await http.get('/api/questions/institution').set({ 'X-Tenant-Id': tenantId })).status).toBe(401);
  });
});
