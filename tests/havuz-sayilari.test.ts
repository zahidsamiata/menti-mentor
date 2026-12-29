/**
 * Havuz sayıları (PO 2026-12-29): menti, mentör ve kurum yöneticisi aynı havuzu aynı sayıyla görür;
 * sayı ile listelenen kişiler birbirini tutar.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createAdminUser, createMenti, createMentor, createTenant } from './helpers/factories.js';
import type { Tenant } from '@prisma/client';

type LoginUser = { id: string; email: string; rawPassword: string };
type CandidatePage = { items: { mentiId: string }[]; total: number; poolTotal: number };

const PASSING = 5;
const FAILING = 2;

describe('Havuz sayıları', () => {
  let http: TestAgent;
  let tenant: Tenant;
  let mentor: LoginUser;
  let firstMenti: LoginUser;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenant = await createTenant(); // sınır varsayılan 50
    mentor = await createMentor(tenant.id, { sectorTags: ['hukuk'] });
    const mentis: LoginUser[] = [];
    for (let i = 0; i < PASSING + FAILING; i++) {
      mentis.push(await createMenti(tenant.id, { sectorTags: [i < PASSING ? 'hukuk' : 'finans'] }));
    }
    firstMenti = mentis[0]!;

    // Havuza girmemesi gerekenler: onay bekleyen, askıdaki ve başka kurumdaki üyeler.
    const pending = await createMenti(tenant.id, { sectorTags: ['hukuk'] });
    await testPrisma.user.update({ where: { id: pending.id }, data: { approvalStatus: 'PENDING' } });
    const suspended = await createMentor(tenant.id, { sectorTags: ['hukuk'] });
    await testPrisma.user.update({ where: { id: suspended.id }, data: { isActive: false } });
    const other = await createTenant();
    await createMentor(other.id, { sectorTags: ['hukuk'] });
    await createMenti(other.id, { sectorTags: ['hukuk'] });
  });

  async function get(user: LoginUser, path: string, status = 200): Promise<unknown> {
    const { accessToken } = await loginAs(http, user.email, user.rawPassword);
    const res = await http.get(path).set(tenantHeaders(tenant.id, accessToken)).expect(status);
    return res.body;
  }

  it('yönetici, mentör ve menti aynı havuz sayısını görür', async () => {
    const admin = await createAdminUser(tenant.id);
    expect(await get(admin, '/api/admin/pool-counts')).toEqual({ mentors: 1, mentis: PASSING + FAILING });
    expect(await get(mentor, `/api/mentors/${mentor.id}/candidates`))
      .toMatchObject({ total: PASSING, poolTotal: PASSING + FAILING, fallbackLevel: 0 });
    expect(await get(firstMenti, `/api/mentis/${firstMenti.id}/mentor-matches`))
      .toMatchObject({ total: 1, poolTotal: 1, thresholdOutcome: 'ALL_PASS' });
  });

  it('mentörün listesi sayfa sayfa tamamlanır: tekrar ve eksik yok, toplam değişmez', async () => {
    const seen: string[] = [];
    for (let offset = 0; offset < PASSING; offset += 2) {
      const page = await get(mentor, `/api/mentors/${mentor.id}/candidates?limit=2&offset=${offset}`) as CandidatePage;
      expect(page.total).toBe(PASSING);
      seen.push(...page.items.map((i) => i.mentiId));
    }
    expect(seen).toHaveLength(PASSING);
    expect(new Set(seen).size).toBe(PASSING);
  });

  it('sınırı geçen menti yoksa hepsi sayılır ve listelenir', async () => {
    await testPrisma.tenant.update({ where: { id: tenant.id }, data: { minMatchScoreThreshold: 100 } });
    const page = await get(mentor, `/api/mentors/${mentor.id}/candidates`) as CandidatePage;
    expect(page).toMatchObject({ total: PASSING + FAILING, poolTotal: PASSING + FAILING, fallbackLevel: 3 });
    expect(page.items).toHaveLength(PASSING + FAILING);
  });

  it('yönetici sayıları mentöre ve mentiye kapalı', async () => {
    await get(mentor, '/api/admin/pool-counts', 403);
    await get(firstMenti, '/api/admin/pool-counts', 403);
  });
});
