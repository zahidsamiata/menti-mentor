/**
 * KARAR-147 — yeni kurum yöneticisine yol gösteren 5 adımlık kurulum listesi.
 *
 * Adımlar elle işaretlenmez, kurumun verisinden hesaplanır. Yanıt yalnız adım başına var/yok döner
 * (kişi verisi ve sayı yok). "Gizle" tercihi tarayıcıda tutulur; sunucuda alan yok.
 */
import { prisma } from '../db.js';
import { personalityCompletedFilter } from './kpiReport.service.js';
import { CONFIRMED_HELD_WHERE } from './meetingConfirmation.js';

/** Bu kadar mentör testi bitirince adım tamamdır; daha az mentörü olan kurumda hepsi bitirmelidir. */
export const SETUP_MENTOR_TEST_TARGET = 3;

export type SetupStepKey = 'logo' | 'invite_mentors' | 'invite_mentis' | 'mentor_tests' | 'first_meeting';

export interface SetupChecklist {
  steps: { key: SetupStepKey; done: boolean }[];
  completed: boolean;
}

export interface SetupFacts {
  hasLogo: boolean;
  mentors: number;
  mentis: number;
  mentorInvited: boolean;
  mentiInvited: boolean;
  mentorsTested: number;
  meetingsHeld: number;
}

/** Saf: kurum verisinden adımların durumu. */
export function buildSetupChecklist(f: SetupFacts): SetupChecklist {
  const steps: SetupChecklist['steps'] = [
    { key: 'logo',           done: f.hasLogo },
    { key: 'invite_mentors', done: f.mentorInvited || f.mentors > 0 },
    { key: 'invite_mentis',  done: f.mentiInvited || f.mentis > 0 },
    { key: 'mentor_tests',   done: f.mentors > 0 && f.mentorsTested >= Math.min(f.mentors, SETUP_MENTOR_TEST_TARGET) },
    { key: 'first_meeting',  done: f.meetingsHeld > 0 },
  ];
  return { steps, completed: steps.every((s) => s.done) };
}

export async function computeSetupChecklist(tenantId: string): Promise<SetupChecklist> {
  const activeMembers = (role: 'MENTOR' | 'MENTI') => ({
    tenantId, role, isActive: true, user: { isActive: true, approvalStatus: 'APPROVED' as const },
  });
  const mentorWhere = activeMembers('MENTOR');
  // Yalnız kişiye özel davet sayılır: toplu bağlantıları kayıt sihirbazı kendiliğinden oluşturur, var
  // olmaları kimsenin davet edildiğini göstermez. Toplu bağlantıda kanıt, ilk kişinin katılmasıdır.
  const personalInvites = (role: 'MENTOR' | 'MENTI') =>
    prisma.invitationLink.count({ where: { tenantId, role, revokedAt: null, email: { not: null } } });
  const [tenant, mentors, mentis, mentorInvites, mentiInvites, mentorsTested, meetingsHeld] = await Promise.all([
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { logoUrl: true } }),
    prisma.tenantMembership.count({ where: mentorWhere }),
    prisma.tenantMembership.count({ where: activeMembers('MENTI') }),
    personalInvites('MENTOR'),
    personalInvites('MENTI'),
    prisma.tenantMembership.count({
      where: { ...mentorWhere, user: { ...mentorWhere.user, ...personalityCompletedFilter() } },
    }),
    prisma.meeting.count({ where: { tenantId, ...CONFIRMED_HELD_WHERE } }),
  ]);
  return buildSetupChecklist({
    hasLogo: Boolean(tenant?.logoUrl),
    mentors, mentis, mentorsTested, meetingsHeld,
    mentorInvited: mentorInvites > 0,
    mentiInvited: mentiInvites > 0,
  });
}
