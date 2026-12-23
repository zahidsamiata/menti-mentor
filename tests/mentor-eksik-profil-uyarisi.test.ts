/**
 * Mentörün "Sınırlı" kartı ve kendi ana sayfasındaki uyarı (izole test DB'si).
 *
 * Mentör uzmanlık eklemediğinde menti kartı "Sınırlı" görür. Uyarı aynı kuraldan beslenir ve mentör
 * becerisini PROFİL sayfasından ekleyince ikisi birlikte kaybolur.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createUserProfile } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { rankMentorsForMenti } from '../src/services/matching.js';
import type { User } from '@prisma/client';

describe('Mentörün eksik profil uyarısı', () => {
  let http: TestAgent;
  let tenantId: string;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
  });

  const headers = (u: Pick<User, 'id' | 'role' | 'fullName'>, inTenant = tenantId) =>
    tenantHeaders(inTenant, signToken({ sub: u.id, tenantId: inTenant, role: u.role, fullName: u.fullName }));

  async function missing(mentor: User, inTenant = tenantId) {
    const res = await http.get(`/api/mentors/${mentor.id}/dashboard-metrics`).set(headers(mentor, inTenant)).expect(200);
    return res.body.missingProfileCore;
  }

  // Ara sebep HTTP yanıtına girmez (menti yalnız nihai bayrağı görür), bu yüzden servisten okunur.
  async function isProfileFaded(menti: User) {
    const { items } = await rankMentorsForMenti({ mentiId: menti.id, mentiTenantId: tenantId, limit: 10 });
    return items[0]?.isProfileFaded;
  }

  const saveSkills = (mentor: User, skills: string[]) =>
    http.patch('/api/users/me/profile').set(headers(mentor)).send({ skills }).expect(200);

  it('profil sayfasından beceri eklenince uyarı ve "Sınırlı" etiketi birlikte kalkar', async () => {
    const mentor = await createMentor(tenantId);
    const menti = await createMenti(tenantId);
    await createUserProfile(mentor.id, { skillTags: [] });
    expect(await missing(mentor)).toBe('SKILLS');
    expect(await isProfileFaded(menti)).toBe(true);

    await saveSkills(mentor, ['Proje Yönetimi']);

    expect(await missing(mentor)).toBeNull();
    expect(await isProfileFaded(menti)).toBe(false);
  });

  it('büyük İ ile başlayan beceri de sayılır', async () => {
    const mentor = await createMentor(tenantId);
    await saveSkills(mentor, ['İletişim & PR']);
    const profile = await testPrisma.userProfile.findUniqueOrThrow({ where: { userId: mentor.id } });
    expect(profile.skillTags).toEqual(['iletişim & pr']);
    expect(await missing(mentor)).toBeNull();
  });

  it('beceri gönderilmeyen kayıt mevcut etiketleri silmez, boş liste siler', async () => {
    const mentor = await createMentor(tenantId);
    await saveSkills(mentor, ['Hukuk & Uyum']);
    await http.patch('/api/users/me/profile').set(headers(mentor)).send({ bioSummary: 'Kısa tanıtım' }).expect(200);
    expect(await missing(mentor)).toBeNull();
    await saveSkills(mentor, []);
    expect(await missing(mentor)).toBe('SKILLS');
  });

  it('kişilik sonucu yoksa önce o istenir', async () => {
    const mentor = await createMentor(tenantId);
    await testPrisma.user.update({ where: { id: mentor.id }, data: { discType: null } });
    await createUserProfile(mentor.id, { skillTags: ['satış'] });
    expect(await missing(mentor)).toBe('PERSONALITY');
  });

  it('konuk olduğu kurumda profili tam mentöre yanlış uyarı çıkmaz', async () => {
    const mentor = await createMentor(tenantId);
    await createUserProfile(mentor.id, { skillTags: ['satış'] });
    const host = await createTenant();
    await testPrisma.tenantMembership.create({ data: { userId: mentor.id, tenantId: host.id, role: 'MENTOR' } });
    expect(await missing(mentor, host.id)).toBeNull();
  });
});
