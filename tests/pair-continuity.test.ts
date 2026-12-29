/** Devamlılık göstergesi: ilk görüşmesini yapan çiftlerin kaçı devam etti (KPI `stats.continuity` + CSV). */
import { describe, it, expect, beforeEach } from 'vitest';
import type { MeetingStatus } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { buildPairContinuity, PAIR_CONTINUITY_CONFIG } from '../src/services/pairContinuity.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_DAYS = PAIR_CONTINUITY_CONFIG.minDaysSinceFirstMeeting;

describe('buildPairContinuity (saf)', () => {
  const now = new Date('2026-12-29T10:00:00Z');
  const at = (mentiUserId: string, daysAgo: number) =>
    ({ mentorUserId: 'm', mentiUserId, startsAt: new Date(now.getTime() - daysAgo * DAY_MS) });

  it('ölçülecek çift yoksa yüzde null', () => {
    expect(buildPairContinuity([at('a', MIN_DAYS - 1)], [], now)).toMatchObject({ eligiblePairs: 0, percent: null });
  });

  it('ikinci görüşme ya da onaylı ileri tarih devam sayılır; sınır günü dahildir', () => {
    const held = [at('a', 60), at('a', 5), at('b', MIN_DAYS), at('c', 60)];
    expect(buildPairContinuity(held, [at('b', -3)], now)).toMatchObject({ continuedPairs: 2, eligiblePairs: 3, percent: 67 });
  });
});

describe('GET /api/admin/kpi — continuity', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentorId: string;
  let headers: Record<string, string>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentorId = (await createMentor(tenantId)).id;
    const admin = await createAdminUser(tenantId);
    headers = tenantHeaders(tenantId, signToken({ sub: admin.id, tenantId, role: admin.role, fullName: admin.fullName }));
  });

  async function addMeeting(mentiId: string, daysAgo: number, status: MeetingStatus, evaluated = true, tenant = tenantId, mentor = mentorId) {
    const startsAt = new Date(Date.now() - daysAgo * DAY_MS);
    const { id } = await testPrisma.meeting.create({
      data: { tenantId: tenant, mentorUserId: mentor, mentiUserId: mentiId, status, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) },
    });
    if (status === 'COMPLETED' && evaluated) {
      await testPrisma.meetingCheckIn.create({
        data: { meetingId: id, tenantId: tenant, userId: mentiId, role: 'MENTI', overallRating: 4, progressRating: 4, continueIntent: 'EVET' },
      });
    }
  }

  it('iptal, bekleyen talep, teyitsiz görüşme ve başka kurum sayılmaz', async () => {
    const [returned, planned, stopped] = await Promise.all([createMenti(tenantId), createMenti(tenantId), createMenti(tenantId)]);
    for (const menti of [returned, planned, stopped]) await addMeeting(menti.id, 60, 'COMPLETED');
    await addMeeting(returned.id, 10, 'COMPLETED');
    await addMeeting(planned.id, -5, 'SCHEDULED');
    await addMeeting(stopped.id, 20, 'CANCELLED');
    await addMeeting(stopped.id, 15, 'COMPLETED', false);
    await addMeeting(stopped.id, -5, 'PENDING');

    const other = await createTenant();
    const otherMentor = await createMentor(other.id);
    await addMeeting((await createMenti(other.id)).id, 60, 'COMPLETED', true, other.id, otherMentor.id);

    const res = await http.get('/api/admin/kpi').set(headers).expect(200);
    expect(res.body.stats.continuity).toEqual({ continuedPairs: 2, eligiblePairs: 3, percent: 67, minDaysSinceFirstMeeting: MIN_DAYS });

    const csv = await http.get('/api/admin/kpi/export').set(headers).buffer(true).expect(200);
    expect(csv.text).toContain('Devamlılık;İlk görüşmeden sonra devam eden çiftler (%);67;');
  });
});
