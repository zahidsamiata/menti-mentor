/**
 * Platform yöneticisinin "Kişiler" görünümü: bütün kurumlardaki kişiler ve çekirdek akışta nerede
 * kaldıkları.
 *
 * Gizlilik (PO 2026-12-29, "özel içerik kapalı kalsın"): e-posta maskeli döner; mesaj içeriği,
 * kişilik sonucu, değerlendirme puanı ve notlar SEÇİLMEZ. Kişilik testi ve yazışma yalnız
 * var/yok, sayı ve tarih olarak görünür.
 */
import type { MeetingStatus, UserRole } from '@prisma/client';
import { prisma } from '../db.js';
import { ANON_EMAIL_PREFIX, ANON_EMAIL_SUFFIX } from './gdprService.js';
import { displayCertificationStatus } from './certAttemptWindow.js';
import { ACTIVE_KVKK_CONSENT_SELECT, hasActiveKvkkConsent } from './consentIndicator.js';
import { maskEmail } from './mask.js';
import { isConfirmationPending, isConfirmedHeld } from './meetingConfirmation.js';
import { MENTOR_REMINDER_CONFIG, daysWaiting, findRepliedConversationIds } from './mentorResponseReminder.js';

export const PEOPLE_PAGE_SIZE = 50;
/** Kapanmış (anonimleştirilmiş) hesap artık bir kişi değildir: listelenmez, açılmaz, etkinleştirilmez. */
export const NOT_CLOSED_ACCOUNT = { NOT: { email: { startsWith: ANON_EMAIL_PREFIX, endsWith: ANON_EMAIL_SUFFIX } } };
/** Arama bellekte yapılır (Türkçe İ/ı ayrımı veritabanı ILIKE'ında güvenilir değil); tarama sınırsız olmasın. */
const MAX_SCANNED_PEOPLE = 5000;

export type PersonStep =
  | 'SUSPENDED' | 'REJECTED' | 'NO_MEMBERSHIP' | 'WAITING_APPROVAL' | 'ADMIN' | 'TEST_PENDING'
  | 'NO_REQUEST' | 'WAITING_REPLY' | 'NO_MEETING_YET' | 'MEETING_PLANNED' | 'MEETING_UNCONFIRMED' | 'MET'
  | 'REPLY_OWED' | 'NO_AVAILABILITY' | 'WAITING_REQUEST';

/** Kişinin (ya da mentörünün) bir şey yapması gereken adımlar; ötekiler beklenen durumdur. */
const STUCK_STEPS: ReadonlySet<PersonStep> = new Set<PersonStep>([
  'WAITING_APPROVAL', 'TEST_PENDING', 'NO_REQUEST', 'WAITING_REPLY', 'NO_MEETING_YET',
  'MEETING_UNCONFIRMED', 'REPLY_OWED', 'NO_AVAILABILITY',
]);

const ACCEPTED_STATUSES: ReadonlySet<MeetingStatus> = new Set<MeetingStatus>(['SCHEDULED', 'APPROVED', 'IN_PROGRESS']);

export interface PersonFacts {
  isActive: boolean;
  approvalStatus: 'PENDING' | 'APPROVED' | 'REJECTED';
  /** Kişinin adımları hangi rolden okunur; aktif üyeliği yoksa null. */
  role: UserRole | null;
  createdAt: Date;
  personalityDone: boolean;
  hasAvailability: boolean;
  meetingsHeld: number;
  plannedMeetingAt: Date | null;
  unconfirmedMeetingAt: Date | null;
  /** Yanıt bekleyen en eski talep: menti için gönderdiği, mentör için aldığı. */
  oldestWaitingAt: Date | null;
  /** Bekleyenlerden biri görüşme talebi mi? */
  hasPendingMeeting: boolean;
  /** Mentörün yanıtladığı yazışmanın son mesajı. */
  repliedConversationAt: Date | null;
}

/** Saf: kişi hangi adımda ve ne zamandan beri. */
export function computePersonStep(f: PersonFacts): { step: PersonStep; since: Date | null } {
  if (f.approvalStatus === 'REJECTED') return { step: 'REJECTED', since: null };
  if (!f.isActive) return { step: 'SUSPENDED', since: null };
  if (f.role === null) return { step: 'NO_MEMBERSHIP', since: null };
  if (f.approvalStatus === 'PENDING') return { step: 'WAITING_APPROVAL', since: f.createdAt };
  if (f.role === 'ADMIN') return { step: 'ADMIN', since: null };
  if (!f.personalityDone) return { step: 'TEST_PENDING', since: f.createdAt };
  // Mentör için yanıt borcu, geçmiş görüşmesi olsa da önce gelir: karşısında bekleyen biri var.
  if (f.role === 'MENTOR' && f.oldestWaitingAt) return { step: 'REPLY_OWED', since: f.oldestWaitingAt };
  if (f.plannedMeetingAt) return { step: 'MEETING_PLANNED', since: null };
  if (f.meetingsHeld > 0) return { step: 'MET', since: null };
  if (f.unconfirmedMeetingAt) return { step: 'MEETING_UNCONFIRMED', since: f.unconfirmedMeetingAt };
  if (f.role === 'MENTOR') {
    return f.hasAvailability
      ? { step: 'WAITING_REQUEST', since: null }
      : { step: 'NO_AVAILABILITY', since: f.createdAt };
  }
  // Görüşme talebi, yanıtlanmış yazışmadan önce gelir: menti adımını atmış, sıra mentördedir.
  if (f.hasPendingMeeting && f.oldestWaitingAt) return { step: 'WAITING_REPLY', since: f.oldestWaitingAt };
  if (f.repliedConversationAt) return { step: 'NO_MEETING_YET', since: f.repliedConversationAt };
  if (f.oldestWaitingAt) return { step: 'WAITING_REPLY', since: f.oldestWaitingAt };
  return { step: 'NO_REQUEST', since: f.createdAt };
}

/** Saf: adım, ilk hatırlatma süresi (3 gün) geçince "takıldı" sayılır. */
export function isStuck(step: PersonStep, waitingDays: number | null): boolean {
  return STUCK_STEPS.has(step) && waitingDays !== null && waitingDays >= MENTOR_REMINDER_CONFIG.reminder1AfterDays;
}

/** Saf: "Işık", "ISIK" ve "ışık" aynı aramada bulunsun. */
export function foldForSearch(value: string): string {
  return value.toLocaleLowerCase('tr').normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i').trim();
}

/** Ad parçası ya da TAM e-posta: e-posta parçasıyla arama, maskeli adresi deneyerek açmaya yarardı. */
export function matchesPersonQuery(person: { fullName: string; email: string }, query: string): boolean {
  const q = foldForSearch(query);
  if (q === '') return true;
  return foldForSearch(person.fullName).includes(q) || foldForSearch(person.email) === q;
}

const PERSON_SELECT = {
  id: true, tenantId: true, fullName: true, email: true, role: true, isActive: true,
  approvalStatus: true, createdAt: true, lastLoginAt: true, authProvider: true,
  discType: true, bigFiveProfile: true, // yalnız var/yok için okunur; yanıta KONMAZ
  consents: ACTIVE_KVKK_CONSENT_SELECT,
  memberships: {
    where: { isActive: true },
    orderBy: { createdAt: 'asc' as const },
    select: {
      tenantId: true, role: true, createdAt: true,
      certificationStatus: true, cooldownUntil: true, isCertified: true, learningJourneyCompletedAt: true,
      tenant: { select: { name: true, displayName: true } },
    },
  },
};

function fetchPeople(ids: string[]) {
  return prisma.user.findMany({ where: { id: { in: ids }, ...NOT_CLOSED_ACCOUNT }, select: PERSON_SELECT });
}
type PersonRecord = Awaited<ReturnType<typeof fetchPeople>>[number];

function primaryRole(person: PersonRecord): UserRole | null {
  const roles = person.memberships.map((m) => m.role);
  if (roles.length === 0) return null;
  if (roles.includes(person.role) && person.role !== 'ADMIN') return person.role;
  return roles.find((r) => r !== 'ADMIN') ?? 'ADMIN';
}

function fetchActivity(ids: string[]) {
  const party = { OR: [{ mentorUserId: { in: ids } }, { mentiUserId: { in: ids } }] };
  return Promise.all([
    prisma.conversation.findMany({
      where: party,
      select: {
        id: true, tenantId: true, mentorUserId: true, mentiUserId: true, createdAt: true, lastMessageAt: true,
        rejectedAt: true, mentorReminder1SentAt: true, mentorReminder2SentAt: true,
        mentor: { select: { fullName: true, isActive: true } },
        menti: { select: { fullName: true, isActive: true } },
        _count: { select: { messages: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.meeting.findMany({
      where: party,
      select: {
        id: true, tenantId: true, mentorUserId: true, mentiUserId: true, status: true, startsAt: true, createdAt: true,
        mentor: { select: { fullName: true, isActive: true } },
        menti: { select: { fullName: true, isActive: true } },
        _count: { select: { checkIns: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.availabilityBlock.groupBy({ by: ['userId'], where: { userId: { in: ids }, isActive: true }, _count: { _all: true } }),
  ]);
}

/** Yanıt bekleyen talep: yazışma ya da saati geçmemiş görüşme talebi. */
interface WaitingRequest {
  kind: 'CONVERSATION' | 'MEETING';
  id: string;
  tenantId: string;
  mentorUserId: string;
  mentorName: string;
  createdAt: Date;
  startsAt: Date | null;
  remindersSent: number;
}

async function buildSnapshots(people: PersonRecord[], now: Date) {
  const ids = people.map((p) => p.id);
  const [conversations, meetings, availability] = await fetchActivity(ids);
  const replied = await findRepliedConversationIds(conversations);
  const withAvailability = new Set(availability.map((a) => a.userId));

  return people.map((person) => {
    const role = primaryRole(person);
    const side = role === 'MENTOR' ? 'mentorUserId' : 'mentiUserId';
    const ownConversations = conversations.filter((c) => c[side] === person.id);
    const ownMeetings = meetings.filter((m) => m[side] === person.id);
    const toCheck = (m: (typeof meetings)[number]) => ({ status: m.status, checkInCount: m._count.checkIns });
    const held = ownMeetings.filter((m) => isConfirmedHeld(toCheck(m)));
    const planned = ownMeetings.filter((m) => ACCEPTED_STATUSES.has(m.status) && m.startsAt > now);
    const unconfirmed = ownMeetings.filter((m) => isConfirmationPending(toCheck(m)));

    const waiting: WaitingRequest[] = [
      ...ownConversations
        .filter((c) => !c.rejectedAt && !replied.has(c.id) && c.mentor.isActive && c.menti.isActive)
        .map((c) => ({
          kind: 'CONVERSATION' as const, id: c.id, tenantId: c.tenantId, mentorUserId: c.mentorUserId,
          mentorName: c.mentor.fullName, createdAt: c.createdAt, startsAt: null,
          remindersSent: [c.mentorReminder1SentAt, c.mentorReminder2SentAt].filter(Boolean).length,
        })),
      ...ownMeetings
        .filter((m) => m.status === 'PENDING' && m.startsAt > now && m.mentor.isActive && m.menti.isActive)
        .map((m) => ({
          kind: 'MEETING' as const, id: m.id, tenantId: m.tenantId, mentorUserId: m.mentorUserId,
          mentorName: m.mentor.fullName, createdAt: m.createdAt, startsAt: m.startsAt, remindersSent: 0,
        })),
    ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    const repliedAt = ownConversations
      .filter((c) => replied.has(c.id) && !c.rejectedAt)
      .map((c) => c.lastMessageAt)
      .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

    const personalityDone = person.discType !== null || person.bigFiveProfile !== null;
    const { step, since } = computePersonStep({
      isActive: person.isActive,
      approvalStatus: person.approvalStatus,
      role,
      createdAt: person.createdAt,
      personalityDone,
      hasAvailability: withAvailability.has(person.id),
      meetingsHeld: held.length,
      plannedMeetingAt: planned[0]?.startsAt ?? null,
      unconfirmedMeetingAt: unconfirmed[0]?.startsAt ?? null,
      oldestWaitingAt: waiting[0]?.createdAt ?? null,
      hasPendingMeeting: waiting.some((w) => w.kind === 'MEETING'),
      repliedConversationAt: repliedAt,
    });
    const waitingDays = since ? daysWaiting(since, now) : null;
    return {
      person, role, step, waitingDays, stuck: isStuck(step, waitingDays),
      personalityDone, held, planned, waiting, replied,
      conversations: ownConversations, meetings: ownMeetings,
      hasAvailability: withAvailability.has(person.id),
    };
  });
}
type PersonSnapshot = Awaited<ReturnType<typeof buildSnapshots>>[number];

function toRow(s: PersonSnapshot) {
  return {
    id: s.person.id,
    fullName: s.person.fullName,
    emailMasked: maskEmail(s.person.email),
    isActive: s.person.isActive,
    memberships: s.person.memberships.map((m) => ({
      tenantId: m.tenantId, tenantName: m.tenant.displayName ?? m.tenant.name, role: m.role,
    })),
    step: s.step,
    waitingDays: s.waitingDays,
    stuck: s.stuck,
    meetingsHeld: s.held.length,
    lastLoginAt: s.person.lastLoginAt,
  };
}

export type PeopleStatusFilter = 'STUCK' | 'SUSPENDED' | 'WAITING_APPROVAL';

export interface PeopleSearch {
  query?: string;
  tenantId?: string;
  role?: UserRole;
  status?: PeopleStatusFilter;
  page: number;
}

export async function searchPeople(search: PeopleSearch, now: Date = new Date()) {
  const membership = {
    isActive: true,
    ...(search.tenantId ? { tenantId: search.tenantId } : {}),
    ...(search.role ? { role: search.role } : {}),
  };
  const candidates = await prisma.user.findMany({
    where: {
      ...NOT_CLOSED_ACCOUNT,
      ...(search.tenantId || search.role ? { memberships: { some: membership } } : {}),
      ...(search.status === 'SUSPENDED' ? { isActive: false, approvalStatus: { not: 'REJECTED' } } : {}),
      ...(search.status === 'WAITING_APPROVAL' ? { isActive: true, approvalStatus: 'PENDING' } : {}),
    },
    select: { id: true, fullName: true, email: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MAX_SCANNED_PEOPLE,
  });
  const matchedIds = candidates.filter((c) => matchesPersonQuery(c, search.query ?? '')).map((c) => c.id);
  const from = (search.page - 1) * PEOPLE_PAGE_SIZE;

  const snapshotsOf = async (ids: string[]) => {
    const byId = new Map((await buildSnapshots(await fetchPeople(ids), now)).map((s) => [s.person.id, s]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  };

  if (search.status === 'STUCK') {
    // "Takıldı" hesaplanan bir durumdur; en uzun bekleyen önce.
    const stuck = (await snapshotsOf(matchedIds)).filter((s) => s.stuck)
      .sort((a, b) => (b.waitingDays ?? 0) - (a.waitingDays ?? 0));
    return { items: stuck.slice(from, from + PEOPLE_PAGE_SIZE).map(toRow), total: stuck.length, pageSize: PEOPLE_PAGE_SIZE };
  }
  const page = await snapshotsOf(matchedIds.slice(from, from + PEOPLE_PAGE_SIZE));
  return { items: page.map(toRow), total: matchedIds.length, pageSize: PEOPLE_PAGE_SIZE };
}

async function loadSnapshot(userId: string, now: Date): Promise<PersonSnapshot | null> {
  const [snapshot] = await buildSnapshots(await fetchPeople([userId]), now);
  return snapshot ?? null;
}

/** Hatırlatma kime gider: yanıt bekleyen taleplerde yanıtı borçlu mentöre, başka adımda takılanın kendisine. */
export type ReminderTarget =
  | { kind: 'MENTOR'; request: WaitingRequest }
  | { kind: 'SELF'; tenantId: string; tenantName: string };

function reminderTargetOf(s: PersonSnapshot): ReminderTarget | null {
  if (!STUCK_STEPS.has(s.step) || s.step === 'WAITING_APPROVAL') return null; // onay kurum yöneticisinin işi
  if (s.step === 'WAITING_REPLY' || s.step === 'REPLY_OWED') return s.waiting[0] ? { kind: 'MENTOR', request: s.waiting[0] } : null;
  const home = s.person.memberships.find((m) => m.role === s.role);
  return home ? { kind: 'SELF', tenantId: home.tenantId, tenantName: home.tenant.displayName ?? home.tenant.name } : null;
}

export async function findReminderTarget(userId: string, now: Date = new Date()) {
  const s = await loadSnapshot(userId, now);
  if (!s) return null;
  return { person: { id: s.person.id, email: s.person.email, fullName: s.person.fullName }, target: reminderTargetOf(s) };
}

export async function getPersonDetail(userId: string, now: Date = new Date()) {
  const s = await loadSnapshot(userId, now);
  if (!s) return null;
  const [lastAnswer, reportsAgainst] = await Promise.all([
    s.personalityDone
      ? prisma.bigFiveResponse.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } })
      : null,
    prisma.userReport.count({ where: { targetUserId: userId, status: { not: 'DISMISSED' } } }),
  ]);
  const target = reminderTargetOf(s);
  const isMentor = s.role === 'MENTOR';
  const lastHeld = s.held.map((m) => m.startsAt).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const firstRequest = [...s.conversations, ...s.meetings].map((r) => r.createdAt).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

  return {
    ...toRow(s),
    approvalStatus: s.person.approvalStatus,
    createdAt: s.person.createdAt,
    hasKvkkConsent: hasActiveKvkkConsent(s.person.consents),
    canIssuePasswordLink: s.person.isActive && s.person.authProvider === 'LOCAL' && s.person.memberships.length > 0,
    memberships: s.person.memberships.map((m) => ({
      tenantId: m.tenantId,
      tenantName: m.tenant.displayName ?? m.tenant.name,
      role: m.role,
      joinedAt: m.createdAt,
      certificationStatus: displayCertificationStatus(m, now),
      learningJourneyCompletedAt: m.learningJourneyCompletedAt,
    })),
    journey: {
      role: s.role,
      personalityDone: s.personalityDone,
      personalityDoneAt: lastAnswer?.createdAt ?? null,
      hasAvailability: isMentor ? s.hasAvailability : null,
      firstRequestAt: firstRequest,
      waitingFor: s.waiting[0]
        ? { mentorName: s.waiting[0].mentorName, since: s.waiting[0].createdAt, remindersSent: s.waiting[0].remindersSent }
        : null,
      nextMeetingAt: s.planned.map((m) => m.startsAt).sort((a, b) => a.getTime() - b.getTime())[0] ?? null,
      lastMeetingAt: lastHeld,
    },
    // İçerik YOK: yalnız kiminle, kaç mesaj, en son ne zaman.
    conversations: s.conversations.map((c) => ({
      id: c.id,
      otherName: isMentor ? c.menti.fullName : c.mentor.fullName,
      messageCount: c._count.messages,
      lastMessageAt: c.lastMessageAt,
      state: c.rejectedAt ? 'DECLINED' as const : s.replied.has(c.id) ? 'ANSWERED' as const : 'WAITING' as const,
    })),
    reportsAgainst,
    reminder: target && {
      to: target.kind === 'MENTOR' && target.request.mentorUserId !== s.person.id ? 'MENTOR' as const : 'SELF' as const,
      name: target.kind === 'MENTOR' ? target.request.mentorName : s.person.fullName,
    },
  };
}
