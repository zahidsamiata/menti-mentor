/**
 * KARAR-109 A — anlaşma taslağını mentör hazırlar, menti onaylar ya da kabul etmez.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { MeetingStatus, User } from '@prisma/client';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('KARAR-109 A: anlaşma taslağı', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;

  const as = (u: Pick<User, 'id' | 'role' | 'fullName'>) =>
    tenantHeaders(tenantId, signToken({ sub: u.id, tenantId, role: u.role, fullName: u.fullName }));

  const meetingWith = (status: MeetingStatus) => testPrisma.meeting.create({
    data: {
      tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status,
      startsAt: new Date(Date.now() - 2 * HOUR), endsAt: new Date(Date.now() - HOUR),
    },
  });

  const payload = () => ({
    mentorId: mentor.id, mentiId: menti.id, meetingFrequency: 'BIWEEKLY', communicationChannel: 'ONLINE',
    durationWeeks: 12, targetMeetings: 6, mentiGoal: 'İlk iş başvurusunu hazırlamak.', privacyAgreed: true,
  });
  const draft = async () =>
    (await http.post('/api/agreements').set(as(mentor)).send(payload()).expect(201)).body as { id: string; mentorConfirmedAt: string | null };

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
  });

  it('mentör hazırlar, yalnız mentinin onayı kalır; onayla ACTIVE olur ve süre onaydan başlar', async () => {
    await meetingWith('COMPLETED');
    const created = await draft();
    expect(created.mentorConfirmedAt).not.toBeNull();
    // Taslak 10 gün beklemiş gibi: süre taslaktan değil onaydan sayılmalı.
    await testPrisma.mentorshipAgreement.update({
      where: { id: created.id }, data: { expiresAt: new Date(Date.now() + 74 * DAY) },
    });

    const res = await http.post(`/api/agreements/${created.id}/confirm`).set(as(menti)).expect(200);
    expect(res.body.status).toBe('ACTIVE');
    const daysLeft = (Date.parse(res.body.expiresAt as string) - Date.now()) / DAY;
    expect(daysLeft).toBeGreaterThan(83);
  });

  it('menti taslak hazırlayamaz (403) ve kayıt oluşmaz', async () => {
    await meetingWith('COMPLETED');
    await http.post('/api/agreements').set(as(menti)).send(payload()).expect(403);
    expect(await testPrisma.mentorshipAgreement.count()).toBe(0);
  });

  it.each(['PENDING', 'CANCELLED'] as const)('yalnız %s görüşmesi varsa taslak 409 GORUSME_YOK', async (status) => {
    await meetingWith(status);
    const res = await http.post('/api/agreements').set(as(mentor)).send(payload()).expect(409);
    expect(res.body.error).toBe('GORUSME_YOK');
    expect(await testPrisma.mentorshipAgreement.count()).toBe(0);
  });

  it('menti taslağı kabul etmezse kapanır ve mentör yeni taslak hazırlayabilir', async () => {
    await meetingWith('COMPLETED');
    const first = await draft();
    const ended = await http.post(`/api/agreements/${first.id}/end`).set(as(menti)).expect(200);
    expect(ended.body.status).toBe('ENDED');
    await http.post(`/api/agreements/${first.id}/end`).set(as(menti)).expect(409);
    await draft();
  });

  it('liste: hazırlanabilecek menti görünür, taslaktan sonra listeden düşer; iki taraf anlaşmayı görür', async () => {
    await meetingWith('COMPLETED');
    await meetingWith('SCHEDULED');
    const before = await http.get('/api/agreements').set(as(mentor)).expect(200);
    expect(before.body).toEqual({ items: [], draftableMentees: [{ id: menti.id, fullName: menti.fullName, requestMessage: null }] });

    const created = await draft();
    const after = await http.get('/api/agreements').set(as(mentor)).expect(200);
    expect(after.body.draftableMentees).toEqual([]);
    expect(after.body.items).toHaveLength(1);

    const mine = await http.get('/api/agreements').set(as(menti)).expect(200);
    expect(mine.body.draftableMentees).toEqual([]);
    expect(mine.body.items[0]).toMatchObject({ id: created.id, mentor: { id: mentor.id, fullName: mentor.fullName } });
    expect(Object.keys(mine.body.items[0].mentor as object).sort()).toEqual(['fullName', 'id']);
  });

  it('negatif: üçüncü kişi listede başkasının anlaşmasını görmez; oturumsuz 401', async () => {
    await meetingWith('COMPLETED');
    await draft();
    const outsider = await createMentor(tenantId);
    const res = await http.get('/api/agreements').set(as(outsider)).expect(200);
    expect(res.body).toEqual({ items: [], draftableMentees: [] });
    await http.get('/api/agreements').set(tenantHeaders(tenantId)).expect(401);
  });

  it('çan: menti taslak bildirimini görür, onaylayınca kaybolur; mentörde çıkmaz', async () => {
    await meetingWith('COMPLETED');
    const created = await draft();
    const kinds = async (u: Pick<User, 'id' | 'role' | 'fullName'>) =>
      ((await http.get('/api/notifications').set(as(u)).expect(200)).body.items as { kind: string; href: string }[]);

    expect(await kinds(menti)).toContainEqual(
      expect.objectContaining({ kind: 'agreement_draft', href: `/menti/agreement/${created.id}` }),
    );
    expect((await kinds(mentor)).map((i) => i.kind)).not.toContain('agreement_draft');

    await http.post(`/api/agreements/${created.id}/confirm`).set(as(menti)).expect(200);
    expect((await kinds(menti)).map((i) => i.kind)).not.toContain('agreement_draft');
  });
});
