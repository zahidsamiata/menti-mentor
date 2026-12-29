/**
 * Platform yöneticisi: bütün kurumlarda kişi arama, kişi sayfası, askı, hatırlatma ve kayıtlı
 * kimlik açma. Yetki: `platformRoutes` → `requirePlatformAdmin`.
 *
 * Gizlilik kararı (PO 2026-12-29): e-posta ve şikayette adı geçenler varsayılan olarak kapalıdır;
 * tek tek, düğmeyle ve ÖNCE iz kaydına yazılarak açılır. Mesaj, kişilik sonucu ve notlar açılamaz.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { validateRequest } from '../middleware/validate.js';
import { sendMentorResponseReminderEmail, sendPendingMeetingReminderEmail } from '../services/emailService.js';
import { checkSuspensionAllowed, setUserActive } from '../services/memberSuspension.js';
import { MENTOR_REMINDER_CONFIG, daysWaiting } from '../services/mentorResponseReminder.js';
import { recordNudge, sendNudge, wasRecentlyNudged } from '../services/nudgeService.js';
import { getRecentActivity } from '../services/platformActivity.service.js';
import { PLATFORM_ACTOR, auditPlatformAction, recordPlatformReveal } from '../services/platformAudit.js';
import { getTenantComparison } from '../services/platformComparison.service.js';
import {
  NOT_CLOSED_ACCOUNT, findReminderTarget, getPersonDetail, searchPeople, type ReminderTarget,
} from '../services/platformPeople.service.js';

const PERSON_NOT_FOUND = { error: 'NOT_FOUND', message: 'Kişi bulunamadı.' } as const;

const SearchSchema = z.object({
  query:    z.string().trim().max(200).optional(),
  tenantId: z.string().trim().min(1).max(64).optional(),
  role:     z.enum(['ADMIN', 'MENTOR', 'MENTI']).optional(),
  status:   z.enum(['STUCK', 'SUSPENDED', 'WAITING_APPROVAL']).optional(),
  page:     z.number().int().min(1).max(1000).default(1),
});

// POST /api/platform/people/search
// Neden POST: aranan ad ya da e-posta URL'de taşınsaydı erişim kayıtlarına düşerdi.
export async function searchPlatformPeople(req: Request, res: Response) {
  const parsed = validateRequest(SearchSchema, req.body ?? {}, res);
  if (!parsed.success) return parsed.response;

  const result = await searchPeople(parsed.data);
  const { query, ...filters } = parsed.data;
  await auditPlatformAction('SEARCH_PEOPLE', req, { ...filters, hasQuery: Boolean(query), count: result.items.length });
  return res.json({ ...result, page: parsed.data.page });
}

// GET /api/platform/people/:userId
export async function getPlatformPerson(req: Request, res: Response) {
  const person = await getPersonDetail(req.params['userId'] as string);
  if (!person) return res.status(404).json(PERSON_NOT_FOUND);
  await auditPlatformAction('VIEW_PERSON', req, { targetType: 'USER', targetId: person.id });
  return res.json(person);
}

// POST /api/platform/people/:userId/reveal-email
export async function revealPersonEmail(req: Request, res: Response) {
  const user = await prisma.user.findFirst({
    where: { id: req.params['userId'] as string, ...NOT_CLOSED_ACCOUNT },
    select: { id: true, email: true },
  });
  if (!user) return res.status(404).json(PERSON_NOT_FOUND);
  await recordPlatformReveal('REVEAL_PERSON_EMAIL', req, 'USER', user.id);
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ email: user.email });
}

// POST /api/platform/user-reports/:id/reveal
export async function revealReportParties(req: Request, res: Response) {
  const party = { select: { id: true, fullName: true } };
  const report = await prisma.userReport.findUnique({
    where: { id: req.params['id'] as string },
    select: { id: true, reporter: party, target: party },
  });
  if (!report) return res.status(404).json({ error: 'NOT_FOUND', message: 'Şikayet bulunamadı.' });
  await recordPlatformReveal('REVEAL_REPORT_PARTIES', req, 'USER_REPORT', report.id);
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ reporter: report.reporter, target: report.target });
}

async function setPersonActive(req: Request, res: Response, active: boolean) {
  const user = await prisma.user.findFirst({
    where: { id: req.params['userId'] as string, ...NOT_CLOSED_ACCOUNT },
    select: {
      id: true, tenantId: true, isActive: true, approvalStatus: true,
      memberships: { where: { role: 'ADMIN', isActive: true }, select: { tenantId: true } },
    },
  });
  if (!user) return res.status(404).json(PERSON_NOT_FOUND);
  // Kurum yöneticisinin askı ucuyla (memberSuspensionController) aynı kurallar.
  if (user.approvalStatus === 'REJECTED') {
    return res.status(409).json({ error: 'KULLANICI_REDDEDILDI', message: 'Reddedilmiş başvuru askıya alınamaz ya da açılamaz.' });
  }
  if (user.isActive === active) {
    return res.status(409).json({ error: 'DURUM_AYNI', message: active ? 'Kişi zaten etkin.' : 'Kişi zaten askıda.' });
  }
  if (!active) {
    // Askı kişi-geneldir: yönetici olduğu HİÇBİR kurum yöneticisiz kalmamalı.
    for (const { tenantId } of user.memberships) {
      const check = await checkSuspensionAllowed(undefined, user.id, tenantId);
      if (!check.ok) return res.status(check.status).json({ error: check.error, message: check.message });
    }
  }
  await setUserActive(user.id, user.tenantId, active);
  await auditPlatformAction(active ? 'REACTIVATE_PERSON' : 'SUSPEND_PERSON', req, { targetType: 'USER', targetId: user.id });
  return res.json({ ok: true, isActive: active });
}

// POST /api/platform/people/:userId/suspend
export function suspendPerson(req: Request, res: Response) {
  return setPersonActive(req, res, false);
}

// POST /api/platform/people/:userId/reactivate
export function reactivatePerson(req: Request, res: Response) {
  return setPersonActive(req, res, true);
}

async function remindMentor(request: Extract<ReminderTarget, { kind: 'MENTOR' }>['request']): Promise<boolean> {
  // eslint-disable-next-line no-restricted-syntax -- mentör kimliği sunucuda bulunan bekleyen talepten gelir
  const mentor = await prisma.user.findUniqueOrThrow({
    where: { id: request.mentorUserId },
    select: { email: true, fullName: true },
  });
  const reminderNo = daysWaiting(request.createdAt, new Date()) >= MENTOR_REMINDER_CONFIG.reminder2AfterDays ? 2 : 1;
  const recipient = { toEmail: mentor.email, mentorName: mentor.fullName, reminderNo } as const;
  const delivered = request.startsAt
    ? await sendPendingMeetingReminderEmail({ ...recipient, scheduledAt: request.startsAt })
    : await sendMentorResponseReminderEmail({ ...recipient, conversationId: request.id });
  // Günlük otomatik hatırlatma aynı e-postayı bir daha göndermesin.
  if (delivered && !request.startsAt) {
    await prisma.conversation.update({
      where: { id: request.id },
      data: reminderNo === 1 ? { mentorReminder1SentAt: new Date() } : { mentorReminder2SentAt: new Date() },
      select: { id: true },
    });
  }
  await recordNudge({
    tenantId: request.tenantId, targetUserId: request.mentorUserId, byUserId: PLATFORM_ACTOR, kind: 'MENTOR_REPLY', delivered,
  });
  return delivered;
}

// POST /api/platform/people/:userId/remind — yanıt bekleyen mentinin mentörüne ya da kişinin kendisine.
export async function remindPerson(req: Request, res: Response) {
  const found = await findReminderTarget(req.params['userId'] as string);
  if (!found) return res.status(404).json(PERSON_NOT_FOUND);
  const { person, target } = found;
  if (!target) {
    return res.status(409).json({ error: 'HATIRLATMA_GEREKSIZ', message: 'Bu kişi şu an hatırlatma gereken bir adımda değil.' });
  }
  const tenantId = target.kind === 'MENTOR' ? target.request.tenantId : target.tenantId;
  const recipientId = target.kind === 'MENTOR' ? target.request.mentorUserId : person.id;
  // Kurum yöneticisinin hatırlatmasıyla ORTAK sınır: kişi aynı gün iki yerden e-posta almasın.
  if (await wasRecentlyNudged(tenantId, recipientId)) {
    return res.status(429).json({ error: 'COK_SIK', message: 'Bu kişiye son 24 saatte hatırlatma gönderildi. Yarın yeniden deneyin.' });
  }
  const delivered = target.kind === 'MENTOR'
    ? await remindMentor(target.request)
    : await sendNudge({
        tenantId, targetUserId: person.id, targetEmail: person.email, targetName: person.fullName,
        byUserId: PLATFORM_ACTOR, tenantName: target.tenantName, kind: 'PASSIVE',
      });
  await auditPlatformAction('REMIND_PERSON', req, { targetType: 'USER', targetId: recipientId, targetTenantId: tenantId, delivered });
  if (!delivered) {
    return res.status(502).json({ error: 'EPOSTA_GONDERILEMEDI', message: 'E-posta gönderilemedi. Biraz sonra yeniden deneyin.' });
  }
  return res.json({ ok: true });
}

// GET /api/platform/comparison
export async function getPlatformComparison(req: Request, res: Response) {
  const comparison = await getTenantComparison();
  await auditPlatformAction('VIEW_COMPARISON', req, { count: comparison.tenants.length });
  return res.json(comparison);
}

// GET /api/platform/activity
export async function getPlatformActivity(req: Request, res: Response) {
  const items = await getRecentActivity();
  await auditPlatformAction('VIEW_ACTIVITY', req, { count: items.length });
  return res.json({ items });
}
