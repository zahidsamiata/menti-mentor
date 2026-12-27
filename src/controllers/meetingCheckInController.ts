import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { prisma } from '../db.js';
import { applyFeedbackSignal } from '../services/rewardPenalty.js';
import { computePairSignalFromCheckIns, PAIR_SIGNAL_CONFIG } from '../services/pairSignal.service.js';
import { logger } from '../services/logger.js';
import { applyPreparednessLock } from '../services/orientationLock.js';
import { persistMentorQualityMultiplier } from '../services/scoring.js';
import { validateRequest, sendValidationError } from '../middleware/validate.js';
import { shouldAskRecommendation } from '../services/recommendationScore.service.js';
import { concernTagSchema, continuationViewSchema, continueIntentSchema, wantedMoreSchema } from '../services/statusFieldSchemas.js';

// ─── Katman 1: Zorunlu kısa değerlendirme ────────────────────────────────────

const CheckInSchema = z.object({
  // Zorunlu
  overallRating:  z.number().int().min(1).max(5),
  progressRating: z.number().int().min(1).max(5),
  continueIntent: continueIntentSchema,

  // Sadece mentor
  menteePreparedness: z.number().int().min(1).max(5).optional(),

  // Katman 2: opsiyonel derinleştirme
  wantedMore:       wantedMoreSchema.optional(),
  nextTopicNote:    z.string().max(500).optional(),
  concernTag:       concernTagSchema.optional(),
  continuationView: continuationViewSchema.optional(),
  openNote:         z.string().max(1000).optional(),

  // PN-10: yalnız 3. ay değerlendirmesinde sorulur (recommendationScore.service)
  npsScore:         z.number().int().min(0).max(10).optional(),
});

// POST /api/meetings/:meetingId/check-in
export async function submitCheckIn(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const meetingId = req.params['meetingId'] as string;
  const parsed = validateRequest(CheckInSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const meeting = await prisma.meeting.findFirst({
    where: { id: meetingId, tenantId: req.tenant.tenantId },
    select: {
      id: true, status: true, startsAt: true,
      mentorUserId: true, mentiUserId: true,
      mentor: { select: { discType: true } },
      menti:  { select: { discType: true } },
    },
  });

  if (!meeting) return res.status(404).json({ error: 'NOT_FOUND' });
  if (meeting.status !== 'COMPLETED') {
    return res.status(409).json({
      error: 'DURUM_HATASI',
      message: 'Check-in yalnızca tamamlanmış görüşmeler için yapılabilir.',
    });
  }

  const userId = req.auth.userId;
  const isMentor = meeting.mentorUserId === userId;
  const isMenti  = meeting.mentiUserId  === userId;
  if (!isMentor && !isMenti) {
    return res.status(403).json({ error: 'YETKI_YETERSIZ' });
  }

  const role = isMentor ? 'MENTOR' : 'MENTI';

  // PN-10: soru bu kişiye bu görüşmede sorulmuyorsa puan yok sayılır; değerlendirmenin kendisi
  // reddedilmez (iki sekmede açık form ikinci gönderimde bütün cevaplarını kaybetmesin).
  const { npsScore, ...answers } = parsed.data;
  const acceptsNps = npsScore !== undefined && (await shouldAskRecommendation(req.tenant.tenantId, userId, meeting));
  const data = { ...answers, ...(acceptsNps && { npsScore }) };

  const checkIn = await prisma.meetingCheckIn.upsert({
    where: { meetingId_userId: { meetingId, userId } },
    create: {
      meetingId,
      tenantId: req.tenant.tenantId,
      userId,
      role,
      ...data,
    },
    update: data,
  });

  // Ödül/ceza sinyali: overallRating düşükse ceza, yüksekse ödül
  void applyFeedbackSignal({
    tenantId:       req.tenant.tenantId,
    mentorDiscType: meeting.mentor.discType,
    mentiDiscType:  meeting.menti.discType,
    starRating:     parsed.data.overallRating,
    phase:          1, // check-in erken sinyal — 1. ay ağırlığı
  }).catch((err) =>
    void logger.error('SYSTEM', 'CheckIn sinyal hatası', {
      message: err instanceof Error ? err.message : String(err),
    }),
  );

  // KARAR-92 B: mentörün hazırlık cevabı — iki ardışık "hazırlıksız" oryantasyon kilidini açar.
  if (isMentor && parsed.data.menteePreparedness !== undefined) {
    await applyPreparednessLock(req.tenant.tenantId, meeting.mentiUserId).catch((err) =>
      void logger.error('SYSTEM', 'Oryantasyon kilidi değerlendirme hatası', {
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  // KARAR-89 C: mentinin puanı mentörün kalite katsayısını tazeler (yönetici havuzundaki puan bu
  // kayıttan okunur). Hata değerlendirme kaydını düşürmez.
  if (!isMentor) {
    await persistMentorQualityMultiplier(meeting.mentorUserId, req.tenant.tenantId).catch((err) =>
      void logger.error('SYSTEM', 'Mentör kalite katsayısı güncelleme hatası', {
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  void logger.info('SYSTEM', 'Görüşme check-in kaydedildi', {
    meetingId, userId, role,
    overallRating: parsed.data.overallRating,
    continueIntent: parsed.data.continueIntent,
  });

  return res.status(201).json(checkIn);
}

// GET /api/meetings/:meetingId/check-ins
// GV-04: yalnız görüşmenin tarafları ve kurum yöneticisi. Taraf YALNIZ KENDİ kaydını görür;
// karşı tarafın değerlendirmesini görmez (feedbackController.getMeetingFeedback "KARAR 1" ve
// KARAR-77 A ile aynı ilke). Yönetici görüşmenin tüm kayıtlarını görür — serbest not HARİÇ (KARAR-67 A).
export async function getCheckIns(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const meetingId = req.params['meetingId'] as string;
  const meeting = await prisma.meeting.findFirst({
    where:  { id: meetingId, tenantId: req.tenant.tenantId },
    select: { id: true, status: true, startsAt: true, mentorUserId: true, mentiUserId: true },
  });
  if (!meeting) return res.status(404).json({ error: 'NOT_FOUND' });

  const userId  = req.auth.userId;
  const isAdmin = req.auth.role === 'ADMIN';
  const isParty = meeting.mentorUserId === userId || meeting.mentiUserId === userId;
  if (!isAdmin && !isParty) {
    return res.status(403).json({ error: 'YETKI_YETERSIZ' });
  }

  const checkIns = await prisma.meetingCheckIn.findMany({
    where: {
      meetingId,
      tenantId: req.tenant.tenantId,
      ...(isAdmin ? {} : { userId }),
    },
  });

  // KARAR-67 A: kurum yöneticisi puanları ve durum etiketlerini görür, SERBEST METNİ görmez
  // (openNote, nextTopicNote). Not yalnız yazanında kalır; yönetici kendi yazdığı kaydı tam görür.
  // PN-10: tavsiye puanı da kişi kişi görünmez — yönetici yalnız k-anonim ortalamayı görür (KPI).
  const items = isAdmin
    ? checkIns.map((c) => (c.userId === userId ? c : stripPrivateAnswers(c)))
    : checkIns;

  // PN-10: değerlendirme formu tavsiye sorusunu gösterip göstermeyeceğini buradan öğrenir.
  const askRecommendation = isParty && (await shouldAskRecommendation(req.tenant.tenantId, userId, meeting));

  return res.json({ items, total: items.length, askRecommendation });
}

/** KARAR-67 A + PN-10: serbest metni ve tavsiye puanını kayıttan çıkarır (yönetici görünümü). Saf. */
export function stripPrivateAnswers<T extends { openNote: string | null; nextTopicNote: string | null; npsScore: number | null }>(
  record: T,
): Omit<T, 'openNote' | 'nextTopicNote' | 'npsScore'> {
  const { openNote: _openNote, nextTopicNote: _nextTopicNote, npsScore: _npsScore, ...rest } = record;
  return rest;
}

// ─── Verimsizlik tespiti: son N check-in'e bakarak çift risk skoru ─────────────

export async function getPairEfficiencySignal(req: RequestWithTenant, res: Response) {
  const { mentorId, mentiId } = req.query as { mentorId?: string; mentiId?: string };
  if (!mentorId || !mentiId) {
    return sendValidationError(res, 'mentorId ve mentiId gerekli.');
  }

  // Bu çiftin son N görüşmesindeki check-in'leri çek (eşik: pairSignal.service).
  const recentMeetings = await prisma.meeting.findMany({
    where: {
      tenantId:    req.tenant.tenantId,
      mentorUserId: mentorId,
      mentiUserId:  mentiId,
      status:      'COMPLETED',
    },
    orderBy: { startsAt: 'desc' },
    take: PAIR_SIGNAL_CONFIG.recentMeetingsWindow,
    select: { id: true, startsAt: true },
  });

  if (recentMeetings.length === 0) {
    return res.json({ signal: 'INSUFFICIENT_DATA', meetingCount: 0 });
  }

  const meetingIds = recentMeetings.map((m) => m.id);
  const checkIns = await prisma.meetingCheckIn.findMany({
    where: { meetingId: { in: meetingIds } },
    select: { overallRating: true, continueIntent: true },
  });

  // Sinyal hesabı paylaşılan saf servise devredildi (eşik mantığı tek yerde — DRY).
  const result = computePairSignalFromCheckIns(checkIns);

  return res.json({
    ...result,
    meetingCount: recentMeetings.length,
  });
}
