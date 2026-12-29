/**
 * "Son hareketler": bütün kurumlarda olan bitenin kısa akışı. Ayrı bir olay tablosu yok; mevcut
 * kayıtların tarihlerinden türetilir. Mesaj/talep metni ve puan SEÇİLMEZ.
 */
import { prisma } from '../db.js';
import { CONFIRMED_HELD_WHERE } from './meetingConfirmation.js';

export const ACTIVITY_LIMIT = 20;

export type ActivityKind = 'TENANT_CREATED' | 'JOINED' | 'WROTE_TO_MENTOR' | 'REQUESTED_MEETING' | 'MET' | 'EVALUATED';

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  at: Date;
  tenantId: string;
  tenantName: string;
  person: { id: string; fullName: string } | null;
}

/** Saf: en yeni önce, sabit uzunlukta. Eşit zamanda sıra kimlikle belirlenir (yenilemede oynamasın). */
export function mergeActivity<T extends { id: string; at: Date }>(groups: ReadonlyArray<ReadonlyArray<T>>, limit = ACTIVITY_LIMIT): T[] {
  return groups.flat().sort((a, b) => b.at.getTime() - a.at.getTime() || a.id.localeCompare(b.id)).slice(0, limit);
}

export async function getRecentActivity(now: Date = new Date()): Promise<ActivityItem[]> {
  const take = ACTIVITY_LIMIT;
  const person = { select: { id: true, fullName: true } };
  const [tenants, joins, conversations, requests, held, checkIns] = await Promise.all([
    prisma.tenant.findMany({ take, orderBy: { createdAt: 'desc' }, select: { id: true, createdAt: true } }),
    prisma.tenantMembership.findMany({
      take, orderBy: { createdAt: 'desc' }, where: { isActive: true },
      select: { id: true, tenantId: true, createdAt: true, user: person },
    }),
    prisma.conversation.findMany({
      take, orderBy: { createdAt: 'desc' },
      select: { id: true, tenantId: true, createdAt: true, menti: person },
    }),
    prisma.meeting.findMany({
      take, orderBy: { createdAt: 'desc' },
      select: { id: true, tenantId: true, createdAt: true, menti: person },
    }),
    prisma.meeting.findMany({
      take, orderBy: { startsAt: 'desc' }, where: { ...CONFIRMED_HELD_WHERE, startsAt: { lte: now } },
      select: { id: true, tenantId: true, startsAt: true, menti: person },
    }),
    prisma.meetingCheckIn.findMany({
      take, orderBy: { submittedAt: 'desc' },
      select: { id: true, tenantId: true, submittedAt: true, user: person },
    }),
  ]);

  const items = mergeActivity<Omit<ActivityItem, 'tenantName'>>([
    tenants.map((t) => ({ id: `tenant-${t.id}`, kind: 'TENANT_CREATED' as const, at: t.createdAt, tenantId: t.id, person: null })),
    joins.map((j) => ({ id: `join-${j.id}`, kind: 'JOINED' as const, at: j.createdAt, tenantId: j.tenantId, person: j.user })),
    conversations.map((c) => ({ id: `conv-${c.id}`, kind: 'WROTE_TO_MENTOR' as const, at: c.createdAt, tenantId: c.tenantId, person: c.menti })),
    requests.map((m) => ({ id: `request-${m.id}`, kind: 'REQUESTED_MEETING' as const, at: m.createdAt, tenantId: m.tenantId, person: m.menti })),
    held.map((m) => ({ id: `held-${m.id}`, kind: 'MET' as const, at: m.startsAt, tenantId: m.tenantId, person: m.menti })),
    checkIns.map((c) => ({ id: `checkin-${c.id}`, kind: 'EVALUATED' as const, at: c.submittedAt, tenantId: c.tenantId, person: c.user })),
  ]);
  const names = new Map(
    (await prisma.tenant.findMany({
      where: { id: { in: [...new Set(items.map((i) => i.tenantId))] } },
      select: { id: true, name: true, displayName: true },
    })).map((t) => [t.id, t.displayName ?? t.name]),
  );
  return items.map((i) => ({ ...i, tenantName: names.get(i.tenantId) ?? '' }));
}
