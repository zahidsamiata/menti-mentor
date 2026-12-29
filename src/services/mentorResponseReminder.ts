/**
 * PN-16 (KARAR-98 EVET, PO tarifi) — yanıtsız mesaj talebi: mentöre hatırlatma + yönetici uyarısı.
 *
 * "Yanıtsız talep" = menti mentörle konuşma (mesaj talebi) açtı, mentör O KONUŞMADA hiç mesaj
 * yazmadı ve talebi reddetmedi (U-18 `rejectedAt` boş). Ürünün gerçek talep akışı Conversation'dır:
 * MatchRequest'te durum (bekliyor/yanıtlandı) alanı yoktur, "bekleyen" kavramı taşımaz.
 *
 * Tarif: 3. gün mentöre 1. hatırlatma · 7. gün 2. hatırlatma · 10. gün kurum yöneticisine haber.
 * Kanallar: e-posta (SMTP kurulu değilse gönderim false döner — non-fatal) + uygulama içi bildirim
 * (notificationService — bugün yalnız log'a yazan stub; AN-09 gelince gerçek kanal olur).
 * Yönetici için asıl uygulama-içi kanal panel listesidir (listStaleRequests) — SMTP'den bağımsız.
 *
 * Paylaşımlı havuz (mentör konuşmanın kurumunun üyesi değil): hatırlatma mentöre gider; yönetici
 * bildirimi ve panel listesi GİTMEZ — hangi kurumun yöneticisine gideceği KARAR-98 alt sorusu, cevapsız.
 *
 * TT-03b: bekleyen GÖRÜŞME (randevu) talepleri de aynı tarifle kapsanır (dosya sonu):
 * `runPendingMeetingRequestReminderCron` + panel listesindeki `meetingItems`. Meeting tablosunda
 * aşama işareti kolonu YOK (şema değişikliği yapılmadı) → aşama "günlük pencere" ile seçilir:
 * cron günde bir kez (12:00 UTC) koşar, talep yaşı [3,4) / [7,8) / [10,11) gün aralığındaysa o
 * aşama gönderilir — her talep her pencereye bir kez düşer. Bedeli: cron o gün koşmazsa aşama
 * atlanır; elle iki kez tetiklenirse aynı gün tekrar gönderilebilir. Panelde yoksay da yoktur
 * (işaret kolonu gerektirir); talep mentör yanıtlayınca ya da saati geçince listeden kendiliğinden düşer.
 */

import { prisma } from '../db.js';
import { logger } from './logger.js';
import {
  sendMentorNoResponseEscalationEmail, sendMentorResponseReminderEmail, sendPendingMeetingReminderEmail,
} from './emailService.js';
import { notifyMentorResponseReminder } from './notificationService.js';

export const MENTOR_REMINDER_CONFIG = {
  reminder1AfterDays: 3,
  reminder2AfterDays: 7,
  escalateAfterDays:  10,
  // Cron bu yaştan eski konuşmalara e-posta göndermez: yayın günü eski yanıtsız konuşmalara toplu
  // e-posta yağmuru olmasın; yönetici e-postası için 10-14. gün arası yeniden deneme penceresi kalır.
  // Panel listesinde üst sınır YOK — eski yanıtsız talepler de yöneticinin görüş alanında kalır.
  maxCronAgeDays:     14,
  // Panel listesinin en fazla kaç satır döndüreceği (pilot ölçeği; en eski talep önce).
  staleListLimit:     100,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

export type MentorReminderStage = 'none' | 'reminder1' | 'reminder2' | 'escalate';

export interface MentorReminderState {
  createdAt: Date;
  mentorHasReplied: boolean;
  rejected: boolean;
  adminDismissed: boolean;
  mentorReminder1SentAt: Date | null;
  mentorReminder2SentAt: Date | null;
  adminEscalatedAt: Date | null;
}

/** Talep kaç tam gündür bekliyor? Saf fonksiyon. */
export function daysWaiting(createdAt: Date, now: Date): number {
  return Math.floor((now.getTime() - createdAt.getTime()) / DAY_MS);
}

/**
 * Bu konuşma için bugün hangi aşama gönderilmeli? Saf fonksiyon.
 * Yalnız VADESİ GELMİŞ EN GEÇ aşama düşünülür: cron birkaç gün çalışmadıysa atlanan erken aşama
 * sonradan gönderilmez (8. günde 1. hatırlatma anlamsız → yalnız 2.). Daha geç aşama gittiyse erken
 * aşama da gitmez. Yanıtlanan, reddedilen ya da yöneticinin "yoksay" dediği talep için hiçbir şey.
 */
export function computeMentorReminderStage(state: MentorReminderState, now: Date): MentorReminderStage {
  if (state.mentorHasReplied || state.rejected || state.adminDismissed) return 'none';
  const ageDays = (now.getTime() - state.createdAt.getTime()) / DAY_MS;
  const cfg = MENTOR_REMINDER_CONFIG;
  if (ageDays > cfg.maxCronAgeDays) return 'none';

  if (ageDays >= cfg.escalateAfterDays) {
    return state.adminEscalatedAt ? 'none' : 'escalate';
  }
  if (ageDays >= cfg.reminder2AfterDays) {
    return state.mentorReminder2SentAt || state.adminEscalatedAt ? 'none' : 'reminder2';
  }
  if (ageDays >= cfg.reminder1AfterDays) {
    return state.mentorReminder1SentAt || state.mentorReminder2SentAt || state.adminEscalatedAt
      ? 'none'
      : 'reminder1';
  }
  return 'none';
}

/**
 * Mentör bu talebe yanıt vermiş sayılır mı — tek gruplu sorgularla (N+1 yok). İki yol:
 *  1. Konuşmada mentörün yazdığı bir mesaj var.
 *  2. Mentör aynı mentiyle bir görüşmeyi ONAYLAMIŞ (SCHEDULED/IN_PROGRESS/APPROVED/COMPLETED).
 *     Ürünün asıl akışı görüşme talebidir; mesaj yazmadan görüşmeyi onaylayan mentör "yanıtsız"
 *     sayılırsa ona hatırlatma, kurum yöneticisine de yersiz uyarı gidiyordu.
 */
export async function findRepliedConversationIds(
  convs: ReadonlyArray<{ id: string; mentorUserId: string; mentiUserId: string }>,
): Promise<Set<string>> {
  if (convs.length === 0) return new Set();
  const [senders, acceptedMeetings] = await Promise.all([
    prisma.message.groupBy({
      by:    ['conversationId', 'senderUserId'],
      where: { conversationId: { in: convs.map((c) => c.id) } },
    }),
    prisma.meeting.groupBy({
      by:    ['mentorUserId', 'mentiUserId'],
      where: {
        mentorUserId: { in: [...new Set(convs.map((c) => c.mentorUserId))] },
        mentiUserId:  { in: [...new Set(convs.map((c) => c.mentiUserId))] },
        status:       { in: ['SCHEDULED', 'IN_PROGRESS', 'APPROVED', 'COMPLETED'] },
      },
    }),
  ]);
  const messageKeys = new Set(senders.map((s) => `${s.conversationId}:${s.senderUserId}`));
  const meetingPairs = new Set(acceptedMeetings.map((m) => `${m.mentorUserId}:${m.mentiUserId}`));
  return new Set(
    convs
      .filter((c) => messageKeys.has(`${c.id}:${c.mentorUserId}`) || meetingPairs.has(`${c.mentorUserId}:${c.mentiUserId}`))
      .map((c) => c.id),
  );
}

/** Mentörlerin aktif MENTOR üyelikleri — `userId:tenantId` kümesi (tek sorgu). */
async function findActiveMentorMemberships(mentorIds: string[]): Promise<Set<string>> {
  if (mentorIds.length === 0) return new Set();
  const rows = await prisma.tenantMembership.findMany({
    where:  { userId: { in: mentorIds }, role: 'MENTOR', isActive: true },
    select: { userId: true, tenantId: true },
  });
  return new Set(rows.map((m) => `${m.userId}:${m.tenantId}`));
}

export async function runMentorResponseReminderCron(now: Date = new Date()): Promise<{
  reminder1: number;
  reminder2: number;
  escalated: number;
  failed: number;
}> {
  void logger.info('SYSTEM', 'Cron: Yanıtsız talep hatırlatması başladı');
  const result = { reminder1: 0, reminder2: 0, escalated: 0, failed: 0 };
  try {
    const cfg = MENTOR_REMINDER_CONFIG;
    const oldest = new Date(now.getTime() - cfg.maxCronAgeDays * DAY_MS);
    const youngest = new Date(now.getTime() - cfg.reminder1AfterDays * DAY_MS);

    // 1) Aday konuşmalar. Son aşaması yazılmış, reddedilmiş ya da yoksayılmış olanlar baştan elenir.
    const candidates = await prisma.conversation.findMany({
      where: {
        createdAt:        { gte: oldest, lte: youngest },
        adminEscalatedAt: null,
        rejectedAt:       null,
        adminDismissedAt: null,
        tenant:           { isActive: true },
        menti:            { isActive: true },
        mentor:           { isActive: true },
      },
      select: {
        id: true, tenantId: true, mentorUserId: true, mentiUserId: true, createdAt: true,
        mentorReminder1SentAt: true, mentorReminder2SentAt: true, adminEscalatedAt: true,
        mentor: { select: { email: true, fullName: true, tenantId: true } },
      },
    });
    if (candidates.length === 0) {
      void logger.info('SYSTEM', 'Cron: Yanıtsız talep hatırlatması tamamlandı', result);
      return result;
    }

    const [replied, activeMemberships] = await Promise.all([
      findRepliedConversationIds(candidates),
      findActiveMentorMemberships([...new Set(candidates.map((c) => c.mentorUserId))]),
    ]);

    const planned = candidates
      .map((c) => {
        const inConvTenant = activeMemberships.has(`${c.mentorUserId}:${c.tenantId}`);
        // Mentör ne konuşmanın kurumunda ne ev kurumunda aktif mentör değilse dürtülmez.
        const mentorActive = inConvTenant || activeMemberships.has(`${c.mentorUserId}:${c.mentor.tenantId}`);
        return {
          conv: c,
          inConvTenant,
          mentorActive,
          stage: computeMentorReminderStage({
            createdAt:             c.createdAt,
            mentorHasReplied:      replied.has(c.id),
            rejected:              false,
            adminDismissed:        false,
            mentorReminder1SentAt: c.mentorReminder1SentAt,
            mentorReminder2SentAt: c.mentorReminder2SentAt,
            adminEscalatedAt:      c.adminEscalatedAt,
          }, now),
        };
      })
      .filter((p) => p.stage !== 'none' && p.mentorActive);

    // Yönetici alıcıları — kurum-içi rol TenantMembership'ten (User.role DEĞİL); tek sorgu.
    const escalationTenantIds = [...new Set(
      planned.filter((p) => p.stage === 'escalate' && p.inConvTenant).map((p) => p.conv.tenantId),
    )];
    const adminsByTenant = new Map<string, { email: string; fullName: string }[]>();
    if (escalationTenantIds.length > 0) {
      const adminMemberships = await prisma.tenantMembership.findMany({
        where:  {
          tenantId: { in: escalationTenantIds }, role: 'ADMIN', isActive: true,
          user: { isActive: true, approvalStatus: { not: 'REJECTED' } },
        },
        select: { tenantId: true, user: { select: { email: true, fullName: true } } },
      });
      for (const m of adminMemberships) {
        const list = adminsByTenant.get(m.tenantId) ?? [];
        list.push(m.user);
        adminsByTenant.set(m.tenantId, list);
      }
    }

    // Gönder — aşama işareti YALNIZ e-posta gerçekten gittiyse yazılır (U-16): SMTP sonradan
    // kurulursa pencere içindeki talepler yine alır. Uygulama içi bildirim (stub) yalnız işaretlenen
    // aşamada bir kez çağrılır — her gün tekrar log satırı üretmesin.
    // Log'a yalnız konuşma/kurum kimliği yazılır; e-posta, isim, mesaj içeriği YAZILMAZ.
    for (const { conv, stage, inConvTenant } of planned) {
      try {
        if (stage === 'reminder1' || stage === 'reminder2') {
          const ok = await sendMentorResponseReminderEmail({
            toEmail:        conv.mentor.email,
            mentorName:     conv.mentor.fullName,
            conversationId: conv.id,
            reminderNo:     stage === 'reminder1' ? 1 : 2,
          });
          if (!ok) {
            result.failed++;
            void logger.warn('EMAIL', 'Mentör hatırlatması gönderilemedi — işaretlenmedi', { conversationId: conv.id, stage });
            continue;
          }
          await prisma.conversation.update({
            where: { id: conv.id },
            data:  stage === 'reminder1' ? { mentorReminder1SentAt: now } : { mentorReminder2SentAt: now },
          });
          void notifyMentorResponseReminder(conv.mentorUserId, conv.tenantId, conv.id);
          result[stage]++;
          continue;
        }

        // stage === 'escalate'
        if (!inConvTenant) {
          void logger.info('SYSTEM', 'Yönetici bildirimi atlandı: mentör başka kurumda (paylaşımlı havuz)', {
            conversationId: conv.id, tenantId: conv.tenantId,
          });
          continue;
        }
        const admins = adminsByTenant.get(conv.tenantId) ?? [];
        if (admins.length === 0) {
          void logger.warn('SYSTEM', 'Yönetici bildirimi: kurumda aktif yönetici yok — işaretlenmedi', {
            conversationId: conv.id, tenantId: conv.tenantId,
          });
          continue;
        }
        let anySent = false;
        for (const admin of admins) {
          const ok = await sendMentorNoResponseEscalationEmail({
            toEmail:     admin.email,
            adminName:   admin.fullName,
            mentorName:  conv.mentor.fullName,
            daysWaiting: daysWaiting(conv.createdAt, now),
          });
          if (ok) anySent = true;
        }
        if (!anySent) {
          // Panel listesi bu talebi zaten gösterir (SMTP'den bağımsız); e-posta ertesi gün yeniden denenir.
          result.failed++;
          void logger.warn('EMAIL', 'Yönetici bildirimi e-postası gönderilemedi — işaretlenmedi', { conversationId: conv.id });
          continue;
        }
        await prisma.conversation.update({ where: { id: conv.id }, data: { adminEscalatedAt: now } });
        result.escalated++;
      } catch (err) {
        result.failed++;
        void logger.error('SYSTEM', 'Yanıtsız talep hatırlatması başarısız', { conversationId: conv.id, error: String(err) });
      }
    }

    void logger.info('SYSTEM', 'Cron: Yanıtsız talep hatırlatması tamamlandı', result);
    return result;
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Yanıtsız talep hatırlatması başarısız', { error: String(err) });
    return result;
  }
}

// ─── Yönetici paneli: uyarı listesi ──────────────────────────────────────────

export interface StaleRequestItem {
  conversationId: string;
  createdAt: string;
  daysWaiting: number;
  mentor: { id: string; fullName: string; email: string };
  mentorReminder1SentAt: string | null;
  mentorReminder2SentAt: string | null;
  adminEscalatedAt: string | null;
}

/**
 * Kurumun 10+ gündür yanıtsız talepleri (yoksayılmamış, reddedilmemiş). Yalnız bu kurumun konuşmaları
 * ve yalnız mentörü bu kurumda aktif MENTOR olanlar (paylaşımlı havuz hariç — KARAR-98 alt sorusu).
 * Veri minimizasyonu: menti kimliği ve mesaj içeriği DÖNMEZ; mentörün adı + e-postası (iletişim
 * bilgisi eylemi için) döner.
 */
export async function listStaleRequests(tenantId: string, now: Date = new Date()): Promise<StaleRequestItem[]> {
  const cutoff = new Date(now.getTime() - MENTOR_REMINDER_CONFIG.escalateAfterDays * DAY_MS);
  const convs = await prisma.conversation.findMany({
    where: {
      tenantId,
      createdAt:        { lte: cutoff },
      rejectedAt:       null,
      adminDismissedAt: null,
      menti:            { isActive: true },
      mentor: {
        isActive:    true,
        memberships: { some: { tenantId, role: 'MENTOR', isActive: true } },
      },
    },
    select: {
      id: true, mentorUserId: true, mentiUserId: true, createdAt: true,
      mentorReminder1SentAt: true, mentorReminder2SentAt: true, adminEscalatedAt: true,
      mentor: { select: { id: true, fullName: true, email: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  const replied = await findRepliedConversationIds(convs);
  return convs
    .filter((c) => !replied.has(c.id))
    .slice(0, MENTOR_REMINDER_CONFIG.staleListLimit)
    .map((c) => ({
      conversationId:        c.id,
      createdAt:             c.createdAt.toISOString(),
      daysWaiting:           daysWaiting(c.createdAt, now),
      mentor:                c.mentor,
      mentorReminder1SentAt: c.mentorReminder1SentAt?.toISOString() ?? null,
      mentorReminder2SentAt: c.mentorReminder2SentAt?.toISOString() ?? null,
      adminEscalatedAt:      c.adminEscalatedAt?.toISOString() ?? null,
    }));
}

export const STALE_REQUEST_DISMISS_AUDIT = 'STALE_REQUEST_DISMISSED';

/**
 * "Yoksay": talebi yönetici uyarı listesinden kaldırır (ve kalan yönetici e-postasını durdurur).
 * Tenant izolasyonu: yalnız bu kurumun konuşması. İdempotent (ikinci çağrı yazmaz).
 * @returns 'not_found' konuşma bu kurumda yoksa.
 */
export async function dismissStaleRequest(args: {
  tenantId: string;
  conversationId: string;
  byUserId: string;
  now?: Date;
}): Promise<'dismissed' | 'already' | 'not_found'> {
  const now = args.now ?? new Date();
  const updated = await prisma.conversation.updateMany({
    where: { id: args.conversationId, tenantId: args.tenantId, adminDismissedAt: null },
    data:  { adminDismissedAt: now },
  });
  if (updated.count === 0) {
    const exists = await prisma.conversation.findFirst({
      where:  { id: args.conversationId, tenantId: args.tenantId },
      select: { id: true },
    });
    return exists ? 'already' : 'not_found';
  }
  // Denetim izi — yalnız kimlikler (KVKK: isim/e-posta yok).
  await logger.info('AUDIT', STALE_REQUEST_DISMISS_AUDIT, {
    tenantId: args.tenantId, conversationId: args.conversationId, byUserId: args.byUserId,
  });
  return 'dismissed';
}

// ─── TT-03b: bekleyen görüşme (randevu) talepleri ────────────────────────────

/**
 * Saf: bekleyen görüşme talebi için bugünkü aşama — günlük pencere (dosya başı). İşaret kolonu yok;
 * cron günde bir koştuğu için her pencereye tam bir kez düşülür.
 */
export function computePendingMeetingReminderStage(createdAt: Date, now: Date): MentorReminderStage {
  const ageDays = (now.getTime() - createdAt.getTime()) / DAY_MS;
  const cfg = MENTOR_REMINDER_CONFIG;
  const inWindow = (startDay: number) => ageDays >= startDay && ageDays < startDay + 1;
  if (inWindow(cfg.escalateAfterDays)) return 'escalate';
  if (inWindow(cfg.reminder2AfterDays)) return 'reminder2';
  if (inWindow(cfg.reminder1AfterDays)) return 'reminder1';
  return 'none';
}

/** Kurumların aktif yöneticileri — kurum başına liste (tek sorgu). */
async function findTenantAdmins(tenantIds: string[]): Promise<Map<string, { email: string; fullName: string }[]>> {
  const byTenant = new Map<string, { email: string; fullName: string }[]>();
  if (tenantIds.length === 0) return byTenant;
  const rows = await prisma.tenantMembership.findMany({
    where:  {
      tenantId: { in: tenantIds }, role: 'ADMIN', isActive: true,
      user: { isActive: true, approvalStatus: { not: 'REJECTED' } },
    },
    select: { tenantId: true, user: { select: { email: true, fullName: true } } },
  });
  for (const m of rows) {
    const list = byTenant.get(m.tenantId) ?? [];
    list.push(m.user);
    byTenant.set(m.tenantId, list);
  }
  return byTenant;
}

/**
 * TT-03b: bekleyen görüşme taleplerine mentör hatırlatması (3./7. gün) + yönetici e-postası (10. gün).
 * PN-16 mesaj talebi cron'uyla aynı zamanlayıcıda koşar. Log'a yalnız görüşme/kurum kimliği yazılır.
 */
export async function runPendingMeetingRequestReminderCron(now: Date = new Date()): Promise<{
  reminder1: number;
  reminder2: number;
  escalated: number;
  failed: number;
}> {
  const result = { reminder1: 0, reminder2: 0, escalated: 0, failed: 0 };
  try {
    const cfg = MENTOR_REMINDER_CONFIG;
    const oldest = new Date(now.getTime() - (cfg.escalateAfterDays + 1) * DAY_MS);
    const youngest = new Date(now.getTime() - cfg.reminder1AfterDays * DAY_MS);
    const candidates = await prisma.meeting.findMany({
      where: {
        status:    'PENDING',
        startsAt:  { gt: now },
        createdAt: { gt: oldest, lte: youngest },
        tenant:    { isActive: true },
        menti:     { isActive: true },
        mentor:    { isActive: true },
      },
      select: {
        id: true, tenantId: true, mentorUserId: true, createdAt: true, startsAt: true,
        mentor: { select: { email: true, fullName: true, tenantId: true } },
      },
    });
    const planned = candidates
      .map((m) => ({ m, stage: computePendingMeetingReminderStage(m.createdAt, now) }))
      .filter((p) => p.stage !== 'none');
    if (planned.length === 0) return result;

    const activeMemberships = await findActiveMentorMemberships([...new Set(planned.map((p) => p.m.mentorUserId))]);
    const escalationTenants = [...new Set(planned
      .filter((p) => p.stage === 'escalate' && activeMemberships.has(`${p.m.mentorUserId}:${p.m.tenantId}`))
      .map((p) => p.m.tenantId))];
    const adminsByTenant = await findTenantAdmins(escalationTenants);

    for (const { m, stage } of planned) {
      const inMeetingTenant = activeMemberships.has(`${m.mentorUserId}:${m.tenantId}`);
      if (!inMeetingTenant && !activeMemberships.has(`${m.mentorUserId}:${m.mentor.tenantId}`)) continue;
      try {
        if (stage === 'reminder1' || stage === 'reminder2') {
          const ok = await sendPendingMeetingReminderEmail({
            toEmail:     m.mentor.email,
            mentorName:  m.mentor.fullName,
            scheduledAt: m.startsAt,
            reminderNo:  stage === 'reminder1' ? 1 : 2,
          });
          if (ok) result[stage]++;
          else {
            result.failed++;
            void logger.warn('EMAIL', 'Görüşme talebi hatırlatması gönderilemedi', { meetingId: m.id, stage });
          }
          continue;
        }
        if (!inMeetingTenant) continue; // paylaşımlı havuz: yönetici bildirimi yok (PN-16 ile aynı)
        const admins = adminsByTenant.get(m.tenantId) ?? [];
        let anySent = false;
        for (const admin of admins) {
          const ok = await sendMentorNoResponseEscalationEmail({
            toEmail:     admin.email,
            adminName:   admin.fullName,
            mentorName:  m.mentor.fullName,
            daysWaiting: daysWaiting(m.createdAt, now),
            requestKind: 'meeting',
          });
          if (ok) anySent = true;
        }
        if (anySent) result.escalated++;
        else if (admins.length > 0) result.failed++;
      } catch (err) {
        result.failed++;
        void logger.error('SYSTEM', 'Görüşme talebi hatırlatması başarısız', { meetingId: m.id, error: String(err) });
      }
    }
    void logger.info('SYSTEM', 'Cron: Bekleyen görüşme talebi hatırlatması tamamlandı', result);
    return result;
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Bekleyen görüşme talebi hatırlatması başarısız', { error: String(err) });
    return result;
  }
}

export interface StaleMeetingRequestItem {
  meetingId: string;
  createdAt: string;
  startsAt: string;
  daysWaiting: number;
  mentor: { id: string; fullName: string; email: string };
}

/**
 * TT-03b: kurumun 10+ gündür yanıtsız bekleyen görüşme talepleri (saati henüz geçmemiş). Konuşma
 * listesiyle aynı kapsam: yalnız bu kurum, mentörü bu kurumda aktif MENTOR. Menti kimliği ve talep
 * mesajı DÖNMEZ (veri minimizasyonu).
 */
export async function listStaleMeetingRequests(tenantId: string, now: Date = new Date()): Promise<StaleMeetingRequestItem[]> {
  const cutoff = new Date(now.getTime() - MENTOR_REMINDER_CONFIG.escalateAfterDays * DAY_MS);
  const meetings = await prisma.meeting.findMany({
    where: {
      tenantId,
      status:    'PENDING',
      startsAt:  { gt: now },
      createdAt: { lte: cutoff },
      menti:     { isActive: true },
      mentor: {
        isActive:    true,
        memberships: { some: { tenantId, role: 'MENTOR', isActive: true } },
      },
    },
    select: {
      id: true, createdAt: true, startsAt: true,
      mentor: { select: { id: true, fullName: true, email: true } },
    },
    orderBy: { createdAt: 'asc' },
    take: MENTOR_REMINDER_CONFIG.staleListLimit,
  });
  return meetings.map((m) => ({
    meetingId:   m.id,
    createdAt:   m.createdAt.toISOString(),
    startsAt:    m.startsAt.toISOString(),
    daysWaiting: daysWaiting(m.createdAt, now),
    mentor:      m.mentor,
  }));
}
