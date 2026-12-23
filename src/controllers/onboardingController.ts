import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { CATCH_ALL_SECTOR_TAG } from '../services/scoring.js';
import { prisma } from '../db.js';
import { socialUrlSchema } from '../services/socialUrl.js';
import { fullNameSchema } from '../services/fullName.js';
import { validateRequest } from '../middleware/validate.js';
import {
  DiscResultCardWriteSchema,
  DiscVectorWriteSchema,
  toValidatedJson,
} from '../services/jsonFieldSchemas.js';

// ─── Sektor Tag Sanitizasyonu (userController.ts ile aynı kural seti) ─────────
const SECTOR_TAG_SCHEMA = z
  .string()
  .min(1)
  .max(50)
  .regex(
    /^[a-zA-Z0-9ğüşıöçĞÜŞİÖÇ\s\-&\/\.]+$/,
    'Etiket yalnızca harf, rakam, boşluk ve - & / . karakterlerini içerebilir.',
  )
  .transform((t) => t.trim().toLowerCase());

// ─── UserProfile etiket alanları için sanitizasyon (SECTOR_TAG_SCHEMA ile aynı ruh) ──
// Poison prevention: trim + lowercase + whitelist regex + uzunluk + dedupe.
// Non-throwing: geçersiz/uzun girdiler ELENİR (mevcut onboarding akışı 400 ile kırılmaz).
const TAG_SAFE_REGEX = /^[a-zğüşıöç0-9\s\-&\/\.,'()]+$/;
function sanitizeTags(raw: string[] | undefined, maxLen = 80): string[] {
  if (!Array.isArray(raw)) return [];
  const out = raw
    .map((t) => (typeof t === 'string' ? t.trim().toLowerCase() : ''))
    .filter((t) => t.length > 0 && t.length <= maxLen && TAG_SAFE_REGEX.test(t));
  return [...new Set(out)];
}

// Frontend SECTORS etiketleri → IndustryNode.code (taksonomi ağacı; seed.ts INDUSTRY_TREE).
// Anahtarlar aynı JS .toLowerCase() ile üretilir → gelen (lowercase) sector ile birebir eşleşir.
// 'diğer' ve eşlenmeyen değerler → null (taksonomi bileşeni nötr kalır).
const SECTOR_TO_INDUSTRY_CODE = new Map<string, string>(
  ([
    ['Teknoloji', 'TEK'],
    ['Finans', 'FIN'],
    ['Sağlık', 'SAG'],
    ['Eğitim', 'EGT'],
    ['Pazarlama', 'FIN.MRK'],
    ['Hukuk', 'HUK'],
    ['Danışmanlık', 'INS'],
    ['Girişimcilik', 'FIN.GRS'],
    ['Mühendislik', 'TEK'],
    ['Tasarım & UX', 'TEK.URN'],
    ['İnsan Kaynakları', 'INS.IK'],
    ['Akademi', 'EGT.AKD'],
  ] as Array<[string, string]>).map(([label, code]) => [label.toLowerCase(), code]),
);

/** Kayıt formunun sektör listesindeki değer mi (kayıtlı, küçük harfli biçimiyle)? */
const isFormSector = (tag: string) => SECTOR_TO_INDUSTRY_CODE.has(tag) || tag === CATCH_ALL_SECTOR_TAG;

/**
 * Formda tek sektör seçilir. Kişi adımı yeniden kaydedip sektörünü DÜZELTİRSE eski seçimin yerine
 * yenisi geçer — ikisi birden kalırsa sektör puanı yarıya iner. Formun dolu açıldığı değer, listedeki
 * son form sektörüdür (ön yüz `pickSavedSector`); yalnız o değişir, diğer etiketler korunur.
 */
export function replaceSelectedSector(currentTags: string[], sector: string): string[] {
  const previous = currentTags.filter(isFormSector).at(-1);
  return [...new Set([...currentTags.filter((tag) => tag !== previous), sector])];
}

// ─── Türkçe Mizaç Arketip Kartları ───────────────────────────────────────────
// "Aha Anı" verisi — DISC testi sonrası kullanıcıya anında gösterilir.
// LinkedIn'de paylaşılabilir, kısa ve güçlü dil kullanılır.

const DISC_RESULT_CARDS: Record<string, {
  archetype:     string;
  icon:          string;
  superPower:    string;
  description:   string;
  shareHeadline: string;
  strengths:     string[];
  growthArea:    string;
  compatibleWith: string[];
}> = {
  D: {
    archetype:      'Öncü',
    icon:           '🦅',
    superPower:     'Kararları hızla alır ve harekete geçersin',
    description:    'Sen bir Öncüsün! Cesur, sonuç odaklı ve liderliği doğal bulan birisin. Engellerden yılmaz, hedefine emin adımlarla ilerlersin.',
    shareHeadline:  'DISC testine göre ben bir Öncüyüm! 🦅 #MentiMentor',
    strengths:      ['Hızlı karar verme', 'Liderlik', 'Sonuç odaklılık', 'Cesaret'],
    growthArea:     'Sabır ve aktif dinleme becerilerini geliştirerek daha güçlü, uzun soluklu ilişkiler kurabilirsin.',
    compatibleWith: ['S', 'C'],
  },
  I: {
    archetype:      'Ateşleyici',
    icon:           '🔥',
    superPower:     'İnsanlara ilham verir ve enerjin her ortamı dönüştürür',
    description:    'Sen bir Ateşleyicisin! Karizmatik, sosyal ve ilham verici birisin. Çevreni pozitif enerjinle doldurmak sana doğal gelir.',
    shareHeadline:  'DISC testine göre ben bir Ateşleyiciyim! 🔥 #MentiMentor',
    strengths:      ['İletişim', 'İkna', 'Motivasyon', 'Yaratıcılık'],
    growthArea:     'Detaylara odaklanma ve takip alışkanlıkları geliştirmek verimliliğini artırır.',
    compatibleWith: ['C', 'S'],
  },
  S: {
    archetype:      'Yapı Taşı',
    icon:           '🌿',
    superPower:     'Güven inşa eder ve çevrendekilere huzur verirsin',
    description:    'Sen bir Yapı Taşısın! Sabırlı, güvenilir ve uyum yaratan birisin. Olduğun yere istikrar ve sıcaklık getirirsin.',
    shareHeadline:  'DISC testine göre ben bir Yapı Taşıyım! 🌿 #MentiMentor',
    strengths:      ['Sabır', 'Güvenilirlik', 'Ekip uyumu', 'Dinleme'],
    growthArea:     'Kendi ihtiyaçlarını da öne çıkararak daha dengeli bir dinamik yaratabilirsin.',
    compatibleWith: ['D', 'I'],
  },
  C: {
    archetype:      'Kâşif',
    icon:           '🧭',
    superPower:     'Derinlemesine analiz eder ve gerçeği bulursun',
    description:    'Sen bir Kâşifsin! Meraklı, analitik ve mükemmeli arayan birisin. Karmaşık problemleri çözmek senin için heyecan vericidir.',
    shareHeadline:  'DISC testine göre ben bir Kâşifim! 🧭 #MentiMentor',
    strengths:      ['Analitik düşünce', 'Doğruluk', 'Problem çözme', 'Araştırma'],
    growthArea:     'Zaman zaman "yeterince iyi"yi kabul ederek harekete geçme hızını artırabilirsin.',
    compatibleWith: ['I', 'D'],
  },
};

// ─── Onboarding DISC Soru Bankası (8 Soru) ───────────────────────────────────
// Her seçenek bir DISC boyutuna karşılık gelir.
// Bu sorular bağımsız ve kendi içinde tamdır; Question DB modeli kullanılmaz.

const ONBOARDING_DISC_QUESTIONS = [
  {
    id: 1,
    text: 'Bir grup projesinde genellikle ne yaparsın?',
    options: {
      A: { disc: 'D' as const, text: 'Liderliği üstlenir, hızlıca hedef koyarım' },
      B: { disc: 'I' as const, text: 'Ekibi motive eder, enerji katarım' },
      C: { disc: 'S' as const, text: 'Grubun ihtiyaçlarını destekler, uyum sağlarım' },
      D: { disc: 'C' as const, text: 'Planı analiz eder, en doğru kararı veririm' },
    },
  },
  {
    id: 2,
    text: 'Birisi sana hata yaptığını söylediğinde ilk tepkin ne olur?',
    options: {
      A: { disc: 'D' as const, text: 'Doğruysa hemen kabul eder, çözüme odaklanırım' },
      B: { disc: 'I' as const, text: 'Tartışmak yerine ortamı yumuşatmaya çalışırım' },
      C: { disc: 'S' as const, text: 'Sakince dinler, kendi hissimi içimde işlerim' },
      D: { disc: 'C' as const, text: 'Detayları inceler, haklı olup olmadığımı değerlendiririm' },
    },
  },
  {
    id: 3,
    text: 'Boş zamanında ne yapmayı tercih edersin?',
    options: {
      A: { disc: 'D' as const, text: 'Yeni bir hedef koyar, onu tamamlarım' },
      B: { disc: 'I' as const, text: 'Arkadaşlarla vakit geçirir, yeni insanlar tanırım' },
      C: { disc: 'S' as const, text: 'Sevdiklerimle huzurlu bir ortamda dinlenirim' },
      D: { disc: 'C' as const, text: 'Merak ettiğim bir konuyu derinlemesine araştırırım' },
    },
  },
  {
    id: 4,
    text: 'Bir karar verirken en çok neye önem verirsin?',
    options: {
      A: { disc: 'D' as const, text: 'Hızlı ve sonuç odaklı hareket etmeye' },
      B: { disc: 'I' as const, text: 'Çevremdeki insanlar üzerindeki etkisine' },
      C: { disc: 'S' as const, text: 'İstikrar ve güven sağlayıp sağlamadığına' },
      D: { disc: 'C' as const, text: 'Verilerin ve mantığın neyi söylediğine' },
    },
  },
  {
    id: 5,
    text: 'Seni en iyi tanıyan arkadaşların seni nasıl tanımlar?',
    options: {
      A: { disc: 'D' as const, text: 'Kararlı, cesur, hedef odaklı' },
      B: { disc: 'I' as const, text: 'Enerjik, neşeli, sosyal' },
      C: { disc: 'S' as const, text: 'Sakin, güvenilir, sabırlı' },
      D: { disc: 'C' as const, text: 'Titiz, meraklı, analitik' },
    },
  },
  {
    id: 6,
    text: 'Bir sorunla karşılaştığında ilk adımın ne olur?',
    options: {
      A: { disc: 'D' as const, text: 'Hemen harekete geçer, çözüme odaklanırım' },
      B: { disc: 'I' as const, text: 'Çevremdekilerle konuşur, beyin fırtınası yaparım' },
      C: { disc: 'S' as const, text: 'Sakinleşir, adım adım ilerlerim' },
      D: { disc: 'C' as const, text: 'Tüm olasılıkları listeler, en doğru yolu bulurum' },
    },
  },
  {
    id: 7,
    text: 'Bir mentor olsaydın, en çok ne yapardın?',
    options: {
      A: { disc: 'D' as const, text: 'Menti için net hedefler koyar, hesap sorardım' },
      B: { disc: 'I' as const, text: 'Mentiyi ilham vererek motive eder, coşku katardım' },
      C: { disc: 'S' as const, text: 'Sabırla dinler, güvenli bir alan yaratırdım' },
      D: { disc: 'C' as const, text: 'Sistemli geri bildirimler verir, detayları gözden geçirirdim' },
    },
  },
  {
    id: 8,
    text: 'Hangi ödül seni daha çok mutlu eder?',
    options: {
      A: { disc: 'D' as const, text: '"Projeni en hızlı sen tamamladın!"' },
      B: { disc: 'I' as const, text: '"Seninle çalışmak çok keyifliydi!"' },
      C: { disc: 'S' as const, text: '"Sana her zaman güvenebilirim."' },
      D: { disc: 'C' as const, text: '"Analiz ettiğin her şey doğruydu."' },
    },
  },
] as const;

type QuestionId    = (typeof ONBOARDING_DISC_QUESTIONS)[number]['id'];
type OptionKey     = 'A' | 'B' | 'C' | 'D';
type DiscDimension = 'D' | 'I' | 'S' | 'C';

const VALID_QUESTION_IDS = new Set<number>(ONBOARDING_DISC_QUESTIONS.map((q) => q.id));

// ─── DISC Puanlama Motoru ─────────────────────────────────────────────────────

interface DiscResult {
  vector:     Record<DiscDimension, number>; // 0.00-1.00 normalize
  dominant:   DiscDimension;
  scores:     Record<DiscDimension, number>; // ham sayım
  // PS-02: discVectorService.recalcDiscVector ile aynı formül (cevaplanan / havuz).
  // Payda burada sabit onboarding soru havuzudur (ONBOARDING_DISC_QUESTIONS.length) —
  // bu akış Question tablosunu kullanmaz, dinamik havuz sayımı uygulanamaz.
  // Eksikse (undefined) scoring.ts/discVectorService.ts vektörü YOK sayar (PS-02 hata zinciri).
  confidence: number; // 0-1
}

// Eşit skor durumunda tiebreak sırası: D > I > S > C.
// ⚠️ temperamentAnalysis.ts farklı sıra kullanıyor (D > I > C > S) — iki yol eşitlikte farklı
// baskın tip üretebilir; eşitleme ayrı iş (AN-11 notu, kuyrukta).
// Sabit sıra, JavaScript sort kararlılığına güvenmemek için explicit olarak uygulanır.
const DISC_TIEBREAK_ORDER: DiscDimension[] = ['D', 'I', 'S', 'C'];

export function calculateDiscResult(
  answers: Array<{ questionId: number; selectedOption: string }>,
): DiscResult {
  const scores: Record<DiscDimension, number> = { D: 0, I: 0, S: 0, C: 0 };

  for (const answer of answers) {
    const question = ONBOARDING_DISC_QUESTIONS.find((q) => q.id === answer.questionId);
    if (!question) continue;

    const option = question.options[answer.selectedOption as OptionKey];
    if (!option) continue;

    scores[option.disc]++;
  }

  // Division-by-zero koruması: geçerli cevap yoksa 1 ile normalize et.
  // Zod min(6) bu durumu normalde engeller; bu guard ek bir kenet sağlar.
  const total = Object.values(scores).reduce((s, n) => s + n, 0) || 1;

  // NaN guard: normalleştirilmiş değerler sonlu (finite) değilse sıfıra sabitle.
  const safe = (n: number) => (Number.isFinite(n) ? n : 0);

  const vector: Record<DiscDimension, number> = {
    D: safe(Math.round((scores.D / total) * 100) / 100),
    I: safe(Math.round((scores.I / total) * 100) / 100),
    S: safe(Math.round((scores.S / total) * 100) / 100),
    C: safe(Math.round((scores.C / total) * 100) / 100),
  };

  // Explicit tiebreak: D > I > S > C (eşit puan durumunda deterministik sonuç)
  const dominant = DISC_TIEBREAK_ORDER.reduce<DiscDimension>(
    (best, dim) => (scores[dim]! > scores[best]! ? dim : best),
    'D',
  );

  // Güven skoru: cevaplanan soru / toplam havuz (max 1.0).
  // SubmitDiscSchema en az 6, en fazla 8 soru zorunlu kılar (havuzun tamamı 8);
  // yine de Math.min(1, …) ile pool boyutu ileride değişse bile üst sınır korunur.
  const confidence = Math.min(
    1,
    Math.round((answers.length / ONBOARDING_DISC_QUESTIONS.length) * 1000) / 1000,
  );

  return { vector, dominant, scores, confidence };
}

// ─── POST /api/users/profile/complete ────────────────────────────────────────

const EXPECTATION_CATEGORIES = [
  'KARIYER_YONLENDIRME',
  'TEKNIK_BECERI',
  'IS_STAJ_BAGLANTISI',
  'GIRISIMCILIK',
  'KISISEL_GELISIM',
  'SEKTOR_TANIMA',
] as const;

const CompleteProfileSchema = z.object({
  sector:                SECTOR_TAG_SCHEMA,
  // SADE (sade kayıt): onboarding artık yalnız ad + sektör (+ mentörde beceri) sorar. Diğer alanlar
  // opsiyoneldir ve YALNIZ gönderilirse yazılır — gönderilmeyen alan mevcut veriyi SİLMEZ (null'lamaz).
  skills:                z.array(z.string().min(1).max(100)).max(30).optional(),
  experienceYears:       z.number().int().min(0).max(60).optional(),
  // PILOT-A: onboarding'de ad soyad onaylanır/düzeltilir (opsiyonel — gönderilmezse dokunulmaz).
  fullName:              fullNameSchema.optional(),
  // Rol-spesifik alanlar (opsiyonel — menti ve mentor akışları bu endpoint'i paylaşır)
  expectationCategories: z.array(z.enum(EXPECTATION_CATEGORIES)).max(6).optional(),
  // ── UserProfile skorlama alanları için opsiyonel veri toplama (Aşama 1) ──────
  // Ham diziler kabul edilir; kalıcılaştırmadan önce sanitizeTags ile temizlenir.
  goals:                 z.array(z.string().max(100)).max(30).optional(), // → goalTags (Analytical)
  schools:               z.array(z.string().max(120)).max(20).optional(), // → PII
  companies:             z.array(z.string().max(120)).max(20).optional(), // → PII
  communities:           z.array(z.string().max(120)).max(20).optional(), // → PII
});

export async function completeProfile(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({
      error:   'KIMLIK_DOGRULANMADI',
      message: 'Bu işlem için giriş yapmanız gerekmektedir.',
    });
  }

  const parsed = validateRequest(CompleteProfileSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const {
    sector, skills, experienceYears, expectationCategories, fullName,
    goals, schools, companies, communities,
  } = parsed.data;

  // eslint-disable-next-line no-restricted-syntax -- kişinin kendi kaydı, kimlik oturumdan (req.auth.userId)
  const user = await prisma.user.findUnique({
    where:  { id: req.auth.userId },
    select: { id: true, sectorTags: true, selfProfile: true },
  });
  if (!user) {
    return res.status(404).json({ error: 'KULLANICI_BULUNAMADI', message: 'Kullanıcı bulunamadı.' });
  }

  const nextTags = replaceSelectedSector(user.sectorTags, sector);

  // experienceYears → selfProfile JSON bloğuna yaz (User modelinde ayrı alan yok) — yalnız gönderildiyse.
  const existingSelf = (user.selfProfile as Record<string, unknown>) ?? {};

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      sectorTags:  nextTags,
      ...(skills !== undefined && { skills }),
      ...(experienceYears !== undefined && { selfProfile: { ...existingSelf, experienceYears } }),
      // Rol-spesifik alanlar: yalnızca gönderilmişse güncelle
      ...(expectationCategories !== undefined && { expectationCategories }),
      ...(fullName !== undefined && { fullName }),
    },
    select: {
      id:                    true,
      fullName:              true,
      sectorTags:            true,
      skills:                true,
      selfProfile:           true,
      expectationCategories: true,
      updatedAt:             true,
    },
  });

  // ── UserProfile skorlama alanlarını doldur (Aşama 1 — yalnızca veri toplama) ──
  // Canlı eşleştirme (matching.ts) bu alanları KULLANMAZ; buraya yazmak canlı davranışı
  // değiştirmez. Yukarıdaki User.* yazımı olduğu gibi korunur.
  // Eşlemeler: skills→skillTags, goals→goalTags, sector→industryCode,
  //            experienceYears→yearsExp, schools/companies/communities→PII bağlam alanları.
  // Sektör her istekte zorunlu → industryCode her zaman yazılır ('diğer' → null, nötr).
  // Diğer alanlar yalnız gönderildiyse yazılır (SADE: mevcut veri korunur).
  const profileSectorData = {
    industryCode: SECTOR_TO_INDUSTRY_CODE.get(sector) ?? null,
    ...(skills          !== undefined && { skillTags:   sanitizeTags(skills, 60) }),
    ...(goals           !== undefined && { goalTags:    sanitizeTags(goals, 60) }),
    ...(experienceYears !== undefined && { yearsExp:    experienceYears }),
    ...(schools         !== undefined && { schools:     sanitizeTags(schools, 120) }),
    ...(companies       !== undefined && { companies:   sanitizeTags(companies, 120) }),
    ...(communities     !== undefined && { communities: sanitizeTags(communities, 120) }),
  };
  await prisma.userProfile.upsert({
    where:  { userId: user.id },
    create: { userId: user.id, ...profileSectorData },
    update: profileSectorData,
  });

  return res.json({
    message: 'Profil başarıyla tamamlandı.',
    user:    updated,
  });
}

// ─── PATCH /api/users/me/matching-preferences ────────────────────────────────
// Üç soru (S1/S2/S3, tasarım §10.2) — arketip kartından SONRA toplanır. Alanlar
// User modelinde ZATEN VAR (backend #62); bu uç yalnız doldurur (migration YOK).
// ⚠️ EK2 (PO kararı): dördü de OPSİYONEL kalır — S1 (mentiNeeds/mentorStrengths) BOŞ
// bırakılabilir ("henüz netleşmedi" dürüst cevaptır; zorla seçtirmek rastgele sinyal
// üretir; eşleşme motoru bu alanı kullanmaya başlarsa o sinyali ciddiye alır — bugün
// src/services altında okuyan yok). S2/S3 zorunluluğu FE katmanında; backend
// nullable. "≤2 seçim" hem burada (.max(2)) hem FE'de zorlanır.
const MENTI_NEEDS      = ['KARAR_VEREMIYORUM', 'BECERIDE_TAKILDIM', 'GUVENMIYORUM', 'INSANLARI_TANIMIYORUM', 'KONUSACAK_BIRI'] as const;
const MENTOR_STRENGTHS = ['YON_BULMA', 'BECERI', 'OZGUVEN', 'AG_KURMA', 'DINLEME'] as const;
const SUPPORT_APPROACHES = ['YOL_GOSTERME', 'BIRLIKTE_DUSUNME', 'DINLEME'] as const;
const PRIORITY_VALUES  = ['RESULT', 'LEARNING', 'UNDERSTOOD', 'PERSPECTIVE'] as const;

const MatchingPreferencesSchema = z.object({
  mentiNeeds:      z.array(z.enum(MENTI_NEEDS)).max(2).optional(),
  mentorStrengths: z.array(z.enum(MENTOR_STRENGTHS)).max(2).optional(),
  supportApproach: z.enum(SUPPORT_APPROACHES).optional(),
  priorityValue:   z.enum(PRIORITY_VALUES).optional(),
});

export async function submitMatchingPreferences(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({
      error:   'KIMLIK_DOGRULANMADI',
      message: 'Bu işlem için giriş yapmanız gerekmektedir.',
    });
  }

  const parsed = validateRequest(MatchingPreferencesSchema, req.body, res);
  if (!parsed.success) return parsed.response;
  const { mentiNeeds, mentorStrengths, supportApproach, priorityValue } = parsed.data;

  // Rol uyumu: menti mentör-gücü, mentör menti-ihtiyacı GÖNDEREMEZ (yanlış-rol sinyalini reddet).
  const role = req.auth.role;
  if (role === 'MENTI' && mentorStrengths !== undefined) {
    return res.status(403).json({ error: 'ROL_UYUMSUZ', message: 'Menti mentör gücü gönderemez.' });
  }
  if (role === 'MENTOR' && mentiNeeds !== undefined) {
    return res.status(403).json({ error: 'ROL_UYUMSUZ', message: 'Mentör menti ihtiyacı gönderemez.' });
  }

  // Self-write: yalnız kendi kaydına — id token'dan (req.auth.userId) → IDOR yapısal imkânsız.
  const updated = await prisma.user.update({
    where: { id: req.auth.userId },
    data: {
      ...(mentiNeeds      !== undefined && { mentiNeeds }),
      ...(mentorStrengths !== undefined && { mentorStrengths }),
      ...(supportApproach !== undefined && { supportApproach }),
      ...(priorityValue   !== undefined && { priorityValue }),
    },
    select: {
      id:              true,
      mentiNeeds:      true,
      mentorStrengths: true,
      supportApproach: true,
      priorityValue:   true,
      updatedAt:       true,
    },
  });

  return res.json({ message: 'Tercihlerin kaydedildi.', user: updated });
}

// ─── POST /api/users/disc/submit ─────────────────────────────────────────────

const AnswerSchema = z.object({
  questionId:     z.number().int().refine(
    (id): id is QuestionId => VALID_QUESTION_IDS.has(id),
    { message: 'Geçersiz soru ID\'si.' },
  ),
  selectedOption: z.enum(['A', 'B', 'C', 'D']),
});

const SubmitDiscSchema = z.object({
  answers: z
    .array(AnswerSchema)
    .min(6, 'En az 6 soruyu yanıtlamanız gerekmektedir.')
    .max(8, 'En fazla 8 soru gönderilebilir.')
    .refine(
      (arr) => new Set(arr.map((a) => a.questionId)).size === arr.length,
      { message: 'Her soru yalnızca bir kez yanıtlanabilir.' },
    ),
});

export async function submitDiscTest(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({
      error:   'KIMLIK_DOGRULANMADI',
      message: 'Bu işlem için giriş yapmanız gerekmektedir.',
    });
  }

  const parsed = validateRequest(SubmitDiscSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const result     = calculateDiscResult(parsed.data.answers);
  const resultCard = DISC_RESULT_CARDS[result.dominant];

  // PS-02: confidence olmadan yazılan vektörü scoring.ts/discVectorService.ts YOK sayıyordu
  // (`vector.confidence > 0` → undefined > 0 → false), kullanıcının onboarding cevapları
  // eşleştirmede sessizce atlanıyordu. Persist edilen vektöre gerçek confidence dahil edilir.
  const persistedDiscVector = { ...result.vector, confidence: result.confidence };

  // discResultCard: "Aha Anı" kartı — DB'ye YALNIZ kart alanlarıyla yazılır (AJ-21).
  // Kart peer bakışında (GET /api/users/:id) döndüğü için ham vektör/puan buraya gömülmez;
  // ham vektörün tek kaynağı User.discVector'dır (yalnız self/admin seçiminde döner).
  const discResultCard = {
    ...resultCard,
    dominant:    result.dominant,
    completedAt: new Date().toISOString(),
  };

  const updated = await prisma.user.update({
    where: { id: req.auth.userId },
    data: {
      discType:       result.dominant,
      // AJ-95a: iki psikometrik Json alanı yazımdan ÖNCE doğrulanır (strict: karta ham vektör
      // gömülemez — AJ-21). Geçersizse fırlatır → global hata işleyici günlükler, yazım yapılmaz.
      discVector:     toValidatedJson('discVector', DiscVectorWriteSchema, persistedDiscVector),
      discResultCard: toValidatedJson('discResultCard', DiscResultCardWriteSchema, discResultCard),
    },
    select: {
      id:            true,
      fullName:      true,
      discType:      true,
      discVector:    true,
      discResultCard: true,
      updatedAt:     true,
    },
  });

  return res.json({
    message: `Kişilik profilin hazır! Sen bir ${resultCard!.archetype}sın ${resultCard!.icon}`,
    // Kişinin KENDİ sonuç ekranı "Uyum %" için vektörü kullanır (ResultStep) — yanıt şekli korunur,
    // ham alanlar yalnız bu self yanıtında taşınır, DB'deki karta yazılmaz.
    resultCard: { ...discResultCard, discVector: persistedDiscVector, rawScores: result.scores },
    user: {
      id:         updated.id,
      fullName:   updated.fullName,
      discType:   updated.discType,
      discVector: updated.discVector,
    },
  });
}

// ─── GET /api/users/disc/questions ───────────────────────────────────────────
// Onboarding testinin sorularını döndürür (frontend bunu render eder).
// Seçeneklerin DISC boyutları kasıtlı olarak gizlenir — sonucu öngörmeyi önler.

export async function getDiscQuestions(_req: RequestWithTenant, res: Response) {
  const questions = ONBOARDING_DISC_QUESTIONS.map((q) => ({
    id:   q.id,
    text: q.text,
    options: Object.fromEntries(
      Object.entries(q.options).map(([key, opt]) => [key, opt.text]),
    ),
  }));

  return res.json({ questions, total: questions.length });
}

// ─── PATCH /api/users/me/social ──────────────────────────────────────────────
const SocialProfileSchema = z.object({
  linkedinUrl:  socialUrlSchema('linkedin'),
  instagramUrl: socialUrlSchema('instagram'),
}).strict();

export async function updateSocialProfile(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });
  }

  const parsed = validateRequest(SocialProfileSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const updated = await prisma.user.update({
    where: { id: req.auth.userId },
    data: parsed.data,
    select: { id: true, linkedinUrl: true, instagramUrl: true, avatarUrl: true },
  });

  return res.json(updated);
}
