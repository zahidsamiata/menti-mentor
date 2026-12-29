/**
 * AN-49 — GET /api/admin/evaluation-summary: görüşme değerlendirmelerinin toplu özeti.
 *
 * Güvence altına alınanlar:
 *  - Eşik KİŞİ sayısına uygulanır: aynı kişinin çok değerlendirmesi ortalamayı açmaz.
 *  - Tek gizli satır diğerlerinden çıkarılamaz (ikinci satır da gizlenir).
 *  - Serbest not, ad ve kimlik yanıtta yok (KARAR-67 A); başka kurum sayılmaz; yalnız yönetici.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { CheckInContinueIntent, User } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { buildAverage, buildDistribution } from '../src/services/evaluationSummary.service.js';

const tokenFor = (u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>) =>
  signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });

describe('buildAverage / buildDistribution (saf)', () => {
  it('iki kişinin on değerlendirmesi gizli; üç kişide ortalama tüm değerlendirmelerden', () => {
    const two = [{ userId: 'a', sum: 45, count: 9 }, { userId: 'b', sum: 1, count: 1 }];
    expect(buildAverage(two)).toEqual({ average: null, suppressed: true });
    expect(buildAverage([...two, { userId: 'c', sum: 4, count: 1 }])).toEqual({ average: 4.5, suppressed: false });
    expect(buildAverage([])).toEqual({ average: null, suppressed: false });
    // Soruyu boş geçen kişi eşiğe sayılmaz.
    expect(buildAverage([...two, { userId: 'c', sum: 0, count: 0 }]).suppressed).toBe(true);
  });

  const answers = (value: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ userId: `${value}-${i}`, value, count: 1 }));

  it('yalnız bir satır gizli kalacaksa görünenlerin en küçüğü de gizlenir', () => {
    const d = buildDistribution([...answers('A', 6), ...answers('B', 4), ...answers('C', 1)], ['A', 'B', 'C']);
    expect(d.options.map((o) => o.suppressed)).toEqual([false, true, true]);
    expect(d.options[0]!.percent).toBe(55);
  });

  it('herkes aynı cevabı verdiyse o satır da gizlidir; cevap yoksa boş', () => {
    expect(buildDistribution(answers('A', 5), ['A', 'B']).options.every((o) => o.percent === null)).toBe(true);
    expect(buildDistribution([], ['A'])).toEqual({ suppressed: false, empty: true, options: [] });
    expect(buildDistribution(answers('A', 2), ['A'])).toEqual({ suppressed: true, empty: false, options: [] });
  });
});

describe('GET /api/admin/evaluation-summary', () => {
  let http: TestAgent;
  beforeEach(async () => { await cleanDb(); http = agent(); });

  async function evaluatedMeeting(tenantId: string, mentorId: string, rating: number, intent: CheckInContinueIntent) {
    const menti = await createMenti(tenantId);
    const startsAt = new Date(Date.now() - 86_400_000);
    const meeting = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentorId, mentiUserId: menti.id, status: 'COMPLETED', format: 'ONLINE',
        startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000),
      },
    });
    await testPrisma.meetingCheckIn.create({
      data: {
        meetingId: meeting.id, tenantId, userId: menti.id, role: 'MENTI', overallRating: rating, progressRating: 3,
        continueIntent: intent, stepResult: 'YAPTIM', nextStep: 'GIZLI-ADIM', openNote: 'GIZLI-NOT', nextTopicNote: 'GIZLI-KONU',
      },
    });
    return { menti, meeting };
  }

  it('yönetici toplu özeti görür; başka kurum sayılmaz, not ve kimlik sızmaz', async () => {
    const tenant = await createTenant();
    const other = await createTenant();
    const admin = await createAdminUser(tenant.id);
    const mentor = await createMentor(tenant.id);
    const otherMentor = await createMentor(other.id);
    const mine = [];
    for (const rating of [5, 4, 3]) mine.push(await evaluatedMeeting(tenant.id, mentor.id, rating, 'EVET'));
    for (let i = 0; i < 3; i++) mine.push(await evaluatedMeeting(tenant.id, mentor.id, 4, 'BELIRSIZ'));
    for (let i = 0; i < 4; i++) await evaluatedMeeting(other.id, otherMentor.id, 1, 'HAYIR');
    // Tek mentörün değerlendirmesi → mentör tarafı gizli.
    await testPrisma.meetingCheckIn.create({
      data: {
        meetingId: mine[0]!.meeting.id, tenantId: tenant.id, userId: mentor.id, role: 'MENTOR',
        overallRating: 2, progressRating: 2, menteePreparedness: 2, continueIntent: 'EVET', concernTag: 'ILETISIM',
      },
    });

    const res = await http.get('/api/admin/evaluation-summary').set(tenantHeaders(tenant.id, tokenFor(admin))).expect(200);

    expect(res.body.meetings).toEqual({ completed: 6, evaluatedByMenti: 6, evaluatedByMentor: 1 });
    expect(res.body.byRole.MENTI.overall).toEqual({ average: 4, suppressed: false });
    expect(res.body.byRole.MENTI.continueIntent.options).toEqual([
      { value: 'EVET', percent: 50, suppressed: false },
      { value: 'BELIRSIZ', percent: null, suppressed: true },
      { value: 'HAYIR', percent: null, suppressed: true },
    ]);
    expect(res.body.byRole.MENTOR.overall).toEqual({ average: null, suppressed: true });
    expect(res.body.menteePreparedness.suppressed).toBe(true);
    expect(res.body.concerns).toEqual({ suppressed: true, empty: false, options: [] });
    expect(res.body.stepResults).toMatchObject({ suppressed: false, empty: false });
    expect(res.body.stepResults.options.map((o: { value: string }) => o.value)).toEqual(['YAPTIM', 'BASLADIM', 'YAPAMADIM']);
    expect(res.body.wantedMore.empty).toBe(true);

    const raw = JSON.stringify(res.body);
    for (const leaked of ['GIZLI', mentor.id, mentor.fullName, mine[0]!.menti.id]) expect(raw).not.toContain(leaked);
  });

  it('mentör ve menti 403', async () => {
    const tenant = await createTenant();
    for (const u of [await createMentor(tenant.id), await createMenti(tenant.id)]) {
      await http.get('/api/admin/evaluation-summary').set(tenantHeaders(tenant.id, tokenFor(u))).expect(403);
    }
  });
});
