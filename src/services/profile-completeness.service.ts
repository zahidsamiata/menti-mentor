import { prisma } from '../db.js';
import { config } from '../config.js';
import { parseBigFiveProfile } from './bigFiveProfileService.js';

const CORE_BASE        = 60;
const CONTRIB_FEEDBACK = 2;
const MAX_PERCENT      = 98;

/**
 * Çekirdek profil = kişilik sonucu + en az bir beceri etiketi.
 *
 * SADE (2026-12-20):
 *  - Kişilik sonucu artık onboarding'in GERÇEKTEN ürettiği sinyallerden okunur: SJT arketipi
 *    (UserProfile.archetype) VEYA onboarding DISC sonucu (User.discType) VEYA — bayrak açıkken —
 *    Big Five çekirdek profili (User.bigFiveProfile). Eskiden yalnız arketip aranıyordu; normal
 *    onboarding arketip yazmadığı için mentör kartı kalıcı "Sınırlı" görünüyordu.
 *  - Sektör kodu (industryCode) şartı kaldırıldı: "Diğer" sektörü bilinçli bir cevaptır ve kod
 *    üretmez (taksonomi bileşeni nötr kalır). Şart dururken "Diğer" seçen mentör kalıcı soluk kalıyordu.
 */
function readCore(p: {
  archetype: string | null;
  skillTags: string[];
  user: { discType: string | null; bigFiveProfile: unknown } | null;
}): { hasPersonality: boolean; hasSkills: boolean } {
  const hasBigFive = config.features.bigFiveTestEnabled && parseBigFiveProfile(p.user?.bigFiveProfile ?? null) !== null;
  const hasPersonality = !!p.archetype || !!p.user?.discType || hasBigFive;
  return { hasPersonality, hasSkills: Array.isArray(p.skillTags) && p.skillTags.length > 0 };
}

export type MissingCore = 'PERSONALITY' | 'SKILLS';

export interface CompletenessResult {
  percent: number;
  coreComplete: boolean;
  /** Çekirdeğin eksik parçası; tamamsa null. İkisi de eksikse önce kişilik testi istenir. */
  missingCore: MissingCore | null;
  followupCount: number;
  feedbackCount: number;
  remainingHint: string;
}

export async function computeProfileCompleteness(
  userId: string,
  tenantId: string,
): Promise<CompletenessResult> {
  // UserProfile'da doğrudan tenantId yoktur; user ilişkisi üzerinden izolasyon sağlanır.
  const profile = await prisma.userProfile.findFirst({
    where:  { userId, user: { tenantId } },
    select: {
      id: true, archetype: true, skillTags: true, profileSource: true,
      user: { select: { discType: true, bigFiveProfile: true } },
    },
  });
  if (!profile) throw new Error(`UserProfile not found: ${userId}`);

  const { hasPersonality, hasSkills } = readCore(profile);
  const coreComplete = hasPersonality && hasSkills;
  const missingCore: MissingCore | null = !hasPersonality ? 'PERSONALITY' : !hasSkills ? 'SKILLS' : null;

  // KARAR-36 (a): derinleştirici soru katkısı yok — `answeredFollowup` tablosu hiç açılmadı; eski
  // yer tutucu sorgu her zaman 0 dönüyordu (arşiv: çatı docs/arsiv/silinenler-2026-12-21.md).
  // Yanıt şekli korunur: followupCount = 0.
  const followupCount = 0;

  const feedbackCount = await prisma.matchFeedback.count({ where: { fromUserId: userId } });

  let percent = coreComplete ? CORE_BASE : Math.round(CORE_BASE * 0.5);
  percent += feedbackCount    * CONTRIB_FEEDBACK;
  percent = Math.min(MAX_PERCENT, Math.max(0, Math.round(percent)));

  let remainingHint: string;
  if (!coreComplete) {
    remainingHint = 'Temel profilini tamamla, eşleşmeye başla';
  } else if (percent < 80) {
    remainingHint = 'Birkaç kısa soru daha, eşleşmen keskinleşsin';
  } else if (percent < MAX_PERCENT) {
    remainingHint = 'Neredeyse tamam! Görüşmelerini değerlendir';
  } else {
    remainingHint = 'Profilin çok güçlü 💪';
  }

  return { percent, coreComplete, missingCore, followupCount, feedbackCount, remainingHint };
}
