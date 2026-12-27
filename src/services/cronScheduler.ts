/**
 * Cron Scheduler
 *
 * Haftalık otomasyon görevleri:
 *   1. algorithmTuner.runGlobalTuning() — Her Pazar 02:00 UTC
 *      NPS verilerine göre 60/40 sektör/DISC ağırlıklarını tenant bazında ayarlar.
 *   2. gdprService.purgeExpiredData()   — Her Pazar 03:00 UTC
 *      90 günden eski SystemLog kayıtlarını temizler (KVKK Md.7).
 *
 * Env: CRON_ENABLED=false ile tüm cron'lar devre dışı bırakılır (test/dev ortamları).
 */

import cron from 'node-cron';
import type { Checkpoint, TenantOnboardingStep } from '@prisma/client';
import { prisma } from '../db.js';
import { tuneScoringWeights } from './algorithmTuner.js';
import { findMatchesDueForCheckpoint } from './feedback.service.js';
import { purgeExpiredData, type PurgeResult } from './gdprService.js';
import { sendDraftTenantReminderEmail, sendFeedbackReminderEmail } from './emailService.js';
import { notifyAdminsMentorCertLapsed } from './notificationService.js';
import { CERT_CONFIG } from './certification.service.js';
import { isPairBlocked } from './blockList.js';
import { logger } from './logger.js';
import { USER_CONTACT_SELECT } from '../utils/userSelect.js';
import { WEEK_MS } from './agreementProgress.service.js';
import { notifyAgreement } from './agreementNotices.js';
import { findTenantAdminUsers } from './membership.js';
import { runMentorResponseReminderCron, runPendingMeetingRequestReminderCron } from './mentorResponseReminder.js';
import { feedbackReminderRecipients, runUpcomingMeetingReminderCron } from './meetingReminder.js';
import { EXPIRED_PENDING_NOTE } from './meetingNotes.js';
import { sendMeetingRequestExpiredEmail } from './meetingExpiryEmail.js';
import { completeIdleMatches } from './meetingMatch.service.js';

/**
 * Cron etkinleştirme koşulları (AND mantığı):
 *  1. NODE_ENV !== 'test'   → test ortamında cron asla çalışmaz; Vitest izolasyonu korunur
 *  2. CRON_ENABLED !== 'false' → geliştirici ortamında manuel kapatma imkânı
 */
const CRON_ENABLED =
  process.env.NODE_ENV !== 'test' &&
  process.env.CRON_ENABLED !== 'false';

/** V-11: zamanlanmış görevler açık mı — /health göstergesi için. */
export function isCronEnabled(): boolean {
  return CRON_ENABLED;
}

// ─── Görev: Algoritma Ağırlık Ayarlaması ─────────────────────────────────────

/**
 * Kurumun rapor sıklığına göre bu Pazar ağırlık ayarı çalışmalı mı?
 * WEEKLY: her Pazar · BIWEEKLY: ayın 1. ve 3. Pazarı · MONTHLY: ayın 1. Pazarı.
 * Bilinmeyen/boş değer şema varsayılanı gibi WEEKLY sayılır.
 */
export function shouldRunTuningThisWeek(reportingFrequency: string | null | undefined, now: Date): boolean {
  const weekOfMonth = Math.ceil(now.getUTCDate() / 7); // 1-5 (cron UTC'de çalışır)
  switch (reportingFrequency) {
    case 'BIWEEKLY': return weekOfMonth === 1 || weekOfMonth === 3;
    case 'MONTHLY':  return weekOfMonth === 1;
    default:         return true;
  }
}

/**
 * Her tenant'ın reportingFrequency ayarına göre yalnız sırası gelenler için tuning çalıştırır.
 *
 * AJ-17: `opts.tenantId` verilirse yalnız o kurum işlenir (elle tetikleme — kurum yöneticisi
 * başka kurumun ağırlıklarını etkilemesin). Argümansız çağrı (otomatik haftalık cron) davranışı
 * DEĞİŞMEDİ — tüm aktif kurumlar için döngü aynen çalışmaya devam eder.
 */
async function runWeeklyTuning(opts?: { tenantId?: string }): Promise<{ processed: number; skipped: number }> {
  const tenantId = opts?.tenantId;
  void logger.info('SYSTEM', 'Cron: Algoritma ağırlık ayarlaması başladı', tenantId ? { tenantId } : undefined);
  let processed = 0;
  let skipped = 0;
  try {
    const now = new Date();

    // KR-21: reportingFrequency önceden SEÇİLMİYORDU (tip dönüşümüyle gizleniyordu) → her kurum haftalık çalışıyordu.
    const tenants = await prisma.tenant.findMany({
      where: { isActive: true, ...(tenantId ? { id: tenantId } : {}) },
      select: { id: true, name: true, reportingFrequency: true },
    });

    for (const tenant of tenants) {
      if (!shouldRunTuningThisWeek(tenant.reportingFrequency, now)) { skipped++; continue; }

      try {
        await tuneScoringWeights(tenant.id);
        processed++;
      } catch (err) {
        void logger.error('ML', `Tenant ${tenant.id} tuning başarısız`, { error: String(err) });
      }
    }

    void logger.info('SYSTEM', 'Cron: Ağırlık ayarlaması tamamlandı', { processed, skipped });
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Ağırlık ayarlaması başarısız', { error: String(err) });
  }
  return { processed, skipped };
}

// ─── Görev: Süresi Dolan Veri Temizliği ──────────────────────────────────────

/**
 * AJ-17: `opts.tenantId` verilirse yalnız o kurumun süresi dolmuş verisi temizlenir (elle
 * tetikleme). Argümansız çağrı (otomatik haftalık cron) davranışı DEĞİŞMEDİ.
 */
async function runWeeklyPurge(opts?: { tenantId?: string }): Promise<PurgeResult | undefined> {
  const tenantId = opts?.tenantId;
  void logger.info('SYSTEM', 'Cron: KVKK veri temizliği başladı', tenantId ? { tenantId } : undefined);
  try {
    const result = await purgeExpiredData(opts);
    void logger.info('SYSTEM', `Cron: KVKK temizliği tamamlandı`, {
      systemLogsDeleted: result.systemLogsDeleted,
      feedbackLogsDeleted: result.feedbackLogsDeleted,
    });
    return result;
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: KVKK veri temizliği başarısız', { error: String(err) });
    return undefined;
  }
}

// ─── Görev: Taslak Tenant Kurtarma E-postası (Faz 3) ─────────────────────────

const DRAFT_STEPS: TenantOnboardingStep[] = ['TEMPLATE', 'LOGO', 'PREVIEW'];
const DRAFT_REMINDER_HOURS = 72;
const DRAFT_CLEANUP_HOURS  = 96; // 24h sonra temizle (reminder sonrası)

/**
 * Her 6 saatte bir çalışır.
 * Hedef: onboardingStep in ['TEMPLATE','LOGO','PREVIEW'], createdAt < 72h önce,
 * unsubscribedAt null, reminderEmailSentAt null olan tenant adminleri.
 * KVKK: Step4 geçilmiş = e-posta + KVKK onayı alınmıştır.
 * Unsubscribe linki e-posta şablonunda ZORUNLU (emailService'te mevcut).
 */
async function runDraftTenantReminder(): Promise<void> {
  void logger.info('SYSTEM', 'Cron: Taslak tenant kurtarma e-postası kontrolü');
  try {
    const cutoff = new Date(Date.now() - DRAFT_REMINDER_HOURS * 60 * 60 * 1000);

    const drafts = await prisma.tenant.findMany({
      where: {
        onboardingStep:      { in: DRAFT_STEPS },
        createdAt:           { lt: cutoff },
        reminderEmailSentAt: null,
        unsubscribedAt:      null,
        isActive:            true,
        unsubscribeToken:    { not: null },
      },
      select: {
        id: true, name: true, displayName: true, unsubscribeToken: true,
      },
    });

    // Admin e-postalarını ayrı çek (Prisma select ile nested relation include karışık değil)
    const draftsWithAdmins = await Promise.all(
      drafts.map(async (t) => {
        // AJ-105: kurucu yönetici = bu kurumun en eski AKTİF ADMIN üyesi (User.role değil).
        const [admin = null] = await findTenantAdminUsers(t.id, USER_CONTACT_SELECT);
        return { ...t, admin };
      }),
    );

    let sent = 0;
    for (const tenant of draftsWithAdmins) {
      const { admin } = tenant;
      if (!admin || !tenant.unsubscribeToken) continue;

      try {
        // U-16: mail GERÇEKTEN gitmediyse reminderEmailSentAt YAZILMAZ — tek-atımlık
        // hatırlatma boşa yakılmasın; SMTP düzelince sonraki cron'da tekrar denenir.
        const ok = await sendDraftTenantReminderEmail({
          toEmail:          admin.email,
          adminName:        admin.fullName,
          tenantName:       tenant.displayName ?? tenant.name,
          unsubscribeToken: tenant.unsubscribeToken,
        });
        if (!ok) {
          void logger.warn('EMAIL', `Taslak kurtarma e-postası gönderilemedi — atlandı, işaretlenmedi: ${tenant.id}`);
          continue;
        }
        await prisma.tenant.update({
          where: { id: tenant.id },
          data:  { reminderEmailSentAt: new Date() },
        });
        sent++;
      } catch (err) {
        void logger.error('EMAIL', `Taslak kurtarma e-postası başarısız: ${tenant.id}`, { error: String(err) });
      }
    }

    void logger.info('SYSTEM', 'Cron: Taslak kurtarma e-postaları gönderildi', { sent });
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Taslak kurtarma e-postası hatası', { error: String(err) });
  }
}

/**
 * Her gün 04:00 UTC çalışır.
 * 96 saati geçmiş ve hâlâ taslak olan tenant'ları siler (GDPR/KVKK veri minimizasyonu).
 * Cascade: users + memberships + refreshTokens otomatik silinir.
 */
async function runDraftTenantCleanup(): Promise<{ deleted: number; skipped: number }> {
  void logger.info('SYSTEM', 'Cron: Taslak tenant temizliği başladı');
  try {
    const cutoff = new Date(Date.now() - DRAFT_CLEANUP_HOURS * 60 * 60 * 1000);

    const stale = await prisma.tenant.findMany({
      where: {
        onboardingStep: { in: DRAFT_STEPS },
        createdAt:      { lt: cutoff },
        isActive:       true,
      },
      // Anlaşma sayısı: anlaşması olan tenant TERK EDİLMİŞ değil KULLANILMIŞ demektir → silinmez.
      select: { id: true, name: true, _count: { select: { agreements: true } } },
    });

    let deleted = 0;
    let skipped = 0;
    for (const t of stale) {
      // Anlaşması olan taslak tenant KULLANILMIŞ → silme (onboarding'i bitmemiş olsa da). Görünmez
      // birikmesin diye atlama SystemLog'a yazılır (PII yok: yalnız tenantId + anlaşma sayısı).
      if (t._count.agreements > 0) {
        void logger.info('SYSTEM', 'Taslak tenant atlandı: anlaşması var', {
          tenantId: t.id,
          agreementCount: t._count.agreements,
        });
        skipped++;
        continue;
      }
      try {
        // Kullanıcıları sil (cascade yeterli değilse manuel)
        await prisma.user.deleteMany({ where: { tenantId: t.id } });
        await prisma.tenant.delete({ where: { id: t.id } });
        deleted++;
      } catch (err) {
        void logger.error('SYSTEM', `Taslak tenant silinemedi: ${t.id}`, { error: String(err) });
      }
    }

    void logger.info('SYSTEM', 'Cron: Taslak tenant temizliği tamamlandı', { deleted, skipped });
    return { deleted, skipped };
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Taslak tenant temizliği hatası', { error: String(err) });
    return { deleted: 0, skipped: 0 };
  }
}

// ─── Görev: Feedback Hatırlatıcısı ───────────────────────────────────────────

const FEEDBACK_REMINDER_HOURS_MIN = 1;   // En az 1 saat geçsin (toplantı biter bitmez gönderme)
const FEEDBACK_REMINDER_DAYS_MAX  = 7;   // 7 günden eski toplantıları atla

export async function runFeedbackReminderCron(): Promise<{ sent: number }> {
  void logger.info('SYSTEM', 'Cron: Feedback hatırlatıcısı başladı');
  try {
    const now = new Date();
    const minAgo = new Date(now.getTime() - FEEDBACK_REMINDER_HOURS_MIN * 60 * 60 * 1000);
    const maxAgo = new Date(now.getTime() - FEEDBACK_REMINDER_DAYS_MAX  * 24 * 60 * 60 * 1000);

    const pendingMeetings = await prisma.meeting.findMany({
      where: {
        status: 'COMPLETED',
        hasFeedback: false,
        feedbackPrompted: false,
        endsAt: { lt: minAgo, gt: maxAgo },
        tenant: { isActive: true }, // dondurulmuş kurumun üyesi giriş yapıp değerlendiremez
      },
      include: {
        mentor: { select: { ...USER_CONTACT_SELECT, isActive: true } },
        menti:  { select: { ...USER_CONTACT_SELECT, isActive: true } },
        // AJ-38: değerlendirme check-in'e yazılır, hasFeedback'i değiştirmez → kişi bazında süz.
        checkIns: { select: { userId: true } },
      },
    });

    let sent = 0;
    for (const m of pendingMeetings) {
      const recipients = feedbackReminderRecipients(m);
      if (recipients.length === 0) {
        // Taraflar değerlendirdi ya da askıda: hatırlatılacak kimse yok — sorgudan düşsün diye işaretlenir (sayılmaz).
        await prisma.meeting.update({ where: { id: m.id }, data: { feedbackPrompted: true } });
        continue;
      }
      const results = await Promise.all(
        recipients.map((r) =>
          sendFeedbackReminderEmail({ toEmail: r.email, recipientName: r.fullName, meetingId: m.id, scheduledAt: m.startsAt }).catch(() => false),
        ),
      );
      // AJ-58 (U-16 deseni, taslak kurum cron'u ile aynı): iki taraftan hiçbirine mail GERÇEKTEN
      // gitmediyse feedbackPrompted YAZILMAZ ve sayılmaz — hatırlatma boşa yakılmasın.
      // Yeniden deneme sınırlıdır: cron günde bir koşar ve sorgu yalnız son
      // FEEDBACK_REMINDER_DAYS_MAX gün içinde biten toplantıları alır → en fazla ~7 deneme.
      if (!results.some(Boolean)) {
        void logger.warn('EMAIL', `Geri bildirim hatırlatması hiçbir tarafa gönderilemedi — işaretlenmedi: ${m.id}`);
        continue;
      }
      await prisma.meeting.update({ where: { id: m.id }, data: { feedbackPrompted: true } });
      sent++;
    }

    void logger.info('SYSTEM', 'Cron: Feedback hatırlatıcısı tamamlandı', { sent });
    return { sent };
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Feedback hatırlatıcısı başarısız', { error: String(err) });
    return { sent: 0 };
  }
}

// ─── Görev: Otomatik Toplantı Tamamlama (U-01, ÇIKIŞ BLOKERİ) ────────────────
//
// KARAR-80/M11 (2026-09-26): kimse tıklamadan, bitiş saati (endsAt) geçmiş SCHEDULED
// toplantılar otomatik COMPLETED olur. Bu olmadan check-in + feedback akışı (ikisi de
// status==='COMPLETED' şartına bakıyor — meetingCheckInController.ts, feedbackController.ts)
// HİÇBİR toplantı için açılmıyordu; ana ürün döngüsü tamamen ölüydü.
//
// Mentör yanlış otomatik-tamamlamayı sonradan düzeltebilir: POST /:meetingId/mark-not-happened
// ("gerçekleşmedi") → CANCELLED (meetingController.ts). Yeni bir NO_SHOW enum değeri EKLENMEDİ:
// CANCELLED zaten "bu toplantı sayılmaz" anlamına geliyor (bkz. rejectMeetingByMentor, aynı
// enum'u PENDING→CANCELLED için kullanıyor) ve downstream hiçbir akış COMPLETED dışında
// açılmadığı için CANCELLED'a dönmek check-in/feedback'i güvenle kapatır — migration gerekmez.
export async function runAutoCompleteMeetingsCron(): Promise<{ completed: number }> {
  void logger.info('SYSTEM', 'Cron: Otomatik toplantı tamamlama başladı');
  try {
    const now = new Date();
    const result = await prisma.meeting.updateMany({
      where: { status: 'SCHEDULED', endsAt: { lt: now } },
      data:  { status: 'COMPLETED' },
    });
    void logger.info('SYSTEM', 'Cron: Otomatik toplantı tamamlama tamamlandı', { completed: result.count });
    return { completed: result.count };
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Otomatik toplantı tamamlama başarısız', { error: String(err) });
    return { completed: 0 };
  }
}

// PILOT-B: mentör yanıt vermeden saati geçen bekleyen (PENDING) talepler sonsuza kadar
// "bekliyor" kalıyor ve geçmiş saate onaylanabiliyordu. Artık başlangıç saati geçen talep
// CANCELLED'a çekilir (menti'ye "Gerçekleşmedi" olarak görünür — ret ile aynı nötr etiket).
// Yeni bir EXPIRED enum değeri EKLENMEDİ (migration yok): CANCELLED zaten "bu görüşme sayılmaz"
// anlamında; ayırt etmek için `notes`'a sabit metin yazılır (yalnız mentör + ADMIN görür).
// PILOT-E: not metni meetingNotes.ts'te tek kaynak (özet ucu da aynı ayrımı yapıyor).
export { EXPIRED_PENDING_NOTE };

// PILOT-E: kapanan talep için mentiye e-posta. Önce adaylar okunur, sonra HER talep koşullu
// (hâlâ PENDING + saati geçmiş) güncellenir: arada mentör onayladıysa/iptal edildiyse dokunulmaz
// ve e-posta gitmez. Gönderim non-fatal — SMTP hatası cron'u durdurmaz; log PII'siz.
export async function runExpirePendingMeetingsCron(): Promise<{ expired: number }> {
  try {
    const now = new Date();
    const candidates = await prisma.meeting.findMany({
      where:  { status: 'PENDING', startsAt: { lt: now } },
      select: { id: true, startsAt: true, menti: { select: USER_CONTACT_SELECT } },
    });
    let expired = 0;
    for (const m of candidates) {
      const { count } = await prisma.meeting.updateMany({
        where: { id: m.id, status: 'PENDING', startsAt: { lt: now } },
        data:  { status: 'CANCELLED', notes: EXPIRED_PENDING_NOTE },
      });
      if (count === 0) continue;
      expired++;
      if (m.menti.email) {
        await sendMeetingRequestExpiredEmail({
          toEmail:     m.menti.email,
          mentiName:   m.menti.fullName,
          scheduledAt: m.startsAt,
        }).catch((err: unknown) =>
          logger.warn('EMAIL', 'Süresi geçen talep bildirimi gönderilemedi', {
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
    if (expired > 0) {
      void logger.info('SYSTEM', 'Cron: Süresi geçen görüşme talepleri kapatıldı', { expired });
    }
    return { expired };
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Süresi geçen talepleri kapatma başarısız', { error: String(err) });
    return { expired: 0 };
  }
}

// ─── Görev: Anlaşma Yenileme Kontrolü ────────────────────────────────────────

const RENEWAL_WARN_DAYS = 7; // Bitmeden 7 gün önce bildir

/** Kısa anlaşmada (1 hafta) uyarı süresi anlaşmanın yarısını geçmez; yoksa onaylandığı gün "bitiyor" olurdu. */
function renewalWarnMs(durationWeeks: number): number {
  return Math.min(RENEWAL_WARN_DAYS * 24 * 60 * 60 * 1000, (durationWeeks * WEEK_MS) / 2);
}

export async function runAgreementRenewalCron(): Promise<{ prompted: number }> {
  void logger.info('SYSTEM', 'Cron: Anlaşma yenileme kontrolü başladı');
  try {
    const now = Date.now();
    const candidates = await prisma.mentorshipAgreement.findMany({
      where: {
        status: 'ACTIVE',
        renewalAskedAt: null,
        expiresAt: { not: null, lte: new Date(now + RENEWAL_WARN_DAYS * 24 * 60 * 60 * 1000) },
        // Çift görüşemiyorken "yenileyelim mi" sorulmaz; engel kalkarsa sonraki koşuda sorulur.
        tenant: { isActive: true },
        mentor: { isActive: true },
        menti:  { isActive: true },
      },
      select: {
        id: true, durationWeeks: true, expiresAt: true, mentorId: true, mentiId: true,
        tenant: { select: { blockedPairs: true } },
      },
    });

    let prompted = 0;
    for (const agreement of candidates) {
      if (isPairBlocked(agreement.tenant.blockedPairs, agreement.mentorId, agreement.mentiId)) continue;
      if (!agreement.expiresAt || agreement.expiresAt.getTime() > now + renewalWarnMs(agreement.durationWeeks)) continue;
      // Koşullu güncelleme: arada biten ya da başka koşuda işaretlenen anlaşma yeniden sorulmaz.
      const { count } = await prisma.mentorshipAgreement.updateMany({
        where: { id: agreement.id, status: 'ACTIVE', renewalAskedAt: null },
        data:  { status: 'RENEWAL_PENDING', renewalAskedAt: new Date() },
      });
      if (count === 0) continue;
      await notifyAgreement('RENEWAL_DUE', agreement.id, ['MENTOR', 'MENTI']);
      prompted++;
    }

    void logger.info('SYSTEM', 'Cron: Anlaşma yenileme kontrolü tamamlandı', { prompted });
    return { prompted };
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Anlaşma yenileme kontrolü başarısız', { error: String(err) });
    return { prompted: 0 };
  }
}

// ─── Görev: Mentör Sertifika — Yönetici Bildirimi ────────────────────────────
//
// Sertifika hazırlığında geride kalan mentör için STK yöneticisine BİR kez
// uygulama-içi bildirim gönderir (mail DEĞİL — sıfır maliyet). Yönetici mentörü
// kişisel olarak hatırlatır; mentör bu bildirimin gittiğini BİLMEZ.
//
// Tetik (CERT_CONFIG.adminNotifyAfterDays gün açılıştan sonra, henüz bildirilmemiş):
//   - Hiç başlamamış (certAttempts = 0), VEYA
//   - Verilen hakları tüketmiş (certAttempts >= attemptsBeforeCooldown) ama geçememiş.

export async function runMentorCertAdminNotifyCron(): Promise<{ adminNotified: number }> {
  void logger.info('SYSTEM', 'Cron: Mentör sertifika yönetici bildirimi başladı');
  try {
    const cutoff = new Date(Date.now() - CERT_CONFIG.adminNotifyAfterDays * 24 * 60 * 60 * 1000);

    const laggards = await prisma.tenantMembership.findMany({
      where: {
        role:                'MENTOR',
        isActive:            true,
        isCertified:         false,
        certAdminNotifiedAt: null,
        createdAt:           { lt: cutoff },
        OR: [
          { certAttempts: 0 },
          { certAttempts: { gte: CERT_CONFIG.attemptsBeforeCooldown } },
        ],
      },
      select: {
        id: true, tenantId: true,
        user: { select: { fullName: true, isActive: true } },
      },
    });

    let adminNotified = 0;
    for (const m of laggards) {
      if (!m.user?.isActive) continue;
      try {
        await notifyAdminsMentorCertLapsed({ tenantId: m.tenantId, mentorName: m.user.fullName });
      } catch (err) {
        void logger.error('SYSTEM', `STK yönetici bildirimi başarısız: ${m.id}`, { error: String(err) });
      }
      // Bildirim denendiyse tekrar denememek için işaretle (bir kez).
      await prisma.tenantMembership.update({
        where: { id: m.id },
        data:  { certAdminNotifiedAt: new Date() },
      });
      adminNotified++;
    }

    void logger.info('SYSTEM', 'Cron: Mentör sertifika yönetici bildirimi tamamlandı', { adminNotified });
    return { adminNotified };
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Mentör sertifika yönetici bildirimi başarısız', { error: String(err) });
    return { adminNotified: 0 };
  }
}

// ─── Görev: Periyodik Değerlendirme Checkpoint Hatırlatması (#7 Aşama 1) ──────
//
// DAY_3/14/30 değerlendirme noktası dolan (ilgili checkpoint feedback'i henüz gelmemiş)
// ACTIVE eşleşmeleri bulur → ölü `findMatchesDueForCheckpoint`'i cron'a bağlar.
//
// ⚠️ AŞAMA 1 = LOG-ONLY (yalnız görünürlük): gerçek mail/bildirim GÖNDERMEZ. Gerekçe:
//   1) Canlıya istenmeyen mail geri-ALINAMAZ → PO onayı gerekir (mail mı, uygulama-içi mi?).
//   2) Sağlam "tekrar-bildirme" guard'ı (ör. checkpointNotifiedAt) ŞEMA alanı ister = migration
//      = Aşama 2. Mevcut dedup yalnızca 1-günlük pencere + feedbacks:{none:{checkpoint}} ile
//      DOĞALDIR; günlük cron'da bir eşleşme her checkpoint için ~bir kez tetiklenir, ancak cron
//      restart/iki-kez-çalışma senaryosunda garanti DEĞİLDİR.
// AŞAMA 2'de: guard alanı eklenir + gerçek bildirim (mevcut sendFeedbackReminderEmail /
// notificationService deseni) aktifleştirilir.
export async function runCheckpointFeedbackReminderCron(): Promise<{
  due: Record<Checkpoint, number>;
  total: number;
}> {
  void logger.info('SYSTEM', 'Cron: Periyodik değerlendirme checkpoint kontrolü başladı');
  const checkpoints: Checkpoint[] = ['DAY_3', 'DAY_14', 'DAY_30'];
  const due: Record<Checkpoint, number> = { DAY_3: 0, DAY_14: 0, DAY_30: 0 };
  try {
    for (const cp of checkpoints) {
      const matches = await findMatchesDueForCheckpoint(cp);
      due[cp] = matches.length;
      if (matches.length > 0) {
        // LOG-ONLY: gerçek bildirim Aşama 2. Yönetici/geliştirici log'dan vadesi dolanları görür.
        void logger.info('SYSTEM', `Checkpoint ${cp}: değerlendirme vadesi dolan eşleşme`, {
          checkpoint: cp,
          dueCount: matches.length,
        });
      }
    }
    const total = due.DAY_3 + due.DAY_14 + due.DAY_30;
    void logger.info('SYSTEM', 'Cron: Periyodik değerlendirme checkpoint kontrolü tamamlandı', {
      total, ...due,
    });
    return { due, total };
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Periyodik değerlendirme checkpoint kontrolü başarısız', {
      error: String(err),
    });
    return { due, total: 0 };
  }
}

// ─── Görev: Süresi dolan eşleşmeyi tamamlama (KARAR-146) ─────────────────────

/** Son görüşmeden 40 gün sonra AKTİF eşleşme "Tamamlandı" olur — mantık: meetingMatch.service.ts. */
export async function runIdleMatchCompletionCron(): Promise<{ checked: number; completed: number }> {
  try {
    const result = await completeIdleMatches();
    void logger.info('SYSTEM', 'Cron: Süresi dolan eşleşme tamamlama bitti', result);
    return result;
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Süresi dolan eşleşme tamamlama başarısız', { error: String(err) });
    return { checked: 0, completed: 0 };
  }
}

// ─── Scheduler başlatma ───────────────────────────────────────────────────────

export function startCronScheduler(): void {
  if (!CRON_ENABLED) {
    console.log('[CRON] CRON_ENABLED=false — tüm zamanlanmış görevler devre dışı.');
    return;
  }

  // Her Pazar 02:00 UTC — Algoritma ayarlaması
  cron.schedule('0 2 * * 0', () => {
    void runWeeklyTuning();
  }, { timezone: 'UTC' });

  // Her Pazar 03:00 UTC — KVKK veri temizliği
  cron.schedule('0 3 * * 0', () => {
    void runWeeklyPurge();
  }, { timezone: 'UTC' });

  // Her 15 dakikada bir — Otomatik toplantı tamamlama (U-01, ÇIKIŞ BLOKERİ).
  // Sık aralık bilinçli: check-in/feedback toplantı biter bitmez açılmalı, günlük/haftalık
  // cron'lar (feedback hatırlatıcısı zaten en az 1 saat bekliyor) burada yetersiz kalırdı.
  cron.schedule('*/15 * * * *', () => {
    void runAutoCompleteMeetingsCron();
    void runExpirePendingMeetingsCron();
    // HATIRLATMA: onaylı görüşmeye ~24 saat ve ~1 saat kala iki tarafa e-posta (meetingReminder.ts).
    void runUpcomingMeetingReminderCron();
  }, { timezone: 'UTC' });

  // Her 6 saatte bir — Taslak tenant kurtarma e-postası (Faz 3)
  cron.schedule('0 */6 * * *', () => {
    void runDraftTenantReminder();
  }, { timezone: 'UTC' });

  // Her gün 04:00 UTC — Taslak tenant temizliği (Faz 3)
  cron.schedule('0 4 * * *', () => {
    void runDraftTenantCleanup();
  }, { timezone: 'UTC' });

  // Her gün 05:00 UTC — son görüşmeden 40 gün geçen eşleşme "Tamamlandı" (KARAR-146)
  cron.schedule('0 5 * * *', () => {
    void runIdleMatchCompletionCron();
  }, { timezone: 'UTC' });

  // Her gün 08:00 UTC — Periyodik değerlendirme checkpoint kontrolü (#7 Aşama 1, LOG-ONLY)
  cron.schedule('0 8 * * *', () => {
    void runCheckpointFeedbackReminderCron();
  }, { timezone: 'UTC' });

  // Her gün 09:00 UTC — Feedback hatırlatıcısı (feedbackPrompted=false koruması)
  cron.schedule('0 9 * * *', () => {
    void runFeedbackReminderCron();
  }, { timezone: 'UTC' });

  // Her gün 10:00 UTC — Anlaşma yenileme kontrolü (7 gün önceden bildirim)
  cron.schedule('0 10 * * *', () => {
    void runAgreementRenewalCron();
  }, { timezone: 'UTC' });

  // Her gün 11:00 UTC — Mentör sertifika yönetici bildirimi (geride kalan mentörler)
  cron.schedule('0 11 * * *', () => {
    void runMentorCertAdminNotifyCron();
  }, { timezone: 'UTC' });

  // Her gün 12:00 UTC (15:00 TR) — yanıtsız mesaj talebi: mentöre 3./7. gün hatırlatma,
  // 10. gün kurum yöneticisine e-posta (PN-16, KARAR-98). Mantık: mentorResponseReminder.ts.
  // TT-03b: aynı tarif bekleyen görüşme (randevu) talepleri için — günlük pencere, günde TEK koşu varsayar.
  cron.schedule('0 12 * * *', () => {
    void runMentorResponseReminderCron();
    void runPendingMeetingRequestReminderCron();
  }, { timezone: 'UTC' });

  console.log('[CRON] Haftalık görevler zamanlandı: Pazar 02:00 (tuning) + 03:00 (purge) UTC');
  console.log('[CRON] Faz 3 cron\'ları aktif: Her 6h (taslak reminder) + Her gün 04:00 (taslak temizlik) + 09:00 (feedback hatırlatıcı) UTC');
  console.log('[CRON] U-01: Her 15dk otomatik toplantı tamamlama + yaklaşan görüşme hatırlatması aktif.');
}

// ─── Manuel tetikleme (admin endpoint'inden çağrılır) ────────────────────────

export { runWeeklyTuning, runWeeklyPurge, runDraftTenantReminder, runDraftTenantCleanup };
