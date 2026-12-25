/**
 * Soru Havuzu ve Adaptif Test Controller
 *
 * Sorumluluk: HTTP katmanı — istek doğrulama, yanıt biçimlendirme.
 * İş mantığı: questionService.ts ve discVectorService.ts'e delege edilir.
 *
 * Endpoint haritası:
 *   GET  /api/questions                   → listQuestions   (soruları + pool meta verisini döner)
 *   POST /api/questions                   → createQuestion  (ADMIN — soru ekle)
 *   POST /api/questions/:questionId/respond → respondToQuestion (tek soru yanıtı)
 *   POST /api/questions/respond            → submitResponses  (toplu yanıt — ileride kullanım)
 *   GET  /api/questions/my-responses       → getMyResponses  (tamamlanma durumu)
 *   GET  /api/questions/hidden             → listHiddenGlobalQuestions (ADMIN — kurumun gizledikleri)
 *
 * Neden iki respond endpoint'i var?
 *   - Tek soru (:questionId/respond): frontend tarafından kullanılır; her cevap
 *     anında kaydedilir ve gerçek zamanlı ilerleme döner.
 *   - Toplu respond: toplu import veya proje içi kullanım için saklanır.
 */

import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { recalcDiscVector, invalidateDimensionalCountCache } from '../services/discVectorService.js';
import { logger } from '../services/logger.js';
import { validateRequest } from '../middleware/validate.js';
import {
  buildQuestionList,
  calcAdaptiveProgress,
  upsertSingleResponse,
  validateQuestionIds,
  checkReanswerLocks,
  REANSWER_COOLDOWN_DAYS,
  type ReanswerLock,
  listHiddenQuestions,
  listInstitutionQuestions,
  findAnswerableInstitutionQuestion,
  isValidInstitutionAnswer,
  upsertSingleResponse as saveInstitutionAnswer,
  CHOICE_OPTIONS_MIN,
  CHOICE_OPTIONS_MAX,
  CHOICE_OPTION_TEXT_MAX,
} from '../services/questionService.js';
import { computeInstitutionSurveyResults } from '../services/institutionSurveyResults.service.js';
import { notifyAdminsPendingUser } from '../services/notificationService.js';
import { sendAdminTestCompletedNotification } from '../services/emailService.js';
import { USER_IDENTITY_SELECT } from '../utils/userSelect.js';
import { findTenantAdminUsers } from '../services/membership.js';

// ─── Validasyon şemaları ──────────────────────────────────────────────────────

const CreateQuestionSchema = z.object({
  text: z.string().min(10).max(500),
  type: z.enum(['CORE', 'DEEPENING']).default('CORE'),
  discDimension: z.enum(['D', 'I', 'S', 'C', 'GENERAL']).default('GENERAL'),
  // DISC_ASSESSMENT: karakter testi sorusu (DISC vektörüne katkı)
  // STK_CUSTOM: STK'nın kendi öğrenmek/izlemek istediği sorular (DISC'e katılmaz)
  category: z.enum(['DISC_ASSESSMENT', 'STK_CUSTOM']).default('STK_CUSTOM'),
  order: z.number().int().min(0).default(0),
  /** true: yalnızca bu tenant'a özgü soru; false: tüm tenantlara görünür (global) */
  tenantScoped: z.boolean().default(false),
  // KARAR-21 A: cevap tipi. LIKERT (varsayılan, eski davranış) ya da MULTIPLE_CHOICE (kurumun şıkları).
  answerType: z.enum(['LIKERT', 'MULTIPLE_CHOICE']).default('LIKERT'),
  options: z
    .array(z.string().trim().min(1, 'boş şık olamaz').max(CHOICE_OPTION_TEXT_MAX, `en fazla ${CHOICE_OPTION_TEXT_MAX} karakter`))
    .max(CHOICE_OPTIONS_MAX, `en fazla ${CHOICE_OPTIONS_MAX} şık eklenebilir`)
    .default([]),
}).superRefine((data, ctx) => {
  if (data.answerType === 'MULTIPLE_CHOICE') {
    if (data.options.length < CHOICE_OPTIONS_MIN) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: `çoktan seçmeli soruda en az ${CHOICE_OPTIONS_MIN} şık olmalı` });
    }
    const lowered = data.options.map((o) => o.toLocaleLowerCase('tr-TR'));
    if (new Set(lowered).size !== lowered.length) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'aynı şık iki kez yazılmış' });
    }
  } else if (data.options.length > 0) {
    ctx.addIssue({ code: 'custom', path: ['options'], message: 'şıklar yalnız çoktan seçmeli soruda kullanılır' });
  }
});

const SingleResponseSchema = z.object({
  value: z.number().int().min(1).max(5),
});

const BatchResponseSchema = z.object({
  responses: z
    .array(
      z.object({
        questionId: z.string().min(1),
        value: z.number().int().min(1).max(5),
      }),
    )
    .min(1)
    .max(50),
});

// ─── Validasyon mesajı yardımcısı ─────────────────────────────────────────────

/**
 * Zod hatasından kullanıcıya gösterilebilir sade bir Türkçe mesaj türetir.
 *
 * Neden: `flatten()` yapısı FE'de generic "Hata" olarak görünüyordu (madde 69).
 * Bu yardımcı ilk sorunlu alanı Türkçe etiketiyle bildirir; iç şema yapısı,
 * stack veya alınan ham değer SIZDIRILMAZ (enumeration-safe, sade).
 */
const FIELD_LABELS: Record<string, string> = {
  text: 'Soru metni',
  type: 'Soru tipi',
  discDimension: 'DISC boyutu',
  category: 'Kategori',
  order: 'Sıra',
  tenantScoped: 'Kuruma özel',
  isRequired: 'Zorunluluk',
  isActive: 'Aktiflik',
  value: 'Cevap değeri',
  responses: 'Yanıtlar',
  questionId: 'Soru',
  answerType: 'Cevap tipi',
  options: 'Şıklar',
};

function firstValidationMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'Girdi doğrulanamadı. Lütfen alanları kontrol edin.';

  // path: iç içe şemada [alan, index, altAlan] olabilir — ilk metin segmentini al
  const fieldKey = issue.path.find((p): p is string => typeof p === 'string');
  const label = fieldKey ? (FIELD_LABELS[fieldKey] ?? fieldKey) : 'Girdi';
  return `${label}: ${issue.message}`;
}

// ─── GET /api/questions ───────────────────────────────────────────────────────

/**
 * Tenant'a erişilebilir aktif soruları + havuz meta verisini döner.
 *
 * meta.coreThreshold: frontend bu değeri kullanarak DEEPENING geçişini belirler.
 * Sabit bir eşik yerine DB'den dinamik hesaplanır — admin-proof.
 */
export async function listQuestions(req: RequestWithTenant, res: Response) {
  const { questions, stkQuestions, meta } = await buildQuestionList(req.tenant.tenantId);

  // Yönetici görünümü (E-3c): soru yönetim ekranı global/kuruma özel ayrımı için `tenantId`'ye ve
  // kurumun eklediği STK_CUSTOM sorulara ihtiyaç duyar. STK soruları `items`'a KATILMAZ — `items`
  // DISC testinin soru havuzudur (useDiscTest) ve STK soruları DISC skoruna katılmaz (93d9897 ayrımı).
  // Bu yüzden ayrı `stkQuestions` alanı yalnız ADMIN'e döner; buildQuestionList zaten yalnız
  // global + istek kurumunun sorularını getirir (tenant izolasyonu).
  if (req.auth?.role === 'ADMIN') {
    return res.json({ items: questions, total: questions.length, meta, stkQuestions });
  }

  // MENTOR/MENTI: yanıt biçimi E-3c öncesiyle aynı kalır (tenantId alanı eklenmez).
  const items = questions.map(({ tenantId: _tenantId, ...rest }) => rest);
  return res.json({ items, total: items.length, meta });
}

// ─── POST /api/questions ──────────────────────────────────────────────────────

/** Admin: yeni soru oluştur. tenantScoped=true → yalnızca bu tenant'a görünür. */
export async function createQuestion(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(CreateQuestionSchema, req.body, res, { message: firstValidationMessage });
  if (!parsed.success) return parsed.response;

  // DISC soru havuzu kilidi — sadece platform seviyesinde seed script ekleyebilir
  if (parsed.data.category === 'DISC_ASSESSMENT') {
    return res.status(403).json({
      error: 'DISC_KATEGORI_KILITLI',
      message: 'DISC_ASSESSMENT soruları sistem tarafından yönetilir. STK_CUSTOM kategorisinde soru ekleyebilirsiniz.',
    });
  }

  // Yetki (Y6/3b-2): Bu uç TENANT admininedir (requireTenant + requireRole('ADMIN')).
  // Global soru (tenantId:null) yaratımı YASAK — aksi halde bir kurumun admini `tenantScoped:false`
  // göndererek TÜM kurumların soru havuzuna görünen içerik enjekte edebilirdi (cross-tenant kirlilik).
  // Global sorular yalnız seed/platform seviyesindedir. Bu yüzden `tenantScoped` bayrağı YOK SAYILIR;
  // buradan yaratılan her soru DAİMA istek tenant'ına sınırlıdır.
  const { tenantScoped: _ignoredTenantScoped, ...data } = parsed.data;

  const { prisma } = await import('../db.js');
  const question = await prisma.question.create({
    data: { ...data, tenantId: req.tenant.tenantId },
  });
  // Yeni soru eklenince confidence hedefi değişir — cache'i invalidate et
  invalidateDimensionalCountCache();
  return res.status(201).json(question);
}

// ─── PATCH /api/questions/:id ────────────────────────────────────────────────

const UpdateQuestionSchema = z.object({
  text:       z.string().min(10).max(500).optional(),
  order:      z.number().int().min(0).optional(),
  isRequired: z.boolean().optional(),
  isActive:   z.boolean().optional(),
});

/** Admin: tenant'a ait soruyu günceller. Global (kilitli) sorulara dokunulamaz. */
export async function updateQuestion(req: RequestWithTenant, res: Response) {
  const { prisma } = await import('../db.js');
  const questionId = req.params['questionId'] as string;

  const question = await prisma.question.findUnique({
    where:  { id: questionId },
    select: { id: true, tenantId: true },
  });
  if (!question) return res.status(404).json({ error: 'NOT_FOUND' });

  // Global çekirdek soru kilidi — sadece tenant'a özgü sorular değiştirilebilir
  if (question.tenantId === null) {
    return res.status(403).json({
      error: 'GLOBAL_SORU_KILITLI',
      message: 'Global çekirdek sorular değiştirilemez. Yeni tenant sorusu oluşturun.',
    });
  }
  if (question.tenantId !== req.tenant.tenantId) {
    return res.status(403).json({ error: 'YETKI_YETERSIZ' });
  }

  const parsed = validateRequest(UpdateQuestionSchema, req.body, res, { message: firstValidationMessage });
  if (!parsed.success) return parsed.response;

  const updated = await prisma.question.update({
    where: { id: questionId },
    data:  parsed.data,
  });
  invalidateDimensionalCountCache();
  return res.json(updated);
}

// ─── DELETE /api/questions/:id ───────────────────────────────────────────────

/**
 * Admin: tenant'a ait soruyu kaldırır. Global sorular silinemez.
 * Cevaplanmış soru silinmez, pasifleştirilir: üyelerin cevapları ona bağlıdır ve listeler yalnız
 * aktif soruları gösterdiği için ekrandan yine kalkar.
 */
export async function deleteQuestion(req: RequestWithTenant, res: Response) {
  const { prisma } = await import('../db.js');
  const questionId = req.params['questionId'] as string;

  const question = await prisma.question.findUnique({
    where:  { id: questionId },
    select: { id: true, tenantId: true },
  });
  if (!question) return res.status(404).json({ error: 'NOT_FOUND' });

  if (question.tenantId === null) {
    return res.status(403).json({
      error: 'GLOBAL_SORU_KILITLI',
      message: 'Global çekirdek sorular silinemez. Gizlemek için /hide endpoint\'ini kullanın.',
    });
  }
  if (question.tenantId !== req.tenant.tenantId) {
    return res.status(403).json({ error: 'YETKI_YETERSIZ' });
  }

  const answerCount = await prisma.userResponse.count({ where: { questionId } });
  if (answerCount > 0) {
    await prisma.question.update({ where: { id: questionId }, data: { isActive: false } });
  } else {
    await prisma.question.delete({ where: { id: questionId } });
  }
  invalidateDimensionalCountCache();
  return res.status(204).send();
}

// ─── POST /api/questions/:id/hide ────────────────────────────────────────────

/** Admin: global bir soruyu kendi kurumundan gizler (silmez — veri bütünlüğü korunur). */
export async function hideGlobalQuestion(req: RequestWithTenant, res: Response) {
  const { prisma } = await import('../db.js');
  const questionId = req.params['questionId'] as string;

  const question = await prisma.question.findUnique({
    where:  { id: questionId },
    select: { id: true, tenantId: true, category: true },
  });
  if (!question) return res.status(404).json({ error: 'NOT_FOUND' });

  if (question.tenantId !== null) {
    return res.status(400).json({
      error: 'SADECE_GLOBAL_SORULAR',
      message: 'Bu endpoint yalnızca global soruları gizler. Tenant sorularını silebilirsiniz.',
    });
  }

  // DISC soru havuzu kilidi — gizleme eşleştirme vektörünü bozar
  if (question.category === 'DISC_ASSESSMENT') {
    return res.status(403).json({
      error: 'DISC_SORULARI_KILITLI',
      message: 'DISC değerlendirme soruları gizlenemez. Bu sorular öneri algoritması için zorunludur.',
    });
  }

  const hide = await prisma.questionHide.upsert({
    where:  { questionId_tenantId: { questionId, tenantId: req.tenant.tenantId } },
    create: { questionId, tenantId: req.tenant.tenantId },
    update: {},
  });

  return res.status(201).json(hide);
}

// ─── GET /api/questions/hidden ───────────────────────────────────────────────

/** Admin: kendi kurumunun gizlediği global soruları listeler (geri açabilmek için). */
export async function listHiddenGlobalQuestions(req: RequestWithTenant, res: Response) {
  const items = await listHiddenQuestions(req.tenant.tenantId);
  return res.json({ items, total: items.length });
}

// ─── DELETE /api/questions/:id/hide ──────────────────────────────────────────

/** Admin: gizlenen global soruyu yeniden gösterir. */
export async function unhideGlobalQuestion(req: RequestWithTenant, res: Response) {
  const { prisma } = await import('../db.js');
  const questionId = req.params['questionId'] as string;

  await prisma.questionHide.deleteMany({
    where: { questionId, tenantId: req.tenant.tenantId },
  });

  return res.status(204).send();
}

/** KARAR-122 B: cevabı değiştirmek için beklenmesi gereken süre dolmadıysa 409. */
function sendReanswerLocked(res: Response, locks: ReanswerLock[]) {
  const nextAllowedAt = locks.reduce((max, l) => (l.nextAllowedAt > max ? l.nextAllowedAt : max), locks[0]!.nextAllowedAt);
  return res.status(409).json({
    error: 'YENIDEN_CEVAP_BEKLEMEDE',
    message: `Bir cevabını en fazla ${REANSWER_COOLDOWN_DAYS} günde bir değiştirebilirsin. Bir sonraki güncelleme: ${nextAllowedAt.toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' })}.`,
    nextAllowedAt: nextAllowedAt.toISOString(),
  });
}

// ─── POST /api/questions/:questionId/respond ─────────────────────────────────

/**
 * Tek soru yanıtı — frontend tarafından her soru geçişinde çağrılır.
 *
 * Akış:
 *   1. questionId geçerliliğini doğrula (tenant erişimi + aktif)
 *   2. Yanıtı kaydet (idempotent upsert)
 *   3. discVector'ü yeniden hesapla
 *   4. Güncel adaptif ilerlemeyi döner
 *
 * Frontend bu yanıttaki `progress` nesnesini kullanarak faz kararı verir.
 * Client-side eşik sabiti gerekmez.
 */
export async function respondToQuestion(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }

  const questionId = req.params['questionId'] as string;
  const parsed = validateRequest(SingleResponseSchema, req.body, res, { message: firstValidationMessage });
  if (!parsed.success) return parsed.response;

  // Soru bu tenant'a erişilebilir mi?
  const invalidIds = await validateQuestionIds([questionId], req.tenant.tenantId);
  if (invalidIds.length > 0) {
    return res.status(404).json({ error: 'SORU_BULUNAMADI', message: 'Soru bulunamadı veya erişim reddedildi.' });
  }

  const userId = req.auth.userId;

  const locks = await checkReanswerLocks(userId, [{ questionId, value: parsed.data.value }]);
  if (locks.length > 0) return sendReanswerLocked(res, locks);

  // Yanıtı kaydet + vektörü güncelle (paralel değil — vektör hesabı yanıt sonrası)
  await upsertSingleResponse(userId, questionId, parsed.data.value);
  const [discVector, progress] = await Promise.all([
    recalcDiscVector(userId, req.tenant.tenantId),
    calcAdaptiveProgress(userId, req.tenant.tenantId),
  ]);

  void logger.info('SYSTEM', 'Soru yanıtlandı, discVector güncellendi', {
    userId,
    questionId,
    confidence: discVector.confidence,
    isDeepening: progress.isDeepening,
    completionPercent: progress.completionPercent,
  });

  // CORE test ilk kez tamamlandığında bekleme odası bildirimi gönder
  if (progress.coreAnswered >= progress.coreThreshold) {
    // Yakalanmayan ret (ör. DB kilitlenmesi) Node'da süreci düşürür → her zaman yakala.
    void triggerWaitingRoomNotificationIfNeeded(userId, req.tenant.tenantId).catch((err) =>
      void logger.error('SYSTEM', 'Bekleme odası bildirimi tetiklenemedi', {
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  return res.json({ discVector, progress });
}

// ─── POST /api/questions/respond (toplu) ────────────────────────────────────

/**
 * Toplu yanıt — proje içi ve veri migration kullanımı için saklanır.
 * Normal test akışında kullanılmaz; tekil endpoint (/:questionId/respond) tercih edilir.
 */
export async function submitResponses(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }

  const parsed = validateRequest(BatchResponseSchema, req.body, res, { message: firstValidationMessage });
  if (!parsed.success) return parsed.response;

  const { responses } = parsed.data;
  const questionIds = responses.map((r) => r.questionId);
  const invalidIds = await validateQuestionIds(questionIds, req.tenant.tenantId);
  if (invalidIds.length > 0) {
    return res.status(400).json({
      error: 'GECERSIZ_SORU',
      message: `Geçersiz soru ID'leri: ${invalidIds.join(', ')}`,
    });
  }

  const userId = req.auth.userId;

  const locks = await checkReanswerLocks(userId, responses);
  if (locks.length > 0) return sendReanswerLocked(res, locks);

  const { prisma } = await import('../db.js');
  await prisma.$transaction(
    responses.map((r) =>
      prisma.userResponse.upsert({
        where: { userId_questionId: { userId, questionId: r.questionId } },
        create: { userId, questionId: r.questionId, value: r.value },
        update: { value: r.value },
      }),
    ),
  );

  const [discVector, progress] = await Promise.all([
    recalcDiscVector(userId, req.tenant.tenantId),
    calcAdaptiveProgress(userId, req.tenant.tenantId),
  ]);

  return res.json({
    message: `${responses.length} yanıt kaydedildi.`,
    discVector,
    progress,
  });
}

// ─── Bekleme Odası Bildirim Tetikleyici ──────────────────────────────────────

/**
 * Kişilik testinin çekirdeği ilk kez tamamlandığında (discAssessmentCompletedAt null → now) admin'lere
 * e-posta + push bildirim gönderir. İdempotent: ikinci çağrıda hiçbir şey yapmaz.
 * Çağıranlar: eski DISC yanıt ucu (bu dosya) ve Big Five 5 çekirdek senaryo (bigFiveController) —
 * alan adı tarihsel (`disc…`), anlamı "kişilik testi çekirdeği bitti".
 */
export async function triggerWaitingRoomNotificationIfNeeded(
  userId: string,
  tenantId: string,
): Promise<void> {
  const { prisma } = await import('../db.js');

  // Zaten bildirim gönderilmişse çık (idempotency)
  // eslint-disable-next-line no-restricted-syntax -- kişinin kendi kaydı: userId çağıran uçta oturumdan (req.auth.userId) gelir
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      discAssessmentCompletedAt: true,
      approvalStatus: true,
      fullName: true,
      role: true,
    } as Parameters<typeof prisma.user.findUnique>[0]['select'],
  });
  if (!user || (user as { discAssessmentCompletedAt: Date | null }).discAssessmentCompletedAt !== null || user.approvalStatus !== 'PENDING') return;

  // Tamamlanma zamanını kaydet (bir daha tetiklenmemesi için)
  await prisma.user.update({
    where: { id: userId },
    data: { discAssessmentCompletedAt: new Date() } as Parameters<typeof prisma.user.update>[0]['data'],
  });

  // Tenant admin'lerini bul
  // AJ-105: alıcılar bu kurumun AKTİF ADMIN üyeleri (User.role + ana kurum değil).
  const admins = await findTenantAdminUsers(tenantId, USER_IDENTITY_SELECT);

  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { displayName: true, name: true },
  });
  const tenantName = tenant?.displayName ?? tenant?.name ?? tenantId;

  for (const admin of admins) {
    void notifyAdminsPendingUser({
      tenantId,
      newUserFullName: user.fullName,
      newUserRole: user.role,
    });
    void sendAdminTestCompletedNotification({
      toEmail: admin.email,
      adminName: admin.fullName,
      userName: user.fullName,
      userRole: user.role,
      tenantName,
    }).catch((err) =>
      void logger.error('EMAIL', 'Test tamamlama e-postası gönderilemedi', {
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

// ─── GET /api/questions/my-responses ─────────────────────────────────────────

/**
 * Kullanıcının tamamlanma oranını ve adaptif faz durumunu döner.
 * Frontend bu endpoint'i kullanarak testi kaldığı yerden devam ettirebilir.
 */
export async function getMyResponses(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }

  const progress = await calcAdaptiveProgress(req.auth.userId, req.tenant.tenantId);
  return res.json(progress);
}

// ─── KARAR-21 A — kurum anketi (STK_CUSTOM) ──────────────────────────────────

/**
 * GET /api/questions/institution — kişinin kurumundaki anket soruları (Likert + çoktan seçmeli) ve
 * kişinin KENDİ cevabı. Kimlik ve kurum oturumdan; başka kişinin cevabı dönmez.
 */
export async function listInstitutionSurvey(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  const items = await listInstitutionQuestions(req.auth.userId, req.tenant.tenantId);
  return res.json({ items, total: items.length });
}

/** GET /api/questions/institution/results — kurum anketinin toplu sonucu (yalnız ADMIN; kişi düzeyinde veri yok). */
export async function getInstitutionSurveyResults(req: RequestWithTenant, res: Response) {
  return res.json(await computeInstitutionSurveyResults(req.tenant.tenantId));
}

const InstitutionAnswerSchema = z.object({
  value: z.number().int(),
}).strict();

/**
 * POST /api/questions/institution/:questionId/answer — kurum anketi sorusunu cevapla (tekrar
 * gönderim cevabı günceller). Değer sorunun tipine göre doğrulanır: Likert 1-5, çoktan seçmeli
 * 1..şık sayısı. Komşu uç (`/:questionId/respond`) ile aynı kapılar: kimlik oturumdan, soru yalnız
 * kişinin kurumundan (ya da gizlenmemiş global) — başka kurumun sorusu 404. Kişilik (DISC) vektörüne
 * KATILMAZ, bu yüzden 30 günlük yeniden cevap kilidi (KARAR-122 B) burada uygulanmaz.
 */
export async function answerInstitutionQuestion(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });

  const parsed = validateRequest(InstitutionAnswerSchema, req.body ?? {}, res, { message: firstValidationMessage });
  if (!parsed.success) return parsed.response;

  const questionId = req.params['questionId'] as string;
  const question = await findAnswerableInstitutionQuestion(questionId, req.tenant.tenantId);
  if (!question) {
    return res.status(404).json({ error: 'SORU_BULUNAMADI', message: 'Soru bulunamadı veya erişim reddedildi.' });
  }
  if (!isValidInstitutionAnswer(question, parsed.data.value)) {
    return res.status(400).json({
      error: 'GECERSIZ_CEVAP',
      message: question.answerType === 'MULTIPLE_CHOICE' ? 'Lütfen şıklardan birini seçin.' : 'Cevap 1 ile 5 arasında olmalı.',
    });
  }

  await saveInstitutionAnswer(req.auth.userId, question.id, parsed.data.value);
  return res.json({ questionId: question.id, value: parsed.data.value });
}
