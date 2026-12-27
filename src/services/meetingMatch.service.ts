/**
 * S-08 — görüşmeden eşleşme (Match) kaydı.
 *
 * Neden var: canlı akışta menti takvimden randevu alır, mentör onaylar, görüşme yapılır — ama
 * `Match` tablosuna yazan hiçbir yol yoktu (`createMatchIfEligible` çağıransızdı). Sonuç: yönetici
 * "Eşleşmeler" sayfası boş, KPI "Aktif Eşleşme 0", az önce görüşen menti "Mentörsüz" sayılıyordu.
 * Ürün kuralı (PO, S-08): bir menti ile mentör arasındaki İLK onaylanan görüşmede eşleşme oluşur.
 *
 * Kullananlar: `approveMeetingByMentor` + `updateMeetingStatus` (meetingController) ve tek seferlik
 * geriye dönük doldurma betiği `scripts/backfill-matches-from-meetings.ts`.
 *
 * Kararlar:
 *  - UserProfile yoksa (eski kayıtlar / kayıt dışı yollar) VARSAYILAN alanlarla oluşturulur —
 *    kayıt akışının yaptığıyla aynı (`ensureUserProfile`, authController). Atlamak sayımı yanlış
 *    bırakırdı (görüşen menti yine "mentörsüz"); boş profil satırı hiçbir veriyi değiştirmez.
 *  - Skor: mentör ve menti listelerinin gösterdiği puanın AYNISI (`matching.scorePair`). Önceden ayrı
 *    bir hesap (UserProfile etiketleri + arketip tablosu) kullanılıyordu; girdilerini hiçbir ekran
 *    doldurmadığı için aynı çift listede %86, yönetici ekranında %63 görünüyordu. Puan, eşleşme
 *    açıldığı andaki değerdir; eski kayıtlar değiştirilmez.
 *  - Var olan eşleşmenin DURUMU yalnız şu durumda değişir: TT-04 ile sistemin kendisinin kapattığı
 *    (DISSOLVED) eşleşme, çiftin yeni bir görüşmesi onaylanınca yeniden ACTIVE olur. Erken bitmiş
 *    (EARLY_EXIT — geri bildirim akışı) ya da COMPLETED eşleşme yeniden AÇILMAZ; o karar başka akışa ait.
 *  - TT-04 kapanış: çiftin sayılan (onaylı/planlı/sürüyor/yapılmış) hiç görüşmesi kalmadıysa —
 *    hepsi iptal, ret ya da "yapılmadı" — eşleşme DISSOLVED olur (`syncMatchStatusForPair`).
 *    Taraflardan biri hesabını kapatınca eşleşmeleri DISSOLVED olur (`dissolveMatchesForProfileTx`).
 *    DISSOLVED seçildi çünkü bu enum değerini yazan başka akış yok: "sistem kapattı" anlamı tek
 *    başına okunabilir ve yeniden açma yalnız bunu hedefler (şema değişikliği gerekmedi).
 *  - `Match` benzersizliği (mentorId, mentiId) kurumdan bağımsızdır. Aynı çiftin BAŞKA kurumda
 *    eşleşmesi varsa bu kurumda kayıt açılamaz; o kayda görüşme de BAĞLANMAZ (kurumlar arası skor
 *    sızıntısı olmasın) → `other_tenant` döner, çağıran yalnız loglar.
 */
import { Prisma, type MatchStatus, type MeetingStatus, type UserProfile } from '@prisma/client';
import { prisma } from '../db.js';
import { logger } from './logger.js';
import { getScoringWeightsSafe, MATCH_SCORE_INPUT_SELECT, personalityKnownFor, scorePair } from './matching.js';
import { compatibilityReason, type ScoreBreakdown } from './scoring.js';
import { NEUTRAL_SCORE } from './scoring.config.js';
import { config } from '../config.js';
import { parseBigFiveProfile } from './bigFiveProfileService.js';
import { classifyArchetype } from './archetypeClassifier.js';

/** Arketip hesaplanmamış tarafın Match satırına yazılan değer (kolon NOT NULL). FE "Belirlenmedi" gösterir. */
export const UNKNOWN_ARCHETYPE = 'UNKNOWN';

/** "Onaylanmış" sayılan görüşme durumları — eşleşme bunlardan doğar, yalnız bunlar bağlanır. */
export const MATCH_FORMING_MEETING_STATUSES: MeetingStatus[] = ['APPROVED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED'];

export type EnsureMatchResult =
  | { kind: 'created' | 'existing'; matchId: string; linkedMeetings: number }
  | { kind: 'other_tenant' };

export interface MeetingPair {
  tenantId: string;
  mentorUserId: string;
  mentiUserId: string;
}

interface MatchScores {
  predictedScore: number;
  sectorScore: number;
  characterScore: number;
  mentorArchetype: string;
  mentiArchetype: string;
}

/** Kayıt akışıyla aynı: profil yoksa varsayılan alanlarla oluştur, varsa dokunma. */
function ensureProfile(userId: string): Promise<UserProfile> {
  return prisma.userProfile.upsert({ where: { userId }, create: { userId }, update: {} });
}

async function computeScores(tenantId: string, mentor: UserProfile, menti: UserProfile): Promise<MatchScores> {
  const [breakdowns, mentorArchetype, mentiArchetype] = await Promise.all([
    scoreMentisForMentor(tenantId, mentor.userId, [menti.userId]),
    resolveArchetype(mentor, 'MENTOR'),
    resolveArchetype(menti, 'MENTI'),
  ]);
  const breakdown = breakdowns.get(menti.userId);
  return {
    // Kişi okunamazsa (hesap arada silindi) eşleşme yine yazılır; puan nötr kalır.
    predictedScore:  breakdown?.totalScore  ?? NEUTRAL_SCORE,
    sectorScore:     breakdown?.sectorScore ?? NEUTRAL_SCORE,
    characterScore:  breakdown?.discScore   ?? NEUTRAL_SCORE,
    mentorArchetype: mentorArchetype ?? UNKNOWN_ARCHETYPE,
    mentiArchetype:  mentiArchetype ?? UNKNOWN_ARCHETYPE,
  };
}

/**
 * Bir mentörün verilen mentilerle uyum puanı — listelerle aynı hesap (`scorePair`). Çağıran, çiftlerin
 * bu kurumdaki görüşmelerden geldiğini doğrulamış olmalıdır. Tek sorgu, N+1 yok.
 */
export async function scoreMentisForMentor(
  tenantId: string,
  mentorUserId: string,
  mentiUserIds: string[],
): Promise<Map<string, ScoreBreakdown>> {
  const [users, weights] = await Promise.all([
    prisma.user.findMany({
      where:  { id: { in: [mentorUserId, ...mentiUserIds] } },
      select: { id: true, ...MATCH_SCORE_INPUT_SELECT },
    }),
    getScoringWeightsSafe(tenantId),
  ]);
  const mentor = users.find((u) => u.id === mentorUserId);
  if (!mentor) return new Map();
  return new Map(
    users.filter((u) => u.id !== mentorUserId).map((menti) => [menti.id, scorePair(menti, mentor, weights)]),
  );
}

/**
 * Mentörün bekleyen talepleri için kartta gösterilen uyum (yüzde + gerekçe), menti kimliğiyle.
 * Eşleşme kaydı onayda açıldığı için bekleyen talepte puan kayıttan okunamaz. Hata listeyi düşürmez.
 */
export async function scorePendingRequests(
  tenantId: string,
  requests: ReadonlyArray<{ mentorUserId: string; mentiUserId: string }>,
): Promise<Map<string, { score: number; reason: string }>> {
  const mentorUserId = requests[0]?.mentorUserId;
  if (!mentorUserId) return new Map();
  try {
    const breakdowns = await scoreMentisForMentor(tenantId, mentorUserId, requests.map((r) => r.mentiUserId));
    return new Map([...breakdowns].map(([mentiId, b]) => [mentiId, {
      score:  Math.round(b.totalScore),
      reason: compatibilityReason({ ...b, personalityKnown: personalityKnownFor(b) }),
    }]));
  } catch (err) {
    void logger.warn('SYSTEM', 'Bekleyen talep uyumu hesaplanamadı', {
      tenantId, message: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  }
}

/**
 * PN-19/IC-14: Big Five açıkken ve kişinin Big Five profili varsa arketip ondan sınıflandırılır
 * (kanonik ölçüm, KARAR-58 A); yoksa saklı `UserProfile.archetype` (eski DISC türevi) kullanılır.
 * Yönetici eşleşmeler sayfası bu kodu ad olarak gösterir.
 */
async function resolveArchetype(profile: UserProfile, role: 'MENTOR' | 'MENTI'): Promise<string | null> {
  if (config.features.bigFiveTestEnabled) {
    // eslint-disable-next-line no-restricted-syntax -- çiftin kişisi: userId çağıranın doğruladığı görüşmeden gelir
    const user = await prisma.user.findUnique({ where: { id: profile.userId }, select: { bigFiveProfile: true } });
    const ocean = parseBigFiveProfile(user?.bigFiveProfile ?? null);
    if (ocean) return classifyArchetype(ocean, role).primary;
  }
  return profile.archetype;
}

function linkPairMeetings(pair: MeetingPair, matchId: string): Promise<{ count: number }> {
  return prisma.meeting.updateMany({
    where: {
      tenantId: pair.tenantId,
      mentorUserId: pair.mentorUserId,
      mentiUserId: pair.mentiUserId,
      matchId: null,
      status: { in: MATCH_FORMING_MEETING_STATUSES },
    },
    data: { matchId },
  });
}

function findMatchInTenant(tenantId: string, mentorProfileId: string, mentiProfileId: string) {
  return prisma.match.findFirst({
    where: { tenantId, mentorId: mentorProfileId, mentiId: mentiProfileId },
    select: { id: true, status: true },
  });
}

/** Sistemin kendi kapattığı eşleşme durumu (TT-04) — yalnız bu yeniden açılır. */
export const AUTO_CLOSED_MATCH_STATUS = 'DISSOLVED' as const;

/**
 * KARAR-146 (PO 2026-12-21): her görüşme kendi başına bir iştir; çift yeniden görüşmek için yeni
 * talep açar. Son görüşmenin bitişinden bu kadar gün sonra, önünde görüşme olmayan AKTİF eşleşme
 * kendiliğinden "Tamamlandı" olur. Yeni bir görüşme onaylanırsa eşleşme yeniden açılır.
 */
export const MATCH_AUTO_COMPLETE_IDLE_DAYS = 40;

/**
 * Saf: çiftin görüşme durumlarına göre eşleşmenin olması gereken durumu. `null` → dokunma.
 * EARLY_EXIT başka akışın kararıdır, hiç değişmez. COMPLETED (KARAR-146 süre dolumu) yalnız yeni
 * onaylı görüşmeyle yeniden açılır. Yeniden açma (`allowReactivate`)
 * YALNIZ onay yolunda istenir: iptal/"yapılmadı" yolları geçmişte yapılmış görüşmesi olan ama
 * taraflarından biri hesabını kapatmış (DISSOLVED) çifti yanlışlıkla yeniden açmasın.
 */
export function decideMatchStatus(
  current: MatchStatus,
  hasFormingMeeting: boolean,
  allowReactivate: boolean,
): MatchStatus | null {
  if (current === 'ACTIVE' && !hasFormingMeeting) return AUTO_CLOSED_MATCH_STATUS;
  if ((current === AUTO_CLOSED_MATCH_STATUS || current === 'COMPLETED') && hasFormingMeeting && allowReactivate) {
    return 'ACTIVE';
  }
  return null;
}

export type MatchSyncResult = 'none' | 'unchanged' | 'dissolved' | 'reactivated';

/**
 * TT-04: çiftin eşleşme durumunu görüşmelerine göre günceller (idempotent). Görüşme iptal/
 * "yapılmadı" sonrası (yalnız kapatır) ve onay sonrası (`allowReactivate`) çağrılır.
 * Eşleşme yoksa hiçbir şey açmaz (açma `ensureMatchForMeetingPair`'in işi).
 */
export async function syncMatchStatusForPair(
  pair: MeetingPair,
  opts: { allowReactivate?: boolean } = {},
): Promise<MatchSyncResult> {
  const match = await prisma.match.findFirst({
    where: {
      tenantId: pair.tenantId,
      mentor:   { userId: pair.mentorUserId },
      menti:    { userId: pair.mentiUserId },
    },
    select: { id: true, status: true },
  });
  if (!match) return 'none';

  const formingCount = await prisma.meeting.count({
    where: {
      tenantId:     pair.tenantId,
      mentorUserId: pair.mentorUserId,
      mentiUserId:  pair.mentiUserId,
      status:       { in: MATCH_FORMING_MEETING_STATUSES },
    },
  });
  const next = decideMatchStatus(match.status, formingCount > 0, opts.allowReactivate ?? false);
  if (!next) return 'unchanged';
  // Koşullu yazım: arada başka akış durumu değiştirdiyse (ör. EARLY_EXIT) üzerine yazma.
  const { count } = await prisma.match.updateMany({
    where: { id: match.id, tenantId: pair.tenantId, status: match.status },
    data:  { status: next },
  });
  if (count === 0) return 'unchanged';
  return next === 'ACTIVE' ? 'reactivated' : 'dissolved';
}

/** Görüşme akışı için: eşleşme durumu yazımı ASLA ana işlemi düşürmez — hata loglanır (PII yok). */
export async function syncMatchStatusForPairSafe(pair: MeetingPair): Promise<MatchSyncResult | null> {
  try {
    return await syncMatchStatusForPair(pair);
  } catch (err) {
    void logger.error('SYSTEM', 'Eşleşme durumu güncellenemedi', {
      tenantId: pair.tenantId,
      message:  err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * TT-04: hesabını kapatan kullanıcının (profil kimliği) AKTİF eşleşmelerini kapatır — KVKK
 * anonimleştirme işleminin içinde (`tx`) çağrılır. Kurumdan bağımsız: hesap her kurumda kapanır.
 */
export function dissolveMatchesForProfileTx(
  tx: { match: { updateMany(args: Prisma.MatchUpdateManyArgs): PromiseLike<{ count: number }> } },
  profileId: string,
): PromiseLike<{ count: number }> {
  return tx.match.updateMany({
    where: { OR: [{ mentorId: profileId }, { mentiId: profileId }], status: 'ACTIVE' },
    data:  { status: AUTO_CLOSED_MATCH_STATUS },
  });
}

/** Engellenen çiftin (yön bağımsız) bu kurumdaki AKTİF eşleşmesini kapatır; yeni onaylı görüşme yeniden açar. */
export function dissolveMatchForPair(tenantId: string, userIdA: string, userIdB: string): Promise<{ count: number }> {
  return prisma.match.updateMany({
    where: {
      tenantId,
      status: 'ACTIVE',
      OR: [
        { mentor: { userId: userIdA }, menti: { userId: userIdB } },
        { mentor: { userId: userIdB }, menti: { userId: userIdA } },
      ],
    },
    data: { status: AUTO_CLOSED_MATCH_STATUS },
  });
}

/**
 * Çift için bu kurumda eşleşme kaydını garanti eder (idempotent) ve çiftin onaylı görüşmelerini
 * ona bağlar. Çağıran, çiftin bu kurumdaki bir görüşmeden geldiğini doğrulamış olmalıdır.
 */
export async function ensureMatchForMeetingPair(pair: MeetingPair): Promise<EnsureMatchResult> {
  const [mentorProfile, mentiProfile] = await Promise.all([
    ensureProfile(pair.mentorUserId),
    ensureProfile(pair.mentiUserId),
  ]);

  let kind: 'created' | 'existing' = 'existing';
  let match = await findMatchInTenant(pair.tenantId, mentorProfile.id, mentiProfile.id);
  if (!match) {
    const scores = await computeScores(pair.tenantId, mentorProfile, mentiProfile);
    try {
      match = await prisma.match.create({
        data: { mentorId: mentorProfile.id, mentiId: mentiProfile.id, tenantId: pair.tenantId, ...scores },
        select: { id: true, status: true },
      });
      kind = 'created';
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
      // Eşzamanlı ikinci çağrı aynı kaydı açtıysa onu kullan; bulunamıyorsa kayıt başka kurumda.
      match = await findMatchInTenant(pair.tenantId, mentorProfile.id, mentiProfile.id);
      if (!match) return { kind: 'other_tenant' };
    }
  }

  const linked = await linkPairMeetings(pair, match.id);
  // TT-04: sistemin kapattığı eşleşme, yeni onaylı görüşmeyle yeniden açılır (dosya başı).
  if (kind === 'existing' && (match.status === AUTO_CLOSED_MATCH_STATUS || match.status === 'COMPLETED')) {
    await syncMatchStatusForPair(pair, { allowReactivate: true });
  }
  return { kind, matchId: match.id, linkedMeetings: linked.count };
}

/**
 * Onay akışı için: eşleşme yazımı ASLA onayı düşürmez — hata loglanır (PII yok), null döner.
 */
export async function ensureMatchForMeetingPairSafe(pair: MeetingPair): Promise<EnsureMatchResult | null> {
  try {
    const result = await ensureMatchForMeetingPair(pair);
    if (result.kind === 'other_tenant') {
      void logger.warn('SYSTEM', 'Eşleşme kaydı açılamadı: çiftin başka kurumda eşleşmesi var', { tenantId: pair.tenantId });
    }
    return result;
  } catch (err) {
    void logger.error('SYSTEM', 'Görüşme onayında eşleşme kaydı yazılamadı', {
      tenantId: pair.tenantId,
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Saf (KARAR-146): eşleşme süre dolumuyla tamamlanmalı mı? Görüşmesi hiç olmayan eşleşmeye
 * dokunulmaz (onu TT-04 eşitlemesi yönetir); önünde görüşme varsa (bitişi gelecekte) beklenir.
 */
export function isMatchIdleForCompletion(lastMeetingEndsAt: Date | null, now: Date): boolean {
  if (!lastMeetingEndsAt) return false;
  const cutoff = now.getTime() - MATCH_AUTO_COMPLETE_IDLE_DAYS * 24 * 60 * 60 * 1000;
  return lastMeetingEndsAt.getTime() < cutoff;
}

/**
 * KARAR-146: son görüşmesinin üzerinden `MATCH_AUTO_COMPLETE_IDLE_DAYS` gün geçmiş AKTİF
 * eşleşmeleri "Tamamlandı" yapar (cron, günde bir). Bildirim göndermez. Koşullu yazım: arada
 * durum değiştiyse üzerine yazmaz. Yalnız sayı döner — kişi verisi yok.
 */
export async function completeIdleMatches(now: Date = new Date()): Promise<{ checked: number; completed: number }> {
  const active = await prisma.match.findMany({
    where:  { status: 'ACTIVE' },
    select: { id: true, tenantId: true, mentor: { select: { userId: true } }, menti: { select: { userId: true } } },
  });

  let completed = 0;
  for (const match of active) {
    const last = await prisma.meeting.aggregate({
      where: {
        tenantId:     match.tenantId,
        mentorUserId: match.mentor.userId,
        mentiUserId:  match.menti.userId,
        status:       { in: MATCH_FORMING_MEETING_STATUSES },
      },
      _max: { endsAt: true },
    });
    if (!isMatchIdleForCompletion(last._max.endsAt, now)) continue;
    const { count } = await prisma.match.updateMany({
      where: { id: match.id, tenantId: match.tenantId, status: 'ACTIVE' },
      data:  { status: 'COMPLETED' },
    });
    completed += count;
  }
  return { checked: active.length, completed };
}

export interface MatchBackfillReport {
  tenants: number;
  pairs: number;
  missingMatches: number;
  created: number;
  linkedMeetings: number;
  otherTenant: number;
}

/**
 * Tek seferlik geriye dönük doldurma (S-08): onaylı/tamamlanmış görüşmesi olup eşleşmesi olmayan
 * her (kurum, mentör, menti) çifti için eşleşme açar ve görüşmeleri bağlar. `apply=false` → yazmaz,
 * yalnız sayar. Yazdığı tablolar: UserProfile (eksik profil), Match, Meeting.matchId.
 * Sayım yalnız toplamlardır — kişi verisi döndürmez.
 */
export async function runMatchBackfill(opts: { apply: boolean }): Promise<MatchBackfillReport> {
  const pairs = await prisma.meeting.findMany({
    where: { status: { in: MATCH_FORMING_MEETING_STATUSES } },
    select: { tenantId: true, mentorUserId: true, mentiUserId: true },
    distinct: ['tenantId', 'mentorUserId', 'mentiUserId'],
  });

  const report: MatchBackfillReport = {
    tenants: new Set(pairs.map((p) => p.tenantId)).size,
    pairs: pairs.length, missingMatches: 0, created: 0, linkedMeetings: 0, otherTenant: 0,
  };

  for (const pair of pairs) {
    const existing = await prisma.match.findFirst({
      where: {
        tenantId: pair.tenantId,
        mentor: { userId: pair.mentorUserId },
        menti: { userId: pair.mentiUserId },
      },
      select: { id: true },
    });
    const unlinked = await prisma.meeting.count({
      where: { ...pair, matchId: null, status: { in: MATCH_FORMING_MEETING_STATUSES } },
    });
    if (!existing) report.missingMatches += 1;
    if (!opts.apply) {
      report.linkedMeetings += unlinked;
      continue;
    }
    if (existing && unlinked === 0) continue;
    const result = await ensureMatchForMeetingPair(pair);
    if (result.kind === 'other_tenant') { report.otherTenant += 1; continue; }
    if (result.kind === 'created') report.created += 1;
    report.linkedMeetings += result.linkedMeetings;
  }
  return report;
}
