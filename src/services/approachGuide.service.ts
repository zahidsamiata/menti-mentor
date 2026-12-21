/**
 * I-01 — "karşındakine nasıl yaklaşılır" rehberi: eşleşen tarafların birbirinin ARKETİP KODUNU
 * öğrenmesi (metinler ön yüzde, koda bağlı — 4 mentöre + 4 mentiye).
 *
 * Kim görür: yalnız ONAYLANMIŞ görüşmesi olan çift (S-08 eşleşme kuralıyla aynı durumlar —
 * `MATCH_FORMING_MEETING_STATUSES`). Kimlik oturumdan; kurum izolasyonu görüşmenin tenantId'si.
 * Ne döner: karşı tarafın adı + ana arketip kodu. Boyut puanı, yakın tip ya da ham profil DÖNMEZ
 * (KARAR-60 A; veri minimizasyonu). Karşı tarafın Big Five profili yoksa o kişi listelenmez.
 */
import { prisma } from '../db.js';
import { parseBigFiveProfile } from './bigFiveProfileService.js';
import { classifyArchetype, type ArchetypeCode } from './archetypeClassifier.js';
import { MATCH_FORMING_MEETING_STATUSES } from './meetingMatch.service.js';

export interface ApproachGuideItem {
  counterpartUserId: string;
  counterpartName: string;
  /** Karşı tarafın rolü bu görüşmede: mentör ise kod M1..M4, menti ise m1..m4. */
  counterpartRole: 'MENTOR' | 'MENTI';
  archetype: ArchetypeCode;
}

const PERSON_SELECT = { id: true, fullName: true, bigFiveProfile: true } as const;

export async function listApproachGuides(userId: string, tenantId: string): Promise<ApproachGuideItem[]> {
  const meetings = await prisma.meeting.findMany({
    where: {
      tenantId,
      status: { in: MATCH_FORMING_MEETING_STATUSES },
      OR: [{ mentorUserId: userId }, { mentiUserId: userId }],
    },
    orderBy: [{ startsAt: 'desc' }, { id: 'desc' }],
    take: 50,
    select: { mentorUserId: true, mentor: { select: PERSON_SELECT }, menti: { select: PERSON_SELECT } },
  });

  const seen = new Set<string>();
  const items: ApproachGuideItem[] = [];
  for (const m of meetings) {
    const iAmMentor = m.mentorUserId === userId;
    const other = iAmMentor ? m.menti : m.mentor;
    const counterpartRole = iAmMentor ? 'MENTI' : 'MENTOR';
    if (!other || other.id === userId || seen.has(other.id)) continue;
    seen.add(other.id);
    const ocean = parseBigFiveProfile(other.bigFiveProfile);
    if (!ocean) continue;
    items.push({
      counterpartUserId: other.id,
      counterpartName: other.fullName,
      counterpartRole,
      archetype: classifyArchetype(ocean, counterpartRole).primary,
    });
  }
  return items;
}
