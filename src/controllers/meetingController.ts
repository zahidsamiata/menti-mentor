import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { prisma } from '../db.js';
import { isHttpUrl } from '../services/safeUrl.js';
import { UserRole, MeetingFormat, MeetingStatus, Weekday } from '@prisma/client';
import {
  sendMeetingRequestEmail, sendMeetingApprovalEmail, sendMeetingRejectedEmail, sendMeetingSlotTakenEmail, sendMeetingCancelledEmail,
} from '../services/emailService.js';
import { logger } from '../services/logger.js';
import { validateRequest, sendValidationError } from '../middleware/validate.js';
import { isPairBlocked } from '../services/blockList.js';
import { isPairBlockedInTenants } from '../services/pairBlockGuard.js';
import { USER_CONTACT_SELECT, USER_IDENTITY_SELECT } from '../utils/userSelect.js';
import { activeMemberRoleWhere } from '../services/membership.js';
import { AUTO_DECLINED_NOTE, MENTI_BOOKED_ELSEWHERE_NOTE, NOT_HELD_NOTE, buildCancelNote, classifyCancellation, classifyMenteeUpdate } from '../services/meetingNotes.js';
import { NOT_HELD_REPORT_WINDOW_DAYS, canReportNotHeld, isConfirmationPending } from '../services/meetingConfirmation.js';
import { calendarWeekBounds } from '../services/weekBucket.js';
import {
  ensureMatchForMeetingPairSafe, scorePendingRequests, syncMatchStatusForPairSafe, MATCH_FORMING_MEETING_STATUSES,
} from '../services/meetingMatch.service.js';

// ─── Yardımcılar ─────────────────────────────────────────────────────────────

const VALID_WEEKDAYS = Object.values(Weekday);
const VALID_FORMATS  = Object.values(MeetingFormat);

// K-15: mentörün bir müsaitlik bloğunda tanımlayabileceği görüşme süresi sınırları.
// Sihirli sayı olmasın diye tek yerde — bookMeeting da AYNI sınırları dolaylı uygular
// (blok süresi bu aralık dışında hiç kaydedilemediği için).
const MIN_BLOCK_DURATION_MIN = 15;
const MAX_BLOCK_DURATION_MIN = 240;

// "HH:MM" → günün dakikası
function timeToMinutes(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) return null;
  return parseInt(m[1]!, 10) * 60 + parseInt(m[2]!, 10);
}

// Intl kısa-gün (en-US) → Weekday enum
const PARTS_TO_WEEKDAY: Record<string, Weekday> = {
  Mon: Weekday.MON, Tue: Weekday.TUE, Wed: Weekday.WED, Thu: Weekday.THU,
  Fri: Weekday.FRI, Sat: Weekday.SAT, Sun: Weekday.SUN,
};

// Bir mutlak anı (UTC Date) verilen IANA saat diliminde DUVAR-SAATİ bileşenlerine çevirir.
// Neden: availabilityBlock.startTime/endTime YEREL (blk.timezone, vars. Europe/Istanbul)
// tanımlıdır; müsaitlik penceresi karşılaştırması aynı dilimde yapılmalı. Aksi halde slot'u
// UTC'de projelemek (getUTCHours) İstanbul +03 farkıyla yanlış kabul/ret üretir ve gece
// yarısına yakın günü bile kaydırır. hourCycle:'h23' → gece yarısı "24" sorunu olmaz.
export function zonedWeekdayAndMinutes(
  instant: Date,
  timeZone: string,
): { weekday: Weekday; minutes: number } | null {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);

  const wd = parts.find((p) => p.type === 'weekday')?.value;
  const hh = parts.find((p) => p.type === 'hour')?.value;
  const mm = parts.find((p) => p.type === 'minute')?.value;
  if (!wd || hh === undefined || mm === undefined) return null;

  const weekday = PARTS_TO_WEEKDAY[wd];
  const hours   = parseInt(hh, 10);
  const minutes = parseInt(mm, 10);
  if (!weekday || Number.isNaN(hours) || Number.isNaN(minutes)) return null;
  return { weekday, minutes: hours * 60 + minutes };
}

// [a,b) ∩ [c,d) boş mu?
function rangesOverlap(aS: number, aE: number, bS: number, bE: number): boolean {
  return aS < bE && bS < aE;
}

// PILOT-E → COKLU (PO 2026-12-20): mentörün o saatini DOLU sayan statüler — yalnız ONAYLI görüşmeler.
// PO kararı: aynı saate birden fazla menti talep gönderebilir, mentör uygun gördüğünü onaylar;
// onay anında aynı saatteki diğer bekleyen talepler otomatik reddedilir (approveMeetingByMentor).
const MENTOR_BUSY_STATUSES: MeetingStatus[] = [
  MeetingStatus.SCHEDULED, MeetingStatus.IN_PROGRESS, MeetingStatus.APPROVED,
];
/** Müsaitlik yanıtındaki `busy` aralıkları kaç gün ileriyi kapsar (slot takvimi bu pencereyi gösterir). */
const BUSY_LOOKAHEAD_MS = 90 * 24 * 60 * 60 * 1000;
/** Özet ucu: menti güncellemelerinde en fazla bu kadar geriye bakılır. */
const SUMMARY_MAX_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
const SUMMARY_MAX_ROWS = 200;

// req.auth + req.tenant bağlamını güvenli oku
function getCtx(req: RequestWithTenant): { userId: string; tenantId: string } | null {
  const userId   = req.auth?.userId;
  const tenantId = req.tenant?.tenantId;
  if (!userId || !tenantId) return null;
  return { userId, tenantId };
}

// AJ-113: randevu anında mentörün hâlâ randevu alabilir olduğunu doğrular — hesabı aktif
// (User.isActive) ve istek kurumunda AKTİF MENTOR üyeliği var (TenantMembership.role, User.role
// DEĞİL — bir kullanıcı farklı kurumlarda farklı rolde olabilir). Neden gerekli: müsaitlik blokları
// mentör pasifleşince ya da kurumdan çıkarılınca pasifleşmiyor; yalnız bloklara bakan randevu ucu
// bu mentöre eski bloklarla talep açtırıyordu. Üyelik kuralı komşu saveAvailability ile aynıdır
// (müsaitliği yalnız istek kurumunda MENTOR üyeliği olan tanımlayabilir); burada ek olarak üyelik
// ve hesap aktifliği de aranır. Aynı kurum sorgusu (userId_tenantId) — kurum dışı veri okunmaz.
async function isBookableMentorInTenant(tenantId: string, mentorUserId: string): Promise<boolean> {
  const membership = await prisma.tenantMembership.findUnique({
    where:  { userId_tenantId: { userId: mentorUserId, tenantId } },
    select: { role: true, isActive: true, user: { select: { isActive: true, approvalStatus: true } } },
  });
  return !!membership
    && membership.role === UserRole.MENTOR
    && membership.isActive
    && membership.user.isActive
    && membership.user.approvalStatus === 'APPROVED'; // listeyle aynı kural: onaysız mentör önerilmez, görüşme talebi de almaz
}

// KR-19: idari blok kontrolü — randevu oluşturma yolları (createMeeting/bookMeeting) hiçbir
// zaman blockedPairs'ı okumuyordu, yönetici tarafından engellenmiş çift randevu alabiliyordu
// (kod-inceleme-2026-09-24.md D4). Bu tek-kurum yardımcısını YALNIZ createMeeting kullanır:
// orada mentör `findFirst({ tenantId: istek kurumu })` ile aranır, yani mentörün ana kurumu
// istek kurumuyla aynıdır — tek kurumun blockedPairs'ı yeterli.
// bookMeeting'de mentör istek kurumunda yalnız ÜYE olabilir (ana kurumu başka) → orada
// konuşma/istek uçlarıyla aynı iki-kurum kuralı uygulanır (AJ-54, isPairBlockedInTenants).
async function isAdminBlockedPair(tenantId: string, userIdA: string, userIdB: string): Promise<boolean> {
  const tenant = await prisma.tenant.findUnique({
    where:  { id: tenantId },
    select: { blockedPairs: true },
  });
  return isPairBlocked(tenant?.blockedPairs, userIdA, userIdB);
}

// Haftalık görüşme limiti — bir hafta = Europe/Istanbul takvim haftası (Pazartesi–Pazar) kovası.
// Neden kova, kayan-ileri pencere DEĞİL: yeni görüşmeden İLERİYE 7 gün penceresi, aynı hafta
// içinde DAHA ÖNCE planlanmış görüşmeyi kaçırır (2. görüşme 1.'den saatler sonraysa 1. pencereye
// girmez → limit çalışmaz). Kova, aynı haftadaki TÜM görüşmeleri (önceki+sonraki) birlikte sayar.
// TT-08: eski kova UTC epoch'tan 7 günlük dilimdi (Perşembe–Çarşamba) — takvim haftasında sınır
// aşılabiliyordu; artık `calendarWeekBounds` (services/weekBucket.ts).

// Limit sayımına DAHİL edilen statüler — ONAYLI görüşmeler.
// KARAR-56 → B (PO NOTU 2026-12-19): onay BEKLEYEN talepler sayılmaz; menti istediği kadar talep
// gönderir, sınır onay anında uygulanır (approveMeetingByMentor). CANCELLED ve COMPLETED de hariç:
// iptal edilen kotayı tüketmemeli, tamamlanan geçmiş yeni haftayı bloklamamalı.
const LIMIT_COUNTED_STATUSES = [
  MeetingStatus.SCHEDULED,
  MeetingStatus.IN_PROGRESS,
  MeetingStatus.APPROVED,
] as const;

/**
 * Menti başına haftalık görüşme limitini uygular.
 * Limit KİME ait: bir menti (schema.prisma `Tenant.maxMeetingsPerWeek` yorumu:
 * "Bir mentinin haftalık maks. görüşme sayısı").
 *
 * @returns limit aşıldıysa `{ exceeded: true, limit }`, aksi halde `{ exceeded: false }`.
 *          Ayar tanımsız/geçersizse limit UYGULANMAZ (güvenli varsayılan: kısıtlama yok).
 */
async function checkWeeklyMeetingLimit(
  tenantId: string,
  mentiUserId: string,
  newStart: Date,
  opts: { db?: Pick<typeof prisma, 'tenant' | 'meeting'>; excludeMeetingId?: string } = {},
): Promise<{ exceeded: boolean; limit: number }> {
  const db = opts.db ?? prisma;
  const tenant = await db.tenant.findUnique({
    where:  { id: tenantId },
    select: { maxMeetingsPerWeek: true },
  });

  const limit = tenant?.maxMeetingsPerWeek;
  // Ayar yok / geçersiz (≤0) → limit uygulanmaz. (Şema NOT NULL DEFAULT 2 olduğu için
  // pratikte hep dolu; bu yalnızca savunma amaçlı.)
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return { exceeded: false, limit: 0 };
  }

  // Kova: newStart'ın düştüğü İstanbul takvim haftası [Pazartesi 00:00, sonraki Pazartesi 00:00).
  // Aynı kovadaki önceki+sonraki tüm görüşmeler birlikte sayılır.
  const { start: bucketStart, end: bucketEnd } = calendarWeekBounds(newStart);

  const existing = await db.meeting.count({
    where: {
      tenantId,
      mentiUserId,
      ...(opts.excludeMeetingId ? { id: { not: opts.excludeMeetingId } } : {}),
      status:   { in: [...LIMIT_COUNTED_STATUSES] },
      startsAt: { gte: bucketStart, lt: bucketEnd },
    },
  });

  // Yeni görüşme de sayılır: mevcut + 1 > limit ise aşım.
  return { exceeded: existing + 1 > limit, limit };
}

const WEEKLY_LIMIT_MESSAGE = 'Bu hafta için görüşme sınırına ulaştın.';

/**
 * TT-12: bekleyen (gelecek) talepler için "mentinin o haftaki onaylı görüşme sınırı dolu mu?"
 * Menti talebinin neden onaylanmadığını görebilsin (talep PENDING kalır; mentör başka hafta önerebilir).
 * İki sorgu: kurum ayarı + ilgili mentilerin pencere içindeki onaylı görüşmeleri. Yalnız boolean döner.
 * @returns sınırı dolu bekleyen taleplerin kimlik kümesi.
 */
async function findWeeklyLimitBlockedPending(
  tenantId: string,
  meetings: ReadonlyArray<{ id: string; status: MeetingStatus; startsAt: Date; mentiUserId: string }>,
  now: Date,
): Promise<Set<string>> {
  const pending = meetings.filter((m) => m.status === MeetingStatus.PENDING && m.startsAt > now);
  if (pending.length === 0) return new Set();
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { maxMeetingsPerWeek: true } });
  const limit = tenant?.maxMeetingsPerWeek;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return new Set();

  const bounds = pending.map((m) => ({ m, ...calendarWeekBounds(m.startsAt) }));
  const windowStart = new Date(Math.min(...bounds.map((b) => b.start.getTime())));
  const windowEnd = new Date(Math.max(...bounds.map((b) => b.end.getTime())));
  const approved = await prisma.meeting.findMany({
    where: {
      tenantId,
      mentiUserId: { in: [...new Set(pending.map((m) => m.mentiUserId))] },
      status:      { in: [...LIMIT_COUNTED_STATUSES] },
      startsAt:    { gte: windowStart, lt: windowEnd },
    },
    select: { mentiUserId: true, startsAt: true },
  });
  const blocked = new Set<string>();
  for (const { m, start, end } of bounds) {
    const used = approved.filter((a) => a.mentiUserId === m.mentiUserId && a.startsAt >= start && a.startsAt < end).length;
    if (used >= limit) blocked.add(m.id);
  }
  return blocked;
}

/**
 * GET /api/meetings/weekly-limit — kurumun haftalık görüşme sıklığını kurum üyesine gösterir
 * (madde 156, I-05). Menti "neden görüşemiyorum" diye takılmasın; talep ekranında ve
 * profilinde görür. Yalnız kurum ayarı döner (analitik, PII yok); tenant = oturumun tenant'ı.
 * Ayar tanımsız/geçersizse `null` döner — checkWeeklyMeetingLimit ile aynı kural (limit yok).
 */
export async function getWeeklyMeetingLimit(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });

  const tenant = await prisma.tenant.findUnique({
    where:  { id: ctx.tenantId },
    select: { maxMeetingsPerWeek: true },
  });
  const limit = tenant?.maxMeetingsPerWeek;
  const valid = typeof limit === 'number' && Number.isFinite(limit) && limit > 0;
  return res.status(200).json({ maxMeetingsPerWeek: valid ? limit : null });
}

// ─── Eski handler'lar (mevcut rotalar bunları kullanıyor) ────────────────────

const CreateMeetingSchema = z.object({
  mentorId:    z.string().min(5),
  mentiId:     z.string().min(5),
  scheduledAt: z.string().datetime({ offset: true }),
  endsAt:      z.string().datetime({ offset: true }).optional(),
});

// AJ-74: kilit, kurum-kapsamlı sorguyla BULUNMUŞ menti kaydından okunur (kendi sorgusu yok).
// Eskiden kimlikle kurum filtresiz ayrı sorgu atılıyor ve 404 kontrolünden ÖNCE koşuyordu →
// başka kurumdaki kaydın kilit durumu 403/404 farkından çıkarılabiliyordu.
function rejectIfOrientationLocked(menti: { needsOrientation: boolean }, res: Response): boolean {
  if (menti.needsOrientation) {
    res.status(403).json({
      error:   'ORYANTASYON_KILIDI',
      message: 'Bu menti oryantasyon kilidi nedeniyle yeni görüşme oluşturamaz.',
    });
    return true;
  }
  return false;
}

export async function createMeeting(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(CreateMeetingSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const { mentorId, mentiId, scheduledAt, endsAt } = parsed.data;

  // GV-06: MENTI yalnız KENDİ adına talep açar — kimlik oturumdan (komşu uç bookMeeting ile aynı ilke).
  // ADMIN kurum içinde herhangi bir menti adına açabilir (yönetici yolu).
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });
  if (req.auth.role === 'MENTI' && mentiId !== req.auth.userId) {
    return res.status(403).json({ error: 'YETKI_YETERSIZ', message: 'Yalnızca kendi adına görüşme talebi oluşturabilirsin.' });
  }

  const [mentor, menti] = await Promise.all([
    prisma.user.findFirst({
      // AJ-105: rol bu kurumdaki üyelikten (User.role kişi-genel; başka kurumdaki rolü olabilir).
      where:  { id: mentorId, tenantId: req.tenant.tenantId, isActive: true, ...activeMemberRoleWhere(req.tenant.tenantId, 'MENTOR') },
      select: USER_IDENTITY_SELECT,
    }),
    prisma.user.findFirst({
      where:  { id: mentiId, tenantId: req.tenant.tenantId, isActive: true, ...activeMemberRoleWhere(req.tenant.tenantId, 'MENTI') },
      select: { ...USER_IDENTITY_SELECT, needsOrientation: true },
    }),
  ]);

  if (!mentor) return res.status(404).json({ error: 'NOT_FOUND', message: 'Mentor bulunamadı.' });
  if (!menti)  return res.status(404).json({ error: 'NOT_FOUND', message: 'Menti bulunamadı.' });

  if (rejectIfOrientationLocked(menti, res)) return;

  // KR-19: idari blok — varlık ifşası yok, jenerik hata.
  if (await isAdminBlockedPair(req.tenant.tenantId, mentor.id, menti.id)) {
    return res.status(403).json({ error: 'ISLEM_YAPILAMIYOR', message: 'Bu işlem şu anda gerçekleştirilemiyor.' });
  }

  const startsAt = new Date(scheduledAt);
  const endsAtDate = endsAt
    ? new Date(endsAt)
    : new Date(startsAt.getTime() + 60 * 60 * 1000); // +1 saat varsayılan

  // Haftalık görüşme limiti — menti başına (create'den ÖNCE).
  const weekly = await checkWeeklyMeetingLimit(req.tenant.tenantId, menti.id, startsAt);
  if (weekly.exceeded) {
    return res.status(409).json({ error: WEEKLY_LIMIT_MESSAGE });
  }

  const meeting = await prisma.meeting.create({
    data: {
      tenantId:    req.tenant.tenantId,
      mentorUserId: mentor.id,
      mentiUserId:  menti.id,
      startsAt,
      endsAt: endsAtDate,
    },
  });

  sendMeetingRequestEmail({
    toEmail:    mentor.email,
    mentorName: mentor.fullName,
    mentiName:  menti.fullName,
    scheduledAt: meeting.startsAt,
  }).catch((err: unknown) =>
    logger.warn('EMAIL', 'Toplantı talebi bildirimi gönderilemedi', {
      message: err instanceof Error ? err.message : String(err),
    })
  );

  return res.status(201).json(meeting);
}

const ListMeetingsQuerySchema = z.object({
  mentorId:        z.string().optional(),
  mentiId:         z.string().optional(),
  status:          z.enum(['PENDING', 'SCHEDULED', 'IN_PROGRESS', 'APPROVED', 'COMPLETED', 'CANCELLED']).optional(),
  pendingFeedback: z.string().optional().transform((v) => v === 'true'),
});

export async function listMeetings(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(ListMeetingsQuerySchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const { mentorId, mentiId, status, pendingFeedback } = parsed.data;

  // Yetki (Y2/3b-2): admin dışı kullanıcı YALNIZ taraf olduğu görüşmeleri görür.
  // Aksi halde tüm tenant'ın görüşme meta verisi (isim, sectorTags, beklenti, eşleşme skoru)
  // peer'lere sızıyordu. ADMIN tenant genelini görür (program yönetimi). Opsiyonel mentorId/mentiId
  // query'leri korunur; non-admin'de OR ile AND'lenir → yine yalnız kendi kayıtları döner.
  const isAdmin = req.auth?.role === 'ADMIN';
  const meId = req.auth?.userId;

  const meetings = await prisma.meeting.findMany({
    where: {
      tenantId: req.tenant.tenantId,
      ...(isAdmin ? {} : { OR: [{ mentorUserId: meId }, { mentiUserId: meId }] }),
      ...(mentorId && { mentorUserId: mentorId }),
      ...(mentiId  && { mentiUserId:  mentiId  }),
      ...(status   && { status }),
      // PILOT-B: saati geçmiş bekleyen talep artık onaylanamaz (approveMeetingByMentor 409) —
      // "bekleyen talepler" listesinde de görünmez. Cron (runExpirePendingMeetingsCron) bunları
      // en geç 15 dakikada CANCELLED'a çeker; bu filtre aradaki pencereyi kapatır.
      ...(status === 'PENDING' && { startsAt: { gt: new Date() } }),
      ...(pendingFeedback && { status: 'COMPLETED', hasFeedback: false }),
    },
    orderBy: { startsAt: 'desc' },
    include: {
      mentor: { select: { id: true, fullName: true } },
      // KARAR-130 A: mentiNeeds yalnız AŞAĞIDA süzülerek döner (mentör onayladıktan sonra, yalnız mentöre).
      menti:  { select: { id: true, fullName: true, sectorTags: true, expectationCategories: true, mentiNeeds: true, ...MENTI_INTRO_SELECT } },
      match:  { select: { id: true, predictedScore: true, sectorScore: true, characterScore: true } },
      // PILOT-B: "N görüşme değerlendirme bekliyor" sayacı, isteyen kullanıcının KENDİ check-in'i
      // olmayan tamamlanmış görüşmeleri saymalı. Yalnız kendi kaydının varlığı okunur (id) —
      // karşı tarafın değerlendirmesi bu yanıttan sızmaz.
      checkIns: { where: { userId: meId ?? '' }, select: { id: true } },
      // Teyit (PO 2026-12-21): yalnız SAYI okunur — kimin ne yazdığı bu yanıta girmez.
      _count:   { select: { checkIns: true } },
    },
  });

  // P-05 / KARAR-22 (B): `notes` mentörün iç notudur (ret gerekçesi, "gerçekleşmedi" nedeni) —
  // menti bu gerekçeyi ASLA görmez. Yalnız görüşmenin mentörü ve ADMIN görür.
  // QA A-02: `cancellationKind` yalnız kategori (ret / otomatik ret / iptal / süre / hesap kapandı) —
  // menti "Gerçekleşmedi" yerine talebinin neden kapandığını görür; gerekçe metni yine dönmez.
  // Teyit: `anyCheckIn` (taraflardan biri değerlendirdi mi) + `confirmationPending` ("Teyit bekliyor")
  // + `canReportNotHeld` ("Hayır, yapılmadı" düğmesi açık mı). Yalnız boolean — PII yok.
  const now = new Date();
  const weeklyBlocked = await findWeeklyLimitBlockedPending(req.tenant.tenantId, meetings, now);
  // Bekleyen talebin eşleşme kaydı henüz yoktur (kayıt onayda açılır) → uyum burada hesaplanır.
  const pendingForMe = meetings.filter((m) => m.status === MeetingStatus.PENDING && m.mentorUserId === meId);
  const fitByMenti = await scorePendingRequests(req.tenant.tenantId, pendingForMe);
  const items = meetings.map(({ checkIns, _count, ...m }) => {
    const myCheckInDone = checkIns.length > 0;
    const cancellationKind = classifyCancellation(m);
    const confirmation = { status: m.status, checkInCount: _count.checkIns, endsAt: m.endsAt };
    const flags = {
      myCheckInDone,
      cancellationKind,
      anyCheckIn:          _count.checkIns > 0,
      confirmationPending: isConfirmationPending(confirmation),
      canReportNotHeld:    canReportNotHeld(confirmation, now),
      // TT-12: bekleyen talep, mentinin o haftaki onaylı görüşme sınırı dolu olduğu için onaylanamaz.
      weeklyLimitReached:  weeklyBlocked.has(m.id),
    };
    // KARAR-130 A: mentinin "şu an en çok neye ihtiyacın var?" cevabını YALNIZ görüşmenin mentörü,
    // talebi ONAYLADIKTAN sonra görür. Yönetici kişiye inmez (yalnız toplu dağılım, AJ-89).
    const { mentiNeeds, bioSummary, websiteUrl, skills, ...mentiRest } = m.menti;
    const menti = {
      ...mentiRest,
      ...(canMentorSeeMentiNeeds(m, meId) && { mentiNeeds }),
      ...(canMentorSeeMentiIntro(m, meId) && { bioSummary, websiteUrl, skills }),
    };
    if (!isAdmin && m.mentorUserId !== meId) return { ...m, menti, notes: null, ...flags };
    const fit = pendingForMe.some((p) => p.id === m.id) ? fitByMenti.get(m.mentiUserId) : undefined;
    return { ...m, menti, ...flags, ...(fit && { fit }) };
  });

  return res.json({ items, total: items.length });
}

/** Mentinin mentöre kendini tanıttığı alanlar (tanıtım metni ve bağlantı PII) — yalnız süzülerek döner. */
const MENTI_INTRO_SELECT = { bioSummary: true, websiteUrl: true, skills: true } as const;

/**
 * Saf: istek sahibi bu görüşmede mentinin tanıtımını görebilir mi? Yalnız görüşmenin mentörü; talebi
 * değerlendirirken de okuyabilsin diye bekleyen talepte de açık, iptal edilen görüşmede kapalı.
 */
export function canMentorSeeMentiIntro(
  meeting: { mentorUserId: string; status: MeetingStatus },
  requesterId: string | undefined,
): boolean {
  return !!requesterId && meeting.mentorUserId === requesterId && meeting.status !== MeetingStatus.CANCELLED;
}

/** KARAR-130 A: mentör talebi onayladıktan sonraki durumlar (iptal edilen ve bekleyen talep hariç). */
const MENTI_NEEDS_VISIBLE_STATUSES: ReadonlySet<MeetingStatus> = new Set<MeetingStatus>([
  MeetingStatus.SCHEDULED, MeetingStatus.APPROVED, MeetingStatus.IN_PROGRESS, MeetingStatus.COMPLETED,
]);

/** Saf: bu görüşmede istek sahibi mentinin ihtiyaç cevabını görebilir mi? (KARAR-130 A) */
export function canMentorSeeMentiNeeds(
  meeting: { mentorUserId: string; status: MeetingStatus },
  requesterId: string | undefined,
): boolean {
  return !!requesterId && meeting.mentorUserId === requesterId && MENTI_NEEDS_VISIBLE_STATUSES.has(meeting.status);
}

const UpdateMeetingSchema = z.object({
  status: z.enum(['SCHEDULED', 'IN_PROGRESS', 'APPROVED', 'COMPLETED', 'CANCELLED']),
});

export async function updateMeetingStatus(req: RequestWithTenant, res: Response) {
  const meetingId = req.params['id'] as string;
  const parsed = validateRequest(UpdateMeetingSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const existing = await prisma.meeting.findFirst({
    where:   { id: meetingId, tenantId: req.tenant.tenantId },
    include: {
      mentor: { select: USER_CONTACT_SELECT },
      menti:  { select: { fullName: true, email: true, needsOrientation: true } },
    },
  });
  if (!existing) return res.status(404).json({ error: 'NOT_FOUND', message: 'Görüşme bulunamadı.' });

  // Yetki (IDOR): route ADMIN|MENTOR'a açık ama bir MENTÖR yalnızca KENDİ görüşmesinin
  // statüsünü değiştirebilmeli. Aksi hâlde başka bir mentör, meetingId tahmin ederek
  // başkasının görüşmesini sahte-tamamlar/iptal eder (ve APPROVED'da onay maili tetikler).
  const isAdmin = req.auth?.role === 'ADMIN';
  if (!isAdmin && req.auth?.userId !== existing.mentorUserId) {
    return res.status(403).json({ error: 'YETKISIZ', message: 'Yalnızca görüşmenin mentörü bu işlemi yapabilir.' });
  }

  let updated = await prisma.meeting.update({
    where: { id: meetingId },
    data:  { status: parsed.data.status },
  });

  // S-08: bu yol da görüşmeyi onaylı/tamamlanmış duruma taşıyabilir → çiftin eşleşme kaydı (non-fatal).
  if (MATCH_FORMING_MEETING_STATUSES.includes(updated.status)) {
    const m = await ensureMatchForMeetingPairSafe({
      tenantId: req.tenant.tenantId, mentorUserId: existing.mentorUserId, mentiUserId: existing.mentiUserId,
    });
    if (m && m.kind !== 'other_tenant' && !updated.matchId) updated = { ...updated, matchId: m.matchId };
  }
  // TT-04: iptal, çiftin son sayılan görüşmesiyse eşleşme kapanır (non-fatal).
  if (updated.status === MeetingStatus.CANCELLED) {
    await syncMatchStatusForPairSafe({
      tenantId: req.tenant.tenantId, mentorUserId: existing.mentorUserId, mentiUserId: existing.mentiUserId,
    });
  }

  if (parsed.data.status === 'APPROVED') {
    sendMeetingApprovalEmail({
      toEmail:    existing.menti.email,
      mentiName:  existing.menti.fullName,
      mentorName: existing.mentor.fullName,
      scheduledAt: existing.startsAt,
    }).catch((err: unknown) =>
      logger.warn('EMAIL', 'Onay bildirimi gönderilemedi', {
        message: err instanceof Error ? err.message : String(err),
      })
    );
  }

  return res.json(updated);
}

// ─── Yeni handler'lar: Müsaitlik + Akıllı Booking ───────────────────────────

// 1) saveAvailability — Mentör müsaitlik bloklarını kaydeder
export async function saveAvailability(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const { blocks } = req.body as {
    blocks?: Array<{
      weekday: Weekday; startTime: string; endTime: string; timezone?: string;
      // K-15 (KARAR-1 → A): mentör slot açarken format+süreyi de belirler. Geriye dönük
      // uyumluluk için opsiyonel — gönderilmezse şemadaki varsayılan (ONLINE/60dk) kullanılır.
      format?: MeetingFormat; durationMin?: number;
    }>;
  };

  if (!Array.isArray(blocks)) {
    return sendValidationError(res, 'blocks bir dizi olmalı.');
  }

  for (const b of blocks) {
    if (!VALID_WEEKDAYS.includes(b.weekday)) {
      return sendValidationError(res, `Geçersiz gün: ${b.weekday}`);
    }
    const s = timeToMinutes(b.startTime);
    const e = timeToMinutes(b.endTime);
    if (s === null || e === null) {
      return sendValidationError(res, 'Saatler HH:MM formatında olmalı.');
    }
    if (s >= e) {
      return sendValidationError(res, 'Başlangıç saati bitişten önce olmalı.');
    }
    if (b.format !== undefined && !VALID_FORMATS.includes(b.format)) {
      return sendValidationError(res, `Geçersiz format: ${b.format}`);
    }
    if (b.durationMin !== undefined) {
      if (!Number.isInteger(b.durationMin) || b.durationMin < MIN_BLOCK_DURATION_MIN || b.durationMin > MAX_BLOCK_DURATION_MIN) {
        return sendValidationError(res, `Süre ${MIN_BLOCK_DURATION_MIN}-${MAX_BLOCK_DURATION_MIN} dakika arasında olmalı.`);
      }
      if (b.durationMin > e - s) {
        return sendValidationError(res, 'Süre, aralığın kendisinden uzun olamaz.');
      }
    }
  }

  const membership = await prisma.tenantMembership.findUnique({
    where:  { userId_tenantId: { userId, tenantId } },
    select: { role: true },
  });
  if (!membership || membership.role !== UserRole.MENTOR) {
    return res.status(403).json({ error: 'Yalnızca mentörler müsaitlik tanımlayabilir.' });
  }

  const created = await prisma.$transaction(async (tx) => {
    await tx.availabilityBlock.updateMany({
      where: { tenantId, userId, isActive: true },
      data:  { isActive: false },
    });

    if (blocks.length === 0) return [];

    await tx.availabilityBlock.createMany({
      data: blocks.map((b) => ({
        tenantId,
        userId,
        weekday:     b.weekday,
        startTime:   b.startTime,
        endTime:     b.endTime,
        timezone:    b.timezone ?? 'Europe/Istanbul',
        isActive:    true,
        // K-15: gönderilmezse Prisma şema varsayılanı (ONLINE/60dk) uygulanır.
        ...(b.format      !== undefined ? { format: b.format }           : {}),
        ...(b.durationMin !== undefined ? { durationMin: b.durationMin } : {}),
      })),
    });

    return tx.availabilityBlock.findMany({
      where:   { tenantId, userId, isActive: true },
      orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }],
    });
  });

  return res.status(200).json({ blocks: created });
}

// 2) getAvailability — Bir mentörün aktif müsaitlik bloklarını getirir
export async function getAvailability(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { tenantId } = ctx;

  const mentorUserId = req.query['mentorUserId'] as string | undefined;
  if (!mentorUserId) {
    return sendValidationError(res, 'mentorUserId query parametresi gerekli.');
  }

  const mentorMembership = await prisma.tenantMembership.findUnique({
    where:  { userId_tenantId: { userId: mentorUserId, tenantId } },
    select: { role: true },
  });
  if (!mentorMembership || mentorMembership.role !== UserRole.MENTOR) {
    return res.status(404).json({ error: "Bu tenant'ta böyle bir mentör bulunamadı." });
  }

  const now = new Date();
  const [blocks, busyMeetings] = await Promise.all([
    prisma.availabilityBlock.findMany({
      where:   { tenantId, userId: mentorUserId, isActive: true },
      orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }],
    }),
    // PILOT-E: dolu saatler — slot listesi bunları gizler (bookMeeting aynı kuralla 409 verir).
    // YALNIZ zaman aralığı döner: görüşmenin kimle olduğu, durumu, id'si bu yanıta GİRMEZ.
    prisma.meeting.findMany({
      where: {
        tenantId,
        mentorUserId,
        status:   { in: MENTOR_BUSY_STATUSES },
        endsAt:   { gt: now },
        startsAt: { lt: new Date(now.getTime() + BUSY_LOOKAHEAD_MS) },
      },
      orderBy: { startsAt: 'asc' },
      select:  { startsAt: true, endsAt: true },
    }),
  ]);

  const busy = busyMeetings.map((m) => ({
    startsAt: m.startsAt.toISOString(),
    endsAt:   m.endsAt.toISOString(),
  }));

  return res.status(200).json({ mentorUserId, blocks, busy });
}

// PILOT-E: GET /api/meetings/summary — üst çubuk göstergeleri için YALNIZ sayılar.
// Kimlik oturumdan, kurum requireTenant'tan; her sorgu `tenantId` + kendi userId ile sınırlı.
// - pendingRequests: mentör olarak bekleyen (saati gelmemiş) talep sayısı.
// - updates: menti olarak `since`'ten beri değişen taleplerin türlere göre sayısı.
//   `since` yoksa/çok eskiyse SUMMARY_MAX_LOOKBACK_MS ile sınırlanır.
const MeetingSummaryQuerySchema = z.object({
  since: z.string().datetime({ offset: true }).optional(),
});

export async function getMeetingSummary(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const parsed = validateRequest(MeetingSummaryQuerySchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const now = new Date();
  const floor = now.getTime() - SUMMARY_MAX_LOOKBACK_MS;
  const requested = parsed.data.since ? new Date(parsed.data.since).getTime() : floor;
  const since = new Date(Math.min(Math.max(requested, floor), now.getTime()));

  const [pendingRequests, changed] = await Promise.all([
    prisma.meeting.count({
      where: { tenantId, mentorUserId: userId, status: MeetingStatus.PENDING, startsAt: { gt: now } },
    }),
    prisma.meeting.findMany({
      where: {
        tenantId,
        mentiUserId: userId,
        updatedAt:   { gt: since },
        status:      { in: [MeetingStatus.SCHEDULED, MeetingStatus.CANCELLED] },
      },
      select: { status: true, notes: true, endsAt: true, updatedAt: true },
      take:   SUMMARY_MAX_ROWS,
    }),
  ]);

  const updates = { approved: 0, declined: 0, cancelled: 0, expired: 0 };
  for (const m of changed) {
    const kind = classifyMenteeUpdate(m);
    if (kind) updates[kind] += 1;
  }

  return res.json({ pendingRequests, updates });
}

const BookMeetingSchema = z.object({
  mentorUserId:   z.string().min(1),
  matchId:        z.string().optional(),
  format:         z.enum(['ONLINE', 'IN_PERSON', 'PHONE']),
  startsAt:       z.string(),
  endsAt:         z.string(),
  // KARAR-7 (A): online toplantı linkini artık MENTİ değil MENTÖR girer — mentör randevuyu
  // onaylarken (bkz. ApproveMeetingSchema). Menti'den locationUrl kabul edilmez.
  locationText:   z.string().optional(),
  phoneNumber:    z.string().optional(),
  requestMessage: z.string()
    .min(50, 'Niyet mesajı en az 50 karakter olmalıdır.')
    .max(500, 'Niyet mesajı en fazla 500 karakter olabilir.'),
});

// 3) bookMeeting — Menti uygun slota görüşme oluşturur (çakışma + müsaitlik kontrollü)
export async function bookMeeting(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const parsed = validateRequest(BookMeetingSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const {
    matchId, mentorUserId, format,
    startsAt: startsAtRaw, endsAt: endsAtRaw,
    locationText, phoneNumber,
    requestMessage,
  } = parsed.data;

  if (!VALID_FORMATS.includes(format as MeetingFormat)) {
    return sendValidationError(res, `Geçersiz format: ${format}`);
  }

  const start = new Date(startsAtRaw);
  const end   = new Date(endsAtRaw);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    return sendValidationError(res, 'startsAt/endsAt geçerli ISO tarih olmalı.');
  }
  if (start >= end) {
    return sendValidationError(res, 'Başlangıç bitişten önce olmalı.');
  }
  if (start.getTime() < Date.now()) {
    return sendValidationError(res, 'Geçmiş bir zamana görüşme oluşturulamaz.');
  }

  // KARAR-92 B + KARAR-40 (V-15): oryantasyon kilidi canlı randevu yolunda da uygulanır — eskiden
  // yalnız ekranın kullanmadığı eski POST /api/meetings ucunda vardı. Kimlik oturumdan (kendi kaydı).
  const caller = await prisma.user.findFirst({ where: { id: userId, tenantId }, select: { needsOrientation: true } });
  if (caller?.needsOrientation) {
    return res.status(403).json({
      error:   'ORYANTASYON_KILIDI',
      message: 'Yeni görüşme talebi oluşturmadan önce görüşme rehberini tamamlaman gerekiyor.',
    });
  }

  // matchId varsa eşleşme doğrulaması
  if (matchId) {
    const match = await prisma.match.findFirst({
      where:   { id: matchId, tenantId },
      include: { mentor: true, menti: true },
    });
    if (!match) return res.status(404).json({ error: 'Eşleşme bulunamadı.' });
    if (match.menti.userId !== userId) {
      return res.status(403).json({ error: 'Bu eşleşme için görüşme oluşturma yetkin yok.' });
    }
    if (match.mentor.userId !== mentorUserId) {
      return sendValidationError(res, 'mentorUserId bu eşleşmenin mentörüyle uyuşmuyor.');
    }
  }

  // Müsaitlik şablonu kontrolü — slot, mentörün YEREL (blok saat dilimi) müsaitliğine düşmeli.
  // startsAt/endsAt DB'de mutlak UTC anı olarak saklanır (doğru); yalnızca pencere
  // karşılaştırması blok saat dilimine çevrilir. Gün filtresini UTC'de yapmak da yanlış
  // olurdu (gece yarısı gün kayması) → tüm aktif bloklar çekilir, gün+saat blok diliminde eşlenir.
  // AJ-113: mentör pasif ya da istek kurumunda aktif MENTOR üyeliği yoksa eski blokları yok
  // sayılır ve talep müsaitlik yanıtıyla AYNI 409'la durur — engel/üyelik/hesap durumu bu
  // yanıttan ayırt edilemez (AJ-100 sırası: engel ancak talep gerçekten oluşacakken bakılır).
  const [availability, mentorBookable] = await Promise.all([
    prisma.availabilityBlock.findMany({
      where: { tenantId, userId: mentorUserId, isActive: true },
    }),
    isBookableMentorInTenant(tenantId, mentorUserId),
  ]);

  const timeFitsBlock = (blk: (typeof availability)[number]): boolean => {
    const tz = blk.timezone || 'Europe/Istanbul';
    const s = zonedWeekdayAndMinutes(start, tz);
    const e = zonedWeekdayAndMinutes(end, tz);
    if (!s || !e) return false;
    // Slot, bloğun günü içinde (tek gün) olmalı — yerel güne göre.
    if (s.weekday !== blk.weekday || e.weekday !== blk.weekday) return false;
    const blkS = timeToMinutes(blk.startTime);
    const blkE = timeToMinutes(blk.endTime);
    if (blkS === null || blkE === null) return false;
    return s.minutes >= blkS && e.minutes <= blkE;
  };

  const requestedDurationMin = Math.round((end.getTime() - start.getTime()) / 60_000);
  // AJ-113: bookable olmayan mentörde bloklar yok sayılır → aynı 409.
  const blocksCoveringTime = mentorBookable ? availability.filter(timeFitsBlock) : [];

  if (blocksCoveringTime.length === 0) {
    return res.status(409).json({ error: "Seçilen saat mentörün müsaitlik aralığına uymuyor." });
  }

  // K-15 (KARAR-1 → A): mentörün slotu yalnız gün+saat penceresi değil, format+süreyi de
  // dayatır. Zaman penceresine giren bir blok bulunsa bile format ya da süre uyuşmuyorsa
  // menti kendi seçtiği format/süreyi DAYATAMAZ — bkz. negatif test.
  const matchingBlock = blocksCoveringTime.find(
    (blk) => blk.format === format && blk.durationMin === requestedDurationMin,
  );

  if (!matchingBlock) {
    return res.status(409).json({ error: 'Seçilen format veya süre, mentörün bu saatteki müsaitlik tanımına uymuyor.' });
  }

  // Çakışma kontrolü — hem mentör hem menti.
  // COKLU (PO 2026-12-20): mentörün BAŞKA mentilerden gelen bekleyen talepleri çakışma SAYILMAZ —
  // aynı saate birden fazla talep gidebilir, mentör birini onaylar, diğerleri onayla otomatik
  // reddedilir. Yalnız onaylı görüşmeler dolu sayılır. Aynı mentinin AYNI mentöre aynı saat için
  // ikinci talebi ise mükerrer sayılır (409). Mentinin başka mentörlere PENDING'leri engel değil.
  const now = new Date();
  const overlapping = await prisma.meeting.findMany({
    where: {
      tenantId,
      startsAt: { lt: end },
      endsAt:   { gt: start },
      OR: [
        { mentorUserId, status: { in: MENTOR_BUSY_STATUSES }, endsAt: { gt: now } },
        { mentorUserId, mentiUserId: userId, status: MeetingStatus.PENDING, endsAt: { gt: now } },
        { mentiUserId: userId, status: { in: [MeetingStatus.SCHEDULED, MeetingStatus.IN_PROGRESS] } },
      ],
    },
    select: { startsAt: true, endsAt: true, status: true, mentorUserId: true },
  });

  const clashing = overlapping.filter((m) =>
    rangesOverlap(start.getTime(), end.getTime(), m.startsAt.getTime(), m.endsAt.getTime())
  );
  if (clashing.length > 0) {
    const ownDuplicateOnly = clashing.every(
      (m) => m.mentorUserId === mentorUserId && m.status === MeetingStatus.PENDING,
    );
    return res.status(409).json({
      error: ownDuplicateOnly
        ? 'Bu saat için bu mentöre zaten bir talebin var.'
        : 'Bu saat artık uygun değil: bu saatte onaylanmış bir görüşme var. Lütfen başka bir saat seç.',
    });
  }

  // Haftalık görüşme limiti — menti başına (create'den ÖNCE).
  const weekly = await checkWeeklyMeetingLimit(tenantId, userId, start);
  if (weekly.exceeded) {
    return res.status(409).json({ error: WEEKLY_LIMIT_MESSAGE });
  }

  // KR-19 / AJ-54: idari blok — startConversation ve POST /api/requests ile AYNI kural:
  // istek kurumu + mentörün ANA kurumu (yön bağımsız). Mentör istek kurumunda yalnız üye
  // olabilir (ana kurumu başka); ana kurumun yöneticisinin koyduğu engel de randevuyu durdurur.
  // AJ-100: engel, talep GERÇEKTEN oluşacakken (müsaitlik/çakışma/limit geçtikten sonra,
  // create'ten hemen önce) bakılır. Önceden en başta bakılıyordu → havuzu kapalı / müsaitliği
  // olmayan mentör için engelli çift 403, engelsiz çift 409 alıyor ve menti, başka kurumdaki
  // engelin varlığını bu farktan öğrenebiliyordu (konuşma/istek uçları bu durumda engeli
  // "hedef yok" yanıtının arkasına saklıyor — AJ-103). Bu uçta paylaşım kapısının karşılığı
  // müsaitlik kontrolüdür: bloklar istek kurumunda aranır, mentör bu kurumda müsaitlik
  // girmemişse (havuz kapalı/üye değil) talep 409 ile durur — engelli ve engelsiz çift aynı yanıtı alır.
  // resolveCrossTenantTarget burada BİLİNÇLİ kullanılmaz: mentör istek kurumunun üyesi olup ana
  // kurumunun havuzu kapalı olabilir (AJ-54 senaryosu) — o kapı bu meşru randevuyu kırardı.
  // Varsayım "istek kurumu = mentinin ana kurumu" bu uçta SORGUYLA sabit değil: requireTenant
  // yalnız istek kurumunda aktif ÜYELİK arar, mentinin ana kurumu başka olabilir. Konuşma/istek
  // uçları menti'yi `tenantId: istek kurumu` ile bulduğu için orada varsayım zaten zorlanır; burada
  // mentinin ana kurumu da okunur → engel, sendMessage gibi üç kurumda (istek + iki ana kurum) aranır.
  // Ana kurum okumaları kurum filtresinin (db.ts RLS eklentisi) BİLİNÇLİ dışında: findUnique
  // filtrelenmez ve amaç tam olarak istek kurumu DIŞINDAKİ kurumları bulmaktır. Yalnız tenantId
  // seçilir — başka alan dönmez/sızmaz. Varlık ifşası yok, jenerik hata.
  const [mentorHome, mentiHome] = await Promise.all([
    // eslint-disable-next-line no-restricted-syntax -- mentörün ana kurumu bilinçli olarak istek kurumu dışında aranır (AJ-54 idari blok); yalnız tenantId seçilir
    prisma.user.findUnique({ where: { id: mentorUserId }, select: { tenantId: true } }),
    // eslint-disable-next-line no-restricted-syntax -- mentinin ana kurumu istek kurumundan farklı olabilir (AJ-100 idari blok); yalnız tenantId seçilir
    prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true } }),
  ]);
  if (await isPairBlockedInTenants([tenantId, mentorHome?.tenantId, mentiHome?.tenantId], userId, mentorUserId)) {
    return res.status(403).json({ error: 'ISLEM_YAPILAMIYOR', message: 'Bu işlem şu anda gerçekleştirilemiyor.' });
  }

  // Toplantı PENDING oluşturulur — mentor onayı beklenir
  const meeting = await prisma.meeting.create({
    data: {
      tenantId,
      matchId:        matchId ?? null,
      mentorUserId,
      mentiUserId:    userId,
      format,
      // K-15: eskiden bu alan hiç set edilmiyordu, şema varsayılanı (60) her zaman yazılıyordu
      // — 30/45/90dk'lık görüşmeler bile "60dk" görünüyordu (mentorMetrics/adminSettings
      // toplamlarını saptırıyordu). Artık blokla eşleşen gerçek süre yazılır.
      durationMin:    requestedDurationMin,
      status:         MeetingStatus.PENDING,
      startsAt:       start,
      endsAt:         end,
      requestMessage,
      // KARAR-7 (A): ONLINE görüşmede link bilgisi mentör onayında girilir, talep anında boş.
      locationUrl:    null,
      locationText:   format === MeetingFormat.IN_PERSON ? (locationText ?? null) : null,
      phoneNumber:    format === MeetingFormat.PHONE     ? (phoneNumber  ?? null) : null,
    },
  });

  // Mentöre bildirim kaydı. DİKKAT: notificationService bugün stub'dır (yalnız log yazar) —
  // gerçek bir uygulama-içi/push bildirimi GİTMEZ. Mentör yeni talebi (1) aşağıdaki e-postadan,
  // (2) üst çubuktaki bekleyen talep sayacından (GET /api/meetings/summary, PILOT-E) öğrenir.
  const { notifyMeetingRequestReceived } = await import('../services/notificationService.js');
  void notifyMeetingRequestReceived(mentorUserId, tenantId);

  // P-10: mentöre e-posta bildirimi — createMeeting (admin yolu) ile aynı desen.
  // SMTP kapalıysa sessizce loglanır (fire-and-forget, ana akışı bloklamaz).
  const [mentorUser, mentiUser] = await Promise.all([
    prisma.user.findFirst({
      where:  { id: mentorUserId, tenantId },
      select: USER_CONTACT_SELECT,
    }),
    prisma.user.findFirst({
      where:  { id: userId, tenantId },
      select: { fullName: true },
    }),
  ]);
  if (mentorUser?.email) {
    sendMeetingRequestEmail({
      toEmail:     mentorUser.email,
      mentorName:  mentorUser.fullName,
      mentiName:   mentiUser?.fullName ?? 'Bir menti',
      scheduledAt: meeting.startsAt,
    }).catch((err: unknown) =>
      logger.warn('EMAIL', 'Toplantı talebi bildirimi gönderilemedi', {
        message: err instanceof Error ? err.message : String(err),
      })
    );
  }

  return res.status(201).json({ meeting, awaitingMentorApproval: true });
}

// KARAR-7 (A): online görüşmenin toplantı linkini mentör, onay anında girer (menti değil).
const ApproveMeetingSchema = z.object({
  locationUrl: z.string().max(2048).refine(isHttpUrl, { message: 'Görüşme bağlantısı http:// ya da https:// ile başlayan geçerli bir adres olmalı.' }).optional(),
});

// 4-a) approveMeetingByMentor — Mentor gelen görüşme talebini onaylar
export async function approveMeetingByMentor(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const meetingId = req.params['meetingId'] as string;

  const parsedBody = validateRequest(ApproveMeetingSchema, req.body ?? {}, res);
  if (!parsedBody.success) return parsedBody.response;
  const { locationUrl } = parsedBody.data;

  // KR-17: onay anında çakışma YENİDEN kontrol edilir — bekleyen (PENDING) talepler randevu
  // alırken çakışma sayılmıyor; aynı saate gelen iki talep ikisi de onaylanabiliyordu.
  // Kontrol + güncelleme tek Serializable işlemde: eşzamanlı iki onaydan yalnız biri geçer.
  type ApproveOutcome =
    | { kind: 'not_found' }
    | { kind: 'counterpart_unavailable' }
    | { kind: 'missing_link' }
    | { kind: 'expired' }
    | { kind: 'conflict' }
    | { kind: 'weekly_limit' }
    | {
        kind: 'ok';
        updated: Awaited<ReturnType<typeof prisma.meeting.update>>;
        mentiUserId: string;
        autoDeclined: { mentiUserId: string; startsAt: Date }[];
      };
  let outcome: ApproveOutcome;
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const meeting = await tx.meeting.findFirst({
        where: { id: meetingId, tenantId, mentorUserId: userId, status: MeetingStatus.PENDING },
        select: {
          id: true, mentiUserId: true, startsAt: true, endsAt: true, format: true,
          menti:  { select: { isActive: true, tenantId: true } },
          mentor: { select: { tenantId: true } },
        },
      });
      if (!meeting) return { kind: 'not_found' as const };

      // Talep açıldıktan sonra menti askıya alınmış ya da çift engellenmiş olabilir. Randevu alma
      // (bookMeeting) bunları kontrol ediyordu, onay etmiyordu.
      if (!meeting.menti.isActive || await isPairBlockedInTenants(
        [tenantId, meeting.menti.tenantId, meeting.mentor.tenantId], userId, meeting.mentiUserId,
      )) {
        return { kind: 'counterpart_unavailable' as const };
      }

      // KARAR-7 (A): ONLINE görüşme linksiz onaylanamaz — mentör bu adımda girmek zorunda.
      if (meeting.format === MeetingFormat.ONLINE && !locationUrl) {
        return { kind: 'missing_link' as const };
      }

      // PILOT-B: saati geçmiş talep onaylanamaz — aksi halde geçmişe "onaylı" görüşme yazılıyor,
      // cron onu hemen COMPLETED yapıyor ve hiç olmamış görüşme için değerlendirme isteniyordu.
      if (meeting.startsAt.getTime() <= Date.now()) {
        return { kind: 'expired' as const };
      }

      const clash = await tx.meeting.findFirst({
        where: {
          tenantId,
          id:     { not: meeting.id },
          status: { in: [MeetingStatus.SCHEDULED, MeetingStatus.IN_PROGRESS] },
          OR: [{ mentorUserId: userId }, { mentiUserId: meeting.mentiUserId }],
          startsAt: { lt: meeting.endsAt },
          endsAt:   { gt: meeting.startsAt },
        },
        select: { id: true },
      });
      if (clash) return { kind: 'conflict' as const };

      // KARAR-56 → B: haftalık sınır onay anında — mentinin bu haftaki ONAYLI görüşmeleri dolduysa
      // bu talep onaylanamaz (talep beklemede kalır; menti başka haftaya yeni talep açabilir).
      const weekly = await checkWeeklyMeetingLimit(tenantId, meeting.mentiUserId, meeting.startsAt, {
        db: tx, excludeMeetingId: meeting.id,
      });
      if (weekly.exceeded) return { kind: 'weekly_limit' as const };

      const updated = await tx.meeting.update({
        where: { id: meeting.id },
        data:  {
          status: MeetingStatus.SCHEDULED,
          ...(meeting.format === MeetingFormat.ONLINE ? { locationUrl } : {}),
        },
      });
      // COKLU (PO 2026-12-20): aynı saate gelen diğer bekleyen talepler otomatik reddedilir —
      // aynı işlemde, böylece mentör ikinciyi onaylayamaz ve menti beklemede kalmaz.
      const rivals = await tx.meeting.findMany({
        where: {
          tenantId,
          mentorUserId: userId,
          id:       { not: meeting.id },
          status:   MeetingStatus.PENDING,
          startsAt: { lt: meeting.endsAt },
          endsAt:   { gt: meeting.startsAt },
        },
        select: { id: true, mentiUserId: true, startsAt: true },
      });
      if (rivals.length > 0) {
        await tx.meeting.updateMany({
          where: { id: { in: rivals.map((r) => r.id) }, tenantId, status: MeetingStatus.PENDING },
          data:  { status: MeetingStatus.CANCELLED, notes: AUTO_DECLINED_NOTE },
        });
      }
      // Aynı mentinin AYNI saatte BAŞKA mentörlere açtığı bekleyen talepler de düşer: menti farklı
      // mentörlere aynı saat için talep açabilir (bookMeeting), biri onaylanınca diğerleri anlamsızdır.
      // Düşürülmezse öteki mentör onaylamaya çalışınca 409 alır ve talep saati geçene kadar asılı kalır.
      // Menti kendi seçimiyle kesinleştirdiği için ona ret bildirimi GİTMEZ.
      await tx.meeting.updateMany({
        where: {
          tenantId,
          mentiUserId:  meeting.mentiUserId,
          mentorUserId: { not: userId },
          id:       { not: meeting.id },
          status:   MeetingStatus.PENDING,
          startsAt: { lt: meeting.endsAt },
          endsAt:   { gt: meeting.startsAt },
        },
        data: { status: MeetingStatus.CANCELLED, notes: MENTI_BOOKED_ELSEWHERE_NOTE },
      });
      return {
        kind: 'ok' as const, updated, mentiUserId: meeting.mentiUserId,
        autoDeclined: rivals.map((r) => ({ mentiUserId: r.mentiUserId, startsAt: r.startsAt })),
      };
    }, { isolationLevel: 'Serializable' });
  } catch (err) {
    // Eşzamanlı onay → Postgres serileştirme hatası (Prisma P2034): diğeri kazandı, çakışma say.
    if ((err as { code?: string }).code === 'P2034') outcome = { kind: 'conflict' };
    else throw err;
  }

  if (outcome.kind === 'not_found') {
    return res.status(404).json({ error: 'Bekleyen görüşme bulunamadı veya yetkin yok.' });
  }
  if (outcome.kind === 'counterpart_unavailable') {
    return res.status(409).json({
      error:   'ISLEM_YAPILAMIYOR',
      message: 'Bu talep şu anda onaylanamıyor. Ayrıntı için kurum yöneticinize danışabilirsiniz.',
    });
  }
  if (outcome.kind === 'missing_link') {
    return sendValidationError(res, 'Online görüşmeyi onaylamak için görüşme bağlantısı girmelisin.');
  }
  if (outcome.kind === 'expired') {
    return res.status(409).json({
      error:   'TALEP_SURESI_GECTI',
      message: 'Bu talebin görüşme saati geçtiği için artık onaylanamaz.',
    });
  }
  if (outcome.kind === 'conflict') {
    return res.status(409).json({ error: 'Bu saatte sizin ya da mentinin onaylanmış başka bir görüşmesi var.' });
  }
  if (outcome.kind === 'weekly_limit') {
    return res.status(409).json({
      error: 'Mentinin bu hafta için onaylı görüşme sınırı dolu. Talebi başka bir haftaya almasını isteyebilirsin.',
    });
  }
  let { updated } = outcome;
  const meeting = { mentiUserId: outcome.mentiUserId };

  // S-08: ilk onaylanan görüşmede çiftin eşleşme (Match) kaydı açılır, görüşme ona bağlanır.
  // Serileştirilebilir işlemin DIŞINDA: onay zaten kesinleşti; eşleşme yazımı başarısız olsa da
  // onay düşmez (log + devam) — kaçan çift geriye dönük doldurma betiğiyle tamamlanır.
  const matchResult = await ensureMatchForMeetingPairSafe({ tenantId, mentorUserId: userId, mentiUserId: meeting.mentiUserId });
  if (matchResult && matchResult.kind !== 'other_tenant' && !updated.matchId) {
    updated = { ...updated, matchId: matchResult.matchId };
  }

  // Mentiye onay bildirimi (stub — yalnız log). PILOT-E: eskiden yanlışlıkla "profiliniz
  // onaylandı" (görünürlük) mesajı çağrılıyordu; artık görüşme onayı mesajı.
  const { notifyMeetingRequestApproved } = await import('../services/notificationService.js');
  void notifyMeetingRequestApproved(meeting.mentiUserId, tenantId);

  // PILOT-B: canlı onay yolu (mentör paneli) mentiye e-posta GÖNDERMİYORDU — onay maili yalnız
  // arayüzü olmayan PATCH /:id yolundaydı; menti onaylandığını hiçbir yerden öğrenemiyordu.
  // Ret yoluyla simetrik: yanıtı bekletmez, SMTP kapalı/başarısızsa onay yine tamamlanır.
  void notifyMeetingApproved(tenantId, userId, meeting.mentiUserId, updated.startsAt);

  // COKLU: otomatik reddedilen mentilere "saat doldu" bildirimi + e-postası (non-fatal).
  if (outcome.autoDeclined.length > 0) {
    const { notifyMeetingSlotTaken } = await import('../services/notificationService.js');
    for (const d of outcome.autoDeclined) {
      void notifyMeetingSlotTaken(d.mentiUserId, tenantId);
      void notifyAutoDeclined(tenantId, d.mentiUserId, d.startsAt);
    }
  }

  return res.json({ meeting: updated, autoDeclinedCount: outcome.autoDeclined.length });
}

/** COKLU: otomatik ret e-postası — neden saatin dolması, mentörün reddi değil; non-fatal, PII loglanmaz. */
async function notifyAutoDeclined(tenantId: string, mentiUserId: string, startsAt: Date): Promise<void> {
  try {
    const menti = await prisma.user.findFirst({ where: { id: mentiUserId, tenantId }, select: USER_CONTACT_SELECT });
    if (!menti?.email) return;
    await sendMeetingSlotTakenEmail({ toEmail: menti.email, mentiName: menti.fullName, scheduledAt: startsAt });
  } catch (err) {
    logger.warn('EMAIL', 'Otomatik ret bildirimi gönderilemedi', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/** PILOT-B: onay e-postası — non-fatal, PII loglanmaz. */
async function notifyMeetingApproved(
  tenantId: string, mentorUserId: string, mentiUserId: string, startsAt: Date,
): Promise<void> {
  try {
    const [mentor, menti] = await Promise.all([
      prisma.user.findFirst({ where: { id: mentorUserId, tenantId }, select: USER_CONTACT_SELECT }),
      prisma.user.findFirst({ where: { id: mentiUserId,  tenantId }, select: USER_CONTACT_SELECT }),
    ]);
    if (!menti?.email) return;
    await sendMeetingApprovalEmail({
      toEmail:     menti.email,
      mentiName:   menti.fullName,
      mentorName:  mentor?.fullName ?? 'Mentörünüz',
      scheduledAt: startsAt,
    });
  } catch (err) {
    logger.warn('EMAIL', 'Onay bildirimi gönderilemedi', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

// AJ-12: mentörün ret gerekçesi — approveMeetingByMentor (:626 ApproveMeetingSchema) ile aynı
// desen. Gövdesiz istekte (req.body undefined — Content-Type eksik/boş POST) eski kod
// `req.body as { reason?: string }` ile doğrudan destructure ediyordu → TypeError → 500.
// `validateRequest(RejectMeetingSchema, req.body ?? {}, res)` komşu uçla simetrik: 500 yerine
// ya 400 (reason 500 karakteri aşarsa) ya da başarılı ret (reason yoksa, MarkNotHappenedSchema'daki
// gibi opsiyonel).
const RejectMeetingSchema = z.object({
  reason: z.string().max(500).optional(),
});

// 4-b) rejectMeetingByMentor — Mentor görüşme talebini reddeder
export async function rejectMeetingByMentor(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const meetingId = req.params['meetingId'] as string;

  const parsedBody = validateRequest(RejectMeetingSchema, req.body ?? {}, res);
  if (!parsedBody.success) return parsedBody.response;
  const { reason } = parsedBody.data;

  const meeting = await prisma.meeting.findFirst({
    where: { id: meetingId, tenantId, mentorUserId: userId, status: MeetingStatus.PENDING },
    select: {
      id: true, mentiUserId: true, startsAt: true,
      menti: { select: USER_CONTACT_SELECT },
    },
  });
  if (!meeting) {
    return res.status(404).json({ error: 'Bekleyen görüşme bulunamadı veya yetkin yok.' });
  }

  const updated = await prisma.meeting.update({
    where: { id: meetingId },
    data:  { status: MeetingStatus.CANCELLED, notes: reason ?? null },
  });

  // P-05 / KARAR-22 (B): onay yoluyla simetri — reddedilen menti sessiz kalmasın.
  // Jenerik nazik metin; mentörün gerekçesi (reason) e-postaya/bildirime KONMAZ.
  // Yanıtı bekletmez, başarısızlık reddi bozmaz; log PII'siz.
  const { notifyMeetingRequestDeclined } = await import('../services/notificationService.js');
  void notifyMeetingRequestDeclined(meeting.mentiUserId, tenantId);
  void sendMeetingRejectedEmail({
    toEmail:     meeting.menti.email,
    mentiName:   meeting.menti.fullName,
    scheduledAt: meeting.startsAt,
  }).catch((err: unknown) =>
    logger.warn('EMAIL', 'Ret bildirimi gönderilemedi', {
      message: err instanceof Error ? err.message : String(err),
    })
  );

  return res.json({ meeting: updated });
}

// PILOT-B: taraflardan biri (mentör ya da menti) bekleyen ya da onaylı görüşmeyi iptal eder.
// Gerekçe opsiyonel; e-postaya KONMAZ (KARAR-22 B ilkesi), `notes` alanına yazılır — `notes`
// menti'ye listMeetings'te zaten dönmez (yalnız mentör + ADMIN görür).
const CANCEL_REASON_MAX = 300;
const CancelMeetingSchema = z.object({
  reason: z.string().trim().max(CANCEL_REASON_MAX, `İptal gerekçesi en fazla ${CANCEL_REASON_MAX} karakter olabilir.`).optional(),
});

/** İptal edilebilir statüler: onay bekleyen talep (menti geri çeker) ve onaylı görüşme. */
const CANCELLABLE_STATUSES: MeetingStatus[] = [MeetingStatus.PENDING, MeetingStatus.SCHEDULED];

// 4-b2) cancelMeeting — POST /api/meetings/:meetingId/cancel
//
// Yetki (IDOR): kimlik oturumdan; görüşme `tenantId` + taraf (mentorUserId|mentiUserId) ile aranır
// — komşu approve/reject uçlarıyla aynı desen, yabancı görüşme varlığı sızdırmadan 404.
// Kurallar: yalnız PENDING/SCHEDULED ve başlangıcı gelecekte olan görüşme (409); zaten
// CANCELLED ise idempotent 200 (durum/e-posta tekrarlanmaz). Slot ayrıca "serbest bırakılmaz":
// müsaitlik bloklardan türetilir, çakışma CANCELLED'a bakmaz (PENDING/SCHEDULED/IN_PROGRESS) →
// iptal edilen görüşmenin saati kendiliğinden yeniden alınabilir olur. Görüşme değişiklikleri için ayrı bir
// denetim kaydı (audit) tutulmuyor (approve/reject de tutmuyor) — `notes` + updatedAt iz bırakır.
export async function cancelMeeting(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const meetingId = req.params['meetingId'] as string;
  const parsed = validateRequest(CancelMeetingSchema, req.body ?? {}, res);
  if (!parsed.success) return parsed.response;
  const reason = parsed.data.reason || undefined;

  const meeting = await prisma.meeting.findFirst({
    where:  { id: meetingId, tenantId, OR: [{ mentorUserId: userId }, { mentiUserId: userId }] },
    select: { id: true, status: true, startsAt: true, mentorUserId: true, mentiUserId: true },
  });
  if (!meeting) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Görüşme bulunamadı veya yetkin yok.' });
  }
  if (meeting.status === MeetingStatus.CANCELLED) {
    return res.json({ meeting, alreadyCancelled: true });
  }
  if (!CANCELLABLE_STATUSES.includes(meeting.status)) {
    return res.status(409).json({ error: 'IPTAL_EDILEMEZ', message: 'Bu görüşme artık iptal edilemez.' });
  }
  if (meeting.startsAt.getTime() <= Date.now()) {
    return res.status(409).json({ error: 'IPTAL_EDILEMEZ', message: 'Başlangıç saati geçmiş bir görüşme iptal edilemez.' });
  }

  const cancelledByMentor = meeting.mentorUserId === userId;
  const roleLabel = cancelledByMentor ? 'mentör' : 'menti';
  const note = buildCancelNote(roleLabel, reason);

  // Eşzamanlı onay/iptal yarışında durumu koşullu güncelle: arada statü değiştiyse dokunma.
  const { count } = await prisma.meeting.updateMany({
    where: {
      id: meeting.id, tenantId,
      status:   { in: CANCELLABLE_STATUSES },
      startsAt: { gt: new Date() },
    },
    data: { status: MeetingStatus.CANCELLED, notes: note },
  });
  if (count === 0) {
    return res.status(409).json({ error: 'IPTAL_EDILEMEZ', message: 'Görüşmenin durumu değişti, lütfen sayfayı yenileyin.' });
  }

  const updated = await prisma.meeting.findFirst({
    where:  { id: meeting.id, tenantId },
    select: { id: true, status: true, startsAt: true, endsAt: true, mentorUserId: true, mentiUserId: true },
  });

  // TT-04: iptal edilen, çiftin son sayılan görüşmesiyse eşleşme kapanır (non-fatal).
  await syncMatchStatusForPairSafe({ tenantId, mentorUserId: meeting.mentorUserId, mentiUserId: meeting.mentiUserId });

  void notifyMeetingCancelled(
    tenantId,
    userId,
    cancelledByMentor ? meeting.mentiUserId : meeting.mentorUserId,
    meeting.startsAt,
  );

  return res.json({ meeting: updated });
}

/** PILOT-B: iptal e-postası karşı tarafa — non-fatal, PII loglanmaz. */
async function notifyMeetingCancelled(
  tenantId: string, cancellerId: string, recipientId: string, startsAt: Date,
): Promise<void> {
  try {
    const [canceller, recipient] = await Promise.all([
      prisma.user.findFirst({ where: { id: cancellerId, tenantId }, select: USER_CONTACT_SELECT }),
      prisma.user.findFirst({ where: { id: recipientId, tenantId }, select: USER_CONTACT_SELECT }),
    ]);
    if (!recipient?.email) return;
    await sendMeetingCancelledEmail({
      toEmail:         recipient.email,
      recipientName:   recipient.fullName,
      cancelledByName: canceller?.fullName ?? 'Görüşme tarafı',
      scheduledAt:     startsAt,
    });
  } catch (err) {
    logger.warn('EMAIL', 'İptal bildirimi gönderilemedi', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

const MarkNotHappenedSchema = z.object({
  reason: z.string().max(500).optional(),
});

// 4-c) markMeetingNotHappened — Mentör, otomatik-tamamlanmış bir toplantıyı düzeltir (U-01).
//
// KARAR-80/M11: bitiş saati geçen SCHEDULED toplantılar cron ile otomatik COMPLETED olur
// (cronScheduler.ts runAutoCompleteMeetingsCron). Otomasyon yanılabilir (ör. toplantı aslında
// hiç olmadı) — mentör bunu "gerçekleşmedi" diyerek düzeltebilir. CANCELLED'a döner: yeni bir
// NO_SHOW enum değeri gerekmiyor, CANCELLED zaten check-in/feedback akışını kapatıyor (ikisi de
// yalnız COMPLETED'ta açılır).
//
// Yetki (IDOR): approveMeetingByMentor/rejectMeetingByMentor ile AYNI desen — yalnızca
// görüşmenin kendi mentörü (ADMIN değil, PO kararı: "yalnızca meeting'in mentörü").
export async function markMeetingNotHappened(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const meetingId = req.params['meetingId'] as string;
  const parsed = validateRequest(MarkNotHappenedSchema, req.body ?? {}, res);
  if (!parsed.success) return parsed.response;

  const meeting = await prisma.meeting.findFirst({
    where:  { id: meetingId, tenantId, mentorUserId: userId, status: MeetingStatus.COMPLETED },
    select: { id: true, mentiUserId: true, _count: { select: { checkIns: true } } },
  });
  if (!meeting) {
    return res.status(404).json({
      error:   'NOT_FOUND',
      message: 'Tamamlanmış görüşme bulunamadı veya yetkin yok.',
    });
  }
  // TT-02: taraflardan biri değerlendirdiyse (check-in) görüşme yapılmış sayılır — komşu
  // reportMeetingNotHeld ile AYNI kural. Aksi halde mentinin "yapıldı" beyanı yetim kalıyordu.
  if (meeting._count.checkIns > 0) {
    return res.status(409).json({ error: 'ZATEN_DEGERLENDIRILDI', message: 'Bu görüşme değerlendirildiği için yapıldı sayılıyor.' });
  }

  // Eşzamanlı check-in yarışı: koşullu güncelle — arada değerlendirme geldiyse dokunma.
  const { count } = await prisma.meeting.updateMany({
    where: { id: meeting.id, tenantId, status: MeetingStatus.COMPLETED, checkIns: { none: {} } },
    data:  { status: MeetingStatus.CANCELLED, notes: parsed.data.reason ?? 'Mentör tarafından "gerçekleşmedi" olarak işaretlendi.' },
  });
  if (count === 0) {
    return res.status(409).json({ error: 'DURUM_DEGISTI', message: 'Görüşmenin durumu değişti, lütfen sayfayı yenileyin.' });
  }
  await syncMatchStatusForPairSafe({ tenantId, mentorUserId: userId, mentiUserId: meeting.mentiUserId });

  const updated = await prisma.meeting.findFirst({ where: { id: meeting.id, tenantId } });
  return res.json({ meeting: updated });
}

// 4-d) reportMeetingNotHeld — "Görüşme yapıldı mı?" sorusuna "Hayır, yapılmadı" (PO 2026-12-21).
//
// markMeetingNotHappened'ın (yalnız mentör, gerekçe metni) TARAF-GENEL ikizi: görüşmenin
// iki tarafı da bildirebilir — ama yalnız henüz KİMSE değerlendirmediyse (biri değerlendirdiyse
// görüşme teyitli yapılmıştır → 409) ve bitişten sonra NOT_HELD_REPORT_WINDOW_DAYS gün içinde.
// Serbest metin alınmaz; sabit NOT_HELD_NOTE yazılır (menti için ret gerekçesi gibi gizli metin yok).
// Yetki deseni cancelMeeting ile AYNI: kimlik oturumdan, kayıt { id, tenantId, taraf } ile aranır →
// başka kurumun ya da tarafı olmadığın görüşme 404. İdempotent: zaten "yapılmadı" ise 200.
export async function reportMeetingNotHeld(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const meetingId = req.params['meetingId'] as string;
  const meeting = await prisma.meeting.findFirst({
    where:  { id: meetingId, tenantId, OR: [{ mentorUserId: userId }, { mentiUserId: userId }] },
    select: {
      id: true, status: true, notes: true, endsAt: true, updatedAt: true, mentorUserId: true, mentiUserId: true,
      _count: { select: { checkIns: true } },
    },
  });
  if (!meeting) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Görüşme bulunamadı veya yetkin yok.' });
  }
  if (meeting.status === MeetingStatus.CANCELLED && classifyCancellation(meeting) === 'not_happened') {
    return res.json({ meeting: { id: meeting.id, status: meeting.status }, alreadyReported: true });
  }
  if (meeting.status !== MeetingStatus.COMPLETED) {
    return res.status(409).json({ error: 'DURUM_UYGUN_DEGIL', message: 'Yalnız saati geçmiş görüşmeler için bildirilebilir.' });
  }
  if (meeting._count.checkIns > 0) {
    return res.status(409).json({ error: 'ZATEN_DEGERLENDIRILDI', message: 'Bu görüşme değerlendirildiği için yapıldı sayılıyor.' });
  }
  const windowStart = new Date(Date.now() - NOT_HELD_REPORT_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  if (meeting.endsAt < windowStart) {
    return res.status(409).json({ error: 'SURE_DOLDU', message: `Bildirim süresi doldu (${NOT_HELD_REPORT_WINDOW_DAYS} gün).` });
  }

  // Eşzamanlı check-in yarışı: koşullu güncelle — arada değerlendirme geldiyse dokunma.
  const { count } = await prisma.meeting.updateMany({
    where: { id: meeting.id, tenantId, status: MeetingStatus.COMPLETED, checkIns: { none: {} } },
    data:  { status: MeetingStatus.CANCELLED, notes: NOT_HELD_NOTE },
  });
  if (count === 0) {
    return res.status(409).json({ error: 'DURUM_DEGISTI', message: 'Görüşmenin durumu değişti, lütfen sayfayı yenileyin.' });
  }
  void logger.info('AUDIT', 'Görüşme yapılmadı olarak bildirildi', { meetingId: meeting.id, userId, tenantId });
  await syncMatchStatusForPairSafe({ tenantId, mentorUserId: meeting.mentorUserId, mentiUserId: meeting.mentiUserId });

  return res.json({ meeting: { id: meeting.id, status: MeetingStatus.CANCELLED } });
}

// 4) getActiveMeetings — Kullanıcının aktif + yakın geçmiş görüşmeleri
export async function getActiveMeetings(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const since = new Date(Date.now() - 2 * 60 * 60 * 1000); // son 2 saat

  const meetings = await prisma.meeting.findMany({
    where: {
      tenantId,
      OR: [{ mentorUserId: userId }, { mentiUserId: userId }],
      status:  { in: [MeetingStatus.SCHEDULED, MeetingStatus.IN_PROGRESS, MeetingStatus.COMPLETED] },
      endsAt:  { gte: since },
    },
    orderBy: { startsAt: 'asc' },
    include: {
      match: {
        include: {
          mentor: { include: { user: { select: { fullName: true } } } },
          menti:  { include: { user: { select: { fullName: true } } } },
        },
      },
    },
  });

  const payload = meetings.map((m) => ({
    id:              m.id,
    matchId:         m.matchId,
    mentorUserId:    m.mentorUserId,
    mentiUserId:     m.mentiUserId,
    mentorName:      m.match?.mentor.user.fullName ?? undefined,
    mentiName:       m.match?.menti.user.fullName  ?? undefined,
    format:          m.format,
    status:          m.status,
    startsAt:        m.startsAt.toISOString(),
    endsAt:          m.endsAt.toISOString(),
    feedbackPrompted: m.feedbackPrompted,
  }));

  return res.status(200).json({ meetings: payload });
}

// 5) markFeedbackPrompted — Feedback kartı gösterilince tekrar tetiklemeyi önler
export async function markFeedbackPrompted(req: RequestWithTenant, res: Response) {
  const ctx = getCtx(req);
  if (!ctx) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });
  const { userId, tenantId } = ctx;

  const meetingId = req.params['meetingId'] as string;
  if (!meetingId) return sendValidationError(res, 'meetingId gerekli.');

  const meeting = await prisma.meeting.findFirst({
    where: {
      id: meetingId,
      tenantId,
      OR: [{ mentorUserId: userId }, { mentiUserId: userId }],
    },
  });
  if (!meeting) return res.status(404).json({ error: 'Görüşme bulunamadı.' });

  // updateMany: tenantId filtresi ile — update tekil PK'dan daha güvenli
  await prisma.meeting.updateMany({
    where: { id: meetingId, tenantId },
    data:  { feedbackPrompted: true },
  });

  return res.status(200).json({ success: true });
}
