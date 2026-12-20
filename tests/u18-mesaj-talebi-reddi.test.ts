/**
 * U-18 — mentör kendisine gelen mesaj talebini (konuşmayı) nazikçe reddeder (KARAR-97 EVET).
 *
 * Uç: POST /api/conversations/:id/reject (conversationController.rejectConversation).
 * Kurallar:
 *   - kimlik oturumdan; yalnız konuşmanın MENTÖRÜ reddeder (menti/admin/başka mentör/başka kurum → 404)
 *   - gövde almaz (ret sebebi saklanmaz) → fazladan alan 400
 *   - reddedilen konuşmaya ne mentör ne menti yazabilir (409); "yeniden başlat" da 409
 *   - idempotent; Match satırı YAZILMAZ
 * Negatif testlerde kaynak DEĞİŞMEZ — DB'den okunarak doğrulanır.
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

describe('U-18 — mesaj talebi reddi (Conversation.rejectedAt)', () => {
  let http: TestAgent;
  let tenantId: string;
  let otherTenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let otherMentor: Awaited<ReturnType<typeof createMentor>>;
  let foreignMentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    otherTenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    otherMentor = await createMentor(tenantId);
    foreignMentor = await createMentor(otherTenantId);
    menti = await createMenti(tenantId);
    admin = await createAdminUser(tenantId);
  });

  async function startConversation(msg = 'Merhaba, sizinle çalışmak istiyorum çünkü sektörünüz ilgi alanım.') {
    const res = await http
      .post('/api/conversations')
      .set(tenantHeaders(tenantId, tokenFor(menti)))
      .send({ mentorUserId: mentor.id, message: msg })
      .expect(201);
    return res.body.conversation.id as string;
  }

  async function rejectedAtOf(id: string) {
    const row = await testPrisma.conversation.findUnique({ where: { id }, select: { rejectedAt: true } });
    return row?.rejectedAt ?? null;
  }

  it('mentör kendi konuşmasını reddeder — 200, rejectedAt dolu; Match satırı YAZILMAZ', async () => {
    const convId = await startConversation();
    const res = await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .expect(200);
    expect(res.body.conversation.id).toBe(convId);
    expect(res.body.conversation.rejectedAt).toBeTruthy();
    expect(Object.keys(res.body.conversation).sort()).toEqual(['id', 'rejectedAt']);
    expect(await rejectedAtOf(convId)).toBeInstanceOf(Date);
    expect(await testPrisma.match.count()).toBe(0);
  });

  it('oturumsuz istek 401, konuşma değişmez', async () => {
    const convId = await startConversation();
    await http.post(`/api/conversations/${convId}/reject`).set(tenantHeaders(tenantId)).expect(401);
    expect(await rejectedAtOf(convId)).toBeNull();
  });

  it('menti reddedemez (404), konuşma değişmez', async () => {
    const convId = await startConversation();
    await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(menti)))
      .expect(404);
    expect(await rejectedAtOf(convId)).toBeNull();
  });

  it('aynı kurumun admini reddedemez (404), konuşma değişmez', async () => {
    const convId = await startConversation();
    await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(admin)))
      .expect(404);
    expect(await rejectedAtOf(convId)).toBeNull();
  });

  it('IDOR: aynı kurumdaki BAŞKA mentör reddedemez (404), konuşma değişmez', async () => {
    const convId = await startConversation();
    await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(otherMentor)))
      .expect(404);
    expect(await rejectedAtOf(convId)).toBeNull();
  });

  it('BAŞKA KURUMUN mentörü reddedemez (404), konuşma değişmez', async () => {
    const convId = await startConversation();
    await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(otherTenantId, tokenFor(foreignMentor)))
      .expect(404);
    expect(await rejectedAtOf(convId)).toBeNull();
  });

  it('paylaşılan havuz: konuşmanın mentörü kendi (ana) kurumundan reddedebilir (200)', async () => {
    const conv = await testPrisma.conversation.create({
      data: { tenantId, mentorUserId: foreignMentor.id, mentiUserId: menti.id },
    });
    await http
      .post(`/api/conversations/${conv.id}/reject`)
      .set(tenantHeaders(otherTenantId, tokenFor(foreignMentor)))
      .expect(200);
    expect(await rejectedAtOf(conv.id)).toBeInstanceOf(Date);
  });

  it('gövdede ret sebebi gönderilirse 400 (sebep saklanmaz), konuşma değişmez', async () => {
    const convId = await startConversation();
    await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .send({ reason: 'profil uygun değil' })
      .expect(400);
    expect(await rejectedAtOf(convId)).toBeNull();
  });

  it('olmayan konuşma 404', async () => {
    await http
      .post('/api/conversations/yok-boyle-bir-konusma/reject')
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .expect(404);
  });

  it('reddedilen konuşmaya mentör de menti de yazamaz (409), mesaj eklenmez; thread ve inbox rejectedAt döner', async () => {
    const convId = await startConversation();
    await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .expect(200);

    const asMentor = await http
      .post(`/api/conversations/${convId}/messages`)
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .send({ message: 'artık yazamam' })
      .expect(409);
    expect(asMentor.body.error).toBe('CONVERSATION_REJECTED');
    await http
      .post(`/api/conversations/${convId}/messages`)
      .set(tenantHeaders(tenantId, tokenFor(menti)))
      .send({ message: 'ben de yazamam' })
      .expect(409);
    expect(await testPrisma.message.count({ where: { conversationId: convId } })).toBe(1);

    const thread = await http
      .get(`/api/conversations/${convId}/messages`)
      .set(tenantHeaders(tenantId, tokenFor(menti)))
      .expect(200);
    expect(thread.body.rejectedAt).toBeTruthy();
    expect(thread.body.messages).toHaveLength(1); // geçmiş salt-okunur kalır

    const inbox = await http
      .get('/api/conversations')
      .set(tenantHeaders(tenantId, tokenFor(menti)))
      .expect(200);
    expect(inbox.body.items[0].rejectedAt).toBeTruthy();
  });

  it('reddedilen çifte "yeniden başlat" (POST /api/conversations) 409 — mesaj sızmaz, yeni talep açılmaz', async () => {
    const convId = await startConversation();
    await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .expect(200);
    const requestsBefore = await testPrisma.matchRequest.count();

    const res = await http
      .post('/api/conversations')
      .set(tenantHeaders(tenantId, tokenFor(menti)))
      .send({ mentorUserId: mentor.id, message: 'tekrar deniyorum' })
      .expect(409);
    expect(res.body.error).toBe('CONVERSATION_REJECTED');
    expect(await testPrisma.message.count({ where: { conversationId: convId } })).toBe(1);
    expect(await testPrisma.matchRequest.count()).toBe(requestsBefore);
  });

  it('idempotent: ikinci ret de 200 döner, rejectedAt değişmez', async () => {
    const convId = await startConversation();
    const first = await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .expect(200);
    const second = await http
      .post(`/api/conversations/${convId}/reject`)
      .set(tenantHeaders(tenantId, tokenFor(mentor)))
      .expect(200);
    expect(second.body.conversation.rejectedAt).toBe(first.body.conversation.rejectedAt);
  });
});
