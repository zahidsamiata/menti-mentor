import { z } from 'zod';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { prisma } from '../db.js';
import { resolveCrossTenantTarget } from '../services/tenantSharing.js';
import { isPairBlockedInTenants } from '../services/pairBlockGuard.js';
import { notifyMatchRequestReceived, notifyConversationRejected } from '../services/notificationService.js';
import { sendNewChatMessageEmail } from '../services/emailService.js';
import { validateRequest } from '../middleware/validate.js';
import { USER_CONTACT_SELECT } from '../utils/userSelect.js';
import { ACTIVE_MEMBERSHIP_ROLES_SELECT, roleInTenant } from '../services/membership.js';
import {
  MESSAGE_KIND,
  MESSAGE_KINDS,
  timeProposalIssues,
  canSendKind,
  previewPrefix,
} from '../services/timeProposal.js';

// Chat v1 — menti↔mentör talep mesajlaşma.
// Güvenlik sınırı KATILIMCIDIR (tenant değil): shared-pool'da taraflar farklı
// tenant'ta olabilir. Her endpoint çağıranın O konuşmanın tarafı (mentor/menti)
// veya aynı-tenant admin olduğunu doğrular; değilse 404 (varlık ifşasını gizle).
// PII: mesaj içeriği (content) ASLA log'a yazılmaz (backend CLAUDE.md).

const MESSAGE_MAX = 2000;
const PREVIEW_LEN = 90;

// F-27: inbox sayfalama — sınırsız N+1'i sayfa boyutuyla sınırlar. Saf, test edilebilir.
export const CONVERSATION_PAGE_DEFAULT = 30;
export const CONVERSATION_PAGE_MAX = 100;
export function parseConversationPagination(limitRaw: unknown, offsetRaw: unknown): { limit: number; offset: number } {
  const l = Number(limitRaw);
  const o = Number(offsetRaw);
  const limit = Number.isFinite(l) ? Math.min(Math.max(Math.trunc(l), 1), CONVERSATION_PAGE_MAX) : CONVERSATION_PAGE_DEFAULT;
  const offset = Number.isFinite(o) && o > 0 ? Math.trunc(o) : 0;
  return { limit, offset };
}

const MessageSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, 'Mesaj boş olamaz.')
    .max(MESSAGE_MAX, `Mesaj en fazla ${MESSAGE_MAX} karakter olabilir.`),
});

// AN-27: mesaj gönderme ucu yapılandırılmış "zaman önerisi"ni de taşır (yeni uç açılmadı).
// kind yoksa davranış eskisiyle BİREBİR aynı (sıradan mesaj). kind='TIME_PROPOSAL' ise
// message = gerekçe (reasonMin..reasonMax) + proposedStartAt zorunlu, ileri ve makul aralıkta.
const SendMessageSchema = MessageSchema.extend({
  kind: z.enum(MESSAGE_KINDS).optional(),
  proposedStartAt: z.iso.datetime({ offset: true }).optional(),
}).superRefine((v, ctx) => {
  for (const issue of timeProposalIssues(v, new Date())) {
    ctx.addIssue({ code: 'custom', path: [issue.path], message: issue.message });
  }
});

/** 400 yanıtına kullanıcıya gösterilecek tek Türkçe cümle (ilk hata). */
function firstIssueMessage(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Geçersiz istek.';
}

const StartSchema = MessageSchema.extend({
  // Menti bir mentöre zorunlu ilk mesajla konuşma açar (hemen açık, kabul adımı yok).
  mentorUserId: z.string().min(5),
});

// U-18: ret ucu gövde ALMAZ — ret sebebi bilerek hiçbir yere yazılmaz (KARAR-22 B). `strict` →
// gövdede `reason` vb. bir alan gönderilirse 400 (sessizce yutulmaz, istemci yanlış varsayım kurmaz).
const RejectBodySchema = z.object({}).strict();
const ConversationIdParamsSchema = z.object({ id: z.string().trim().min(1).max(64) });

/** Reddedilmiş konuşmaya yazma girişimine verilen tek yanıt (startConversation + sendMessage). */
function sendConversationRejected(res: Response) {
  return res.status(409).json({
    error: 'CONVERSATION_REJECTED',
    message: 'Bu konuşmaya artık mesaj gönderilemiyor.',
  });
}

type ConvoCore = {
  id: string;
  tenantId: string;
  mentorUserId: string;
  mentiUserId: string;
  mentorLastReadAt: Date | null;
  mentiLastReadAt: Date | null;
};

type Side = 'mentor' | 'menti';

function sideOf(convo: Pick<ConvoCore, 'mentorUserId' | 'mentiUserId'>, userId: string): Side | null {
  if (convo.mentorUserId === userId) return 'mentor';
  if (convo.mentiUserId === userId) return 'menti';
  return null;
}

function lastReadForSide(convo: ConvoCore, side: Side): Date | null {
  return side === 'mentor' ? convo.mentorLastReadAt : convo.mentiLastReadAt;
}

/** Katılımcı VEYA konuşmanın tenant'ında ADMIN erişebilir. */
function canAccess(convo: ConvoCore, req: RequestWithTenant): boolean {
  if (!req.auth) return false;
  if (sideOf(convo, req.auth.userId)) return true;
  return req.auth.role === 'ADMIN' && req.tenant.tenantId === convo.tenantId;
}

function preview(content: string): string {
  const t = content.trim();
  return t.length > PREVIEW_LEN ? `${t.slice(0, PREVIEW_LEN)}…` : t;
}

const counterpartSelect = { id: true, fullName: true, avatarUrl: true, role: true } as const;

const otherSide = (side: Side): Side => (side === 'mentor' ? 'menti' : 'mentor');

/**
 * Okundu-bazlı e-posta bildirimi. Alıcının bu konuşmada okunmamış mesajı YOKKEN
 * (yani güncelken) gelen ilk yeni mesajda mail atılır; zaten okunmamışı varsa
 * (mail zaten gitmiş) tekrar atılmaz. Alıcı okuyunca (lastReadAt güncellenince)
 * sıfırlanır, sonraki mesajda tekrar atılır. Zaman-cooldown DEĞİL, okundu-bazlı.
 *
 * YENİ mesaj OLUŞTURULMADAN ÖNCE çağrılmalı — unread sayımı önceki durumu yansıtsın.
 * PII: mail içeriğine mesaj METNİ konmaz (yalnızca gönderen adı + "yeni mesaj").
 */
async function emailRecipientIfCaughtUp(
  convo: ConvoCore,
  recipientSide: Side,
  senderName: string,
): Promise<void> {
  const recipientId = recipientSide === 'mentor' ? convo.mentorUserId : convo.mentiUserId;
  const recipientLastRead = lastReadForSide(convo, recipientSide);
  const unreadBefore = await prisma.message.count({
    where: {
      conversationId: convo.id,
      senderUserId: { not: recipientId },
      ...(recipientLastRead ? { createdAt: { gt: recipientLastRead } } : {}),
    },
  });
  if (unreadBefore > 0) return; // zaten okunmamış var → tekrar mail atma
  // eslint-disable-next-line no-restricted-syntax -- alıcı kimliği doğrulanmış konuşmanın tarafıdır (paylaşılan havuzda başka kurumda olabilir); yalnız iletişim alanları, e-posta bildirimi için
  const recipient = await prisma.user.findUnique({
    where: { id: recipientId },
    select: USER_CONTACT_SELECT,
  });
  if (!recipient) return;
  void sendNewChatMessageEmail({
    toEmail: recipient.email,
    recipientName: recipient.fullName,
    senderName,
  });
}

// ─── POST /api/conversations — menti konuşma başlatır (zorunlu ilk mesaj) ──────
export async function startConversation(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }
  const parsed = validateRequest(StartSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const mentiId = req.auth.userId;
  const tenantId = req.tenant.tenantId;

  // Talep sahibi = kimliği doğrulanmış menti (body'den değil — IDOR önleme), kendi tenant'ında aktif.
  const menti = await prisma.user.findFirst({
    where: { id: mentiId, tenantId, isActive: true },
    select: { id: true },
  });
  if (!menti) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  }

  // Hedef mentör başka tenant'ta olabilir (shared pool). findUnique RLS'ten muaftır (bkz. db.ts);
  // ardından resolveCrossTenantTarget paylaşım iznini zorlar — guard olmadan herhangi bir tenant'ın
  // mentörüne konuşma açılabilirdi. AJ-103: paylaşım kapısı rol/aktiflik kontrolünden ÖNCE ve
  // "hedef yok" ile AYNI yanıtı verir → paylaşımı kapalı kurumdaki kişinin durumu sızmaz.
  // eslint-disable-next-line no-restricted-syntax -- kurumlar arası erişim (paylaşılan havuz), ardından resolveCrossTenantTarget paylaşım iznini zorlar
  const mentorRow = await prisma.user.findUnique({
    where: { id: parsed.data.mentorUserId },
    select: { id: true, isActive: true, tenantId: true, ...ACTIVE_MEMBERSHIP_ROLES_SELECT },
  });
  const mentor = await resolveCrossTenantTarget(mentorRow, tenantId);
  // AJ-105: "mentör mü" erişimin verildiği kurumdaki (hedefin ana kurumu) üyelikten — User.role değil.
  if (!mentor || roleInTenant(mentor.memberships, mentor.tenantId) !== 'MENTOR' || !mentor.isActive) {
    return res.status(400).json({ error: 'TARGET', message: 'Hedef kullanıcı aktif bir mentör olmalıdır.' });
  }

  // KR-19: idari blok kontrolü — taraflardan HERHANGİ BİRİNİN tenant'ında (menti veya
  // mentörün home tenant'ı) bu çift bloklanmışsa konuşma başlatılamaz. Cross-tenant
  // (shared pool) senaryosunda blok hangi tarafın admin'i koyduysa o tarafta durabilir,
  // bu yüzden İKİ tenant da kontrol edilir. Aynı kural eşleşme isteği (requestController),
  // randevu talebi (meetingController.bookMeeting, AJ-54) ve liste sıralaması
  // (matching.ts buildListBlockedSet — havuz kurumlarının blokları dahil) için de geçerlidir.
  // Varlık ifşası YOK: blok bilgisi kullanıcıya sızdırılmaz, jenerik hata döner.
  // Varsayım (AJ-100): istek kurumu = mentinin ana kurumu. Neden güvenli: menti yukarıda
  // `tenantId: istek kurumu` ile bulundu (yalnız üye olan menti 404 alır), ana kurumu ayrıca
  // okunmaz. Randevu talebi (bookMeeting) bunu sorguyla zorlamadığı için orada ayrıca okunur.
  if (await isPairBlockedInTenants([tenantId, mentor.tenantId], mentiId, mentor.id)) {
    return res.status(403).json({
      error: 'ISLEM_YAPILAMIYOR',
      message: 'Bu işlem şu anda gerçekleştirilemiyor.',
    });
  }

  // Bir menti↔mentör çifti için tek konuşma. Yoksa oluştur (+ MatchRequest'e bağla);
  // varsa mevcut konuşmaya yeni mesaj ekle (idempotent — tekrar "talep" konuşmayı çoğaltmaz).
  let convo = await prisma.conversation.findUnique({
    where: { mentorUserId_mentiUserId: { mentorUserId: mentor.id, mentiUserId: mentiId } },
  });
  // U-18: mentör bu çifti reddettiyse konuşma kapalıdır — "yeniden başlat" ile aynı satıra mesaj
  // eklenip ret etkisiz kılınamaz (sendMessage ile AYNI kural). KR-19 blok kontrolünden SONRA:
  // bloklu çift ret bilgisini hiç görmez.
  if (convo?.rejectedAt) return sendConversationRejected(res);
  let isNew = false;
  if (!convo) {
    const matchRequest = await prisma.matchRequest.create({
      data: { tenantId, requesterUserId: mentiId, targetType: 'USER', targetId: mentor.id },
    });
    convo = await prisma.conversation.create({
      data: { tenantId, mentorUserId: mentor.id, mentiUserId: mentiId, matchRequestId: matchRequest.id },
    });
    isNew = true;
  }

  // Okundu-bazlı e-posta (mesaj oluşmadan ÖNCE): mentör güncelse ilk okunmamışta mail.
  await emailRecipientIfCaughtUp(convo, 'mentor', req.auth.fullName);

  const msg = await prisma.message.create({
    data: { conversationId: convo.id, senderUserId: mentiId, content: parsed.data.message },
  });
  // Gönderen kendi mesajını okumuş sayılır → menti tarafı unread=0.
  await prisma.conversation.update({
    where: { id: convo.id },
    data: { lastMessageAt: msg.createdAt, mentiLastReadAt: msg.createdAt },
  });

  // Mentöre anlık bildirim (yeni konuşma). Devam eden mesajlarda in-app unread'den türetilir.
  if (isNew) void notifyMatchRequestReceived(mentor.id, tenantId);

  return res.status(201).json({
    conversation: { id: convo.id },
    message: { id: msg.id, senderUserId: msg.senderUserId, content: msg.content, createdAt: msg.createdAt },
  });
}

// ─── POST /api/conversations/:id/messages — mesaj gönder (katılımcı) ───────────
export async function sendMessage(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }
  const parsed = validateRequest(SendMessageSchema, req.body, res, { message: firstIssueMessage });
  if (!parsed.success) return parsed.response;
  const kind = parsed.data.kind ?? null;

  const convo = await prisma.conversation.findUnique({ where: { id: req.params['id'] as string } });
  if (!convo) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Konuşma bulunamadı.' });
  }
  // Yalnız konuşmanın tarafları yazabilir (admin dahil değil). Değilse 404 — varlık ifşasını gizle.
  const side = sideOf(convo, req.auth.userId);
  if (!side) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Konuşma bulunamadı.' });
  }
  // U-18: reddedilen konuşma kapalıdır — ne mentör ne menti yeni mesaj yazabilir. Taraflık yukarıda
  // doğrulandı → 409 varlık ifşa etmez.
  if (convo.rejectedAt) return sendConversationRejected(res);
  // AN-27: zaman önerisini yalnız konuşmanın MENTİ tarafı gönderir (KARAR-53). Taraflık yukarıda
  // doğrulandı → 403 varlık ifşa etmez.
  if (!canSendKind(side, kind)) {
    return res.status(403).json({
      error: 'YALNIZ_MENTI',
      message: 'Zaman önerisini yalnız menti gönderebilir.',
    });
  }

  // KR-19b: idari blok, blok KONMADAN ÖNCE açılmış konuşmada da mesajlaşmayı durdurur
  // (önceden yalnız startConversation kontrol ediyordu — K5-Y2 denetimi). startConversation ile
  // AYNI kural: konuşmanın tenant'ı + iki tarafın home tenant'ı; blok yön bağımsız. Taraflık
  // yukarıda doğrulandığı için 403 varlık ifşa etmez; jenerik metin, blok bilgisi sızmaz.
  // Okuma (getMessages/listConversations) bilinçli olarak açık bırakıldı — ürün kararı.
  const [mentorUser, mentiUser] = await Promise.all([
    // eslint-disable-next-line no-restricted-syntax -- taraflığı doğrulanmış konuşmanın mentörünün ana kurumu (başka kurumda olabilir); yalnız tenantId + isActive seçilir
    prisma.user.findUnique({ where: { id: convo.mentorUserId }, select: { tenantId: true, isActive: true } }),
    // eslint-disable-next-line no-restricted-syntax -- taraflığı doğrulanmış konuşmanın mentisinin ana kurumu (başka kurumda olabilir); yalnız tenantId + isActive seçilir
    prisma.user.findUnique({ where: { id: convo.mentiUserId }, select: { tenantId: true, isActive: true } }),
  ]);
  const blocked = await isPairBlockedInTenants(
    [convo.tenantId, mentorUser?.tenantId, mentiUser?.tenantId],
    convo.mentorUserId,
    convo.mentiUserId,
  );
  if (blocked) {
    return res.status(403).json({
      error: 'ISLEM_YAPILAMIYOR',
      message: 'Bu işlem şu anda gerçekleştirilemiyor.',
    });
  }

  // Askıdaki ya da hesabını kapatmış kişi mesajı hiç göremez; "gönderildi" demek yanıltıcı olur
  // (startConversation da aktif olmayan mentörü reddeder). Neden belirtilmez.
  const recipient = side === 'mentor' ? mentiUser : mentorUser;
  if (!recipient?.isActive) {
    return res.status(409).json({
      error: 'ALICI_PASIF',
      message: 'Bu kişi şu anda mesaj alamıyor.',
    });
  }

  // Okundu-bazlı e-posta (mesaj oluşmadan ÖNCE): alıcı güncelse ilk okunmamışta mail.
  await emailRecipientIfCaughtUp(convo, otherSide(side), req.auth.fullName);

  const msg = await prisma.message.create({
    data: {
      conversationId: convo.id,
      senderUserId: req.auth.userId,
      content: parsed.data.message,
      ...(kind === MESSAGE_KIND.TIME_PROPOSAL && parsed.data.proposedStartAt
        ? { kind, proposedStartAt: new Date(parsed.data.proposedStartAt) }
        : {}),
    },
  });
  const readField = side === 'mentor'
    ? { mentorLastReadAt: msg.createdAt }
    : { mentiLastReadAt: msg.createdAt };
  await prisma.conversation.update({
    where: { id: convo.id },
    data: { lastMessageAt: msg.createdAt, ...readField },
  });

  return res.status(201).json({
    message: {
      id: msg.id,
      senderUserId: msg.senderUserId,
      content: msg.content,
      kind: msg.kind,
      proposedStartAt: msg.proposedStartAt,
      createdAt: msg.createdAt,
    },
  });
}

// ─── GET /api/conversations — kullanıcının inbox'ı (+ unread) ──────────────────
export async function listConversations(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }
  const me = req.auth.userId;

  // F-27: sayfalama — eskiden TÜM konuşmalar çekiliyor ve her biri için ayrı count+findFirst
  // (sınırsız N+1). Sayfa boyutuyla sınırlanır; per-konuşma sorgu sayısı en fazla sayfa boyutu kadar.
  const where = { OR: [{ mentorUserId: me }, { mentiUserId: me }] };
  const { limit, offset } = parseConversationPagination(req.query['limit'], req.query['offset']);

  const [total, convos] = await Promise.all([
    prisma.conversation.count({ where }),
    prisma.conversation.findMany({
      where,
      // AJ-107: `lastMessageAt` benzersiz değil (aynı anda gelen iki mesaj) — ikincil anahtar
      // `id` olmadan eşit damgalı satırların sırası sorgudan sorguya değişebilir ve offset
      // sayfalamasında sayfa sınırında bir konuşma iki kez gelir, bir diğeri hiç gelmez.
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      include: { mentor: { select: counterpartSelect }, menti: { select: counterpartSelect } },
      take: limit,
      skip: offset,
    }),
  ]);

  // AJ-06: eskiden sayfadaki HER konuşma için ayrı unread-count + son-mesaj sorgusu vardı
  // (sayfa boyutuyla orantılı N+1). Şimdi sayfa başına sabit 2 sorgu:
  //  1) unread — her konuşmanın KENDİ eşiğine (lastReadForSide) göre OR koşuluyla groupBy;
  //     eşik konuşmadan konuşmaya FARKLI olduğu için tek WHERE'le sayılamaz, bu yüzden her
  //     konuşma kendi koşuluyla OR'a eklenir; count tek groupBy sorgusunda toplanır.
  //  2) son mesaj — ham SQL `DISTINCT ON` (Postgres). ⚠️ Prisma'nın `findMany({ distinct })`
  //     API'si `nativeDistinct` preview flag'i AÇIK OLMADAN (bu şemada kapalı — previewFeatures
  //     yok, schema.prisma'ya DOKUNULMADI) SQL'e `DISTINCT ON` olarak inmez; eşleşen TÜM satırları
  //     (mesaj içerikleriyle) belleğe çekip uygulama katmanında filtreler — uzun sohbetlerde eski
  //     N+1'den daha kötü sonuç verir (bağımsız inceleme, PR #174 yorumu). Bu yüzden burada
  //     Prisma.sql + Prisma.join ile parametreli ham SQL kullanılır (string birleştirme YOK →
  //     enjeksiyon riski yok); Postgres DISTINCT ON'u index'le (`@@index([conversationId, createdAt])`)
  //     sunucu tarafında, satır satır belleğe çekmeden uygular.
  // Sayfa boş ise hiç sorgu atılmaz.
  const convoIds = convos.map((c) => c.id);

  const unreadGroups = convoIds.length === 0
    ? []
    : await prisma.message.groupBy({
        by: ['conversationId'],
        where: {
          OR: convos.map((c) => {
            const side = sideOf(c, me)!;
            const lastRead = lastReadForSide(c, side);
            return {
              conversationId: c.id,
              senderUserId: { not: me },
              ...(lastRead ? { createdAt: { gt: lastRead } } : {}),
            };
          }),
        },
        _count: { _all: true },
      });
  const unreadByConvo = new Map(unreadGroups.map((g) => [g.conversationId, g._count._all]));

  const lastMessages = convoIds.length === 0
    ? []
    : await prisma.$queryRaw<Array<{ conversationId: string; content: string; kind: string | null }>>(
        Prisma.sql`
          SELECT DISTINCT ON ("conversationId") "conversationId", "content", "kind"
          FROM "Message"
          WHERE "conversationId" IN (${Prisma.join(convoIds)})
          ORDER BY "conversationId", "createdAt" DESC
        `,
      );
  const lastByConvo = new Map(lastMessages.map((m) => [m.conversationId, m]));

  const items = convos.map((c) => {
    const side = sideOf(c, me)!;
    const last = lastByConvo.get(c.id) ?? null;
    const counterpart = side === 'mentor' ? c.menti : c.mentor;
    return {
      id: c.id,
      counterpart,
      lastMessagePreview: last ? `${previewPrefix(last.kind)}${preview(last.content)}` : null,
      lastMessageAt: c.lastMessageAt,
      unread: unreadByConvo.get(c.id) ?? 0,
      // U-18: gelen kutusunda "kapandı" işareti için (ret sebebi yok — yalnız an).
      rejectedAt: c.rejectedAt,
    };
  });

  return res.json({ items, total, limit, offset });
}

// ─── GET /api/conversations/:id/messages — thread (kronolojik) ─────────────────
export async function getMessages(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }
  const convo = await prisma.conversation.findUnique({
    where: { id: req.params['id'] as string },
    include: { mentor: { select: counterpartSelect }, menti: { select: counterpartSelect } },
  });
  if (!convo) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Konuşma bulunamadı.' });
  }
  // IDOR: yalnız taraflar veya aynı-tenant admin. Yetkisizde 404 (PII varlık ifşasını gizle).
  if (!canAccess(convo, req)) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Konuşma bulunamadı.' });
  }

  const messages = await prisma.message.findMany({
    where: { conversationId: convo.id },
    orderBy: { createdAt: 'asc' },
    select: { id: true, senderUserId: true, content: true, kind: true, proposedStartAt: true, createdAt: true },
  });
  const side = sideOf(convo, req.auth.userId);
  const counterpart = side === 'mentor' ? convo.menti : side === 'menti' ? convo.mentor : null;

  return res.json({
    id: convo.id,
    mentor: convo.mentor,
    menti: convo.menti,
    counterpart,
    rejectedAt: convo.rejectedAt,
    messages,
  });
}

// ─── POST /api/conversations/:id/reject — mentör mesaj talebini nazikçe reddeder (U-18) ─
// KARAR-97 EVET · KARAR-22 B: ret sebebi alınmaz/saklanmaz/gösterilmez; mentiye frontend'te sabit
// nazik metin gösterilir. "Alternatif mentör" akışı BİLEREK yok. Match satırı YAZILMAZ.
// Yetki: kimlik OTURUMDAN (req.auth.userId), gövdeden DEĞİL. Yalnız konuşmanın MENTÖRÜ reddeder;
// menti / admin / başka mentör / yabancı → 404 (komşu sendMessage/markRead ile AYNI desen, varlık
// ifşası yok). Kurum sınırı: istek kurumu konuşmanın kurumu ya da mentörün ana kurumu olmalı
// (paylaşılan havuzda mentör kendi kurumundan gelir); başka kurum bağlamından gelen istek 404.
export async function rejectConversation(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }
  const params = validateRequest(ConversationIdParamsSchema, req.params, res);
  if (!params.success) return params.response;
  const body = validateRequest(RejectBodySchema, req.body ?? {}, res);
  if (!body.success) return body.response;

  const me = req.auth.userId;
  const notFound = () => res.status(404).json({ error: 'NOT_FOUND', message: 'Konuşma bulunamadı.' });

  const convo = await prisma.conversation.findUnique({
    where: { id: params.data.id },
    select: { id: true, tenantId: true, mentorUserId: true, mentiUserId: true, rejectedAt: true },
  });
  if (!convo || sideOf(convo, me) !== 'mentor') return notFound();

  if (req.tenant.tenantId !== convo.tenantId) {
    // eslint-disable-next-line no-restricted-syntax -- çağıran bu konuşmanın mentörü (yukarıda doğrulandı); yalnız ana kurumu okunur, kurum bağlamı kontrolü için
    const mentorHome = await prisma.user.findUnique({ where: { id: me }, select: { tenantId: true } });
    if (mentorHome?.tenantId !== req.tenant.tenantId) return notFound();
  }

  // Atomik + idempotent: yalnız henüz reddedilmemişse yazar (eşzamanlı iki istekte tek yazım ve
  // tek bildirim). Zaten reddedilmişse mevcut an aynen döner (tekrar hata DEĞİL).
  const now = new Date();
  const { count } = await prisma.conversation.updateMany({
    where: { id: convo.id, mentorUserId: me, rejectedAt: null },
    data: { rejectedAt: now },
  });
  if (count === 0) {
    const current = await prisma.conversation.findUnique({
      where: { id: convo.id },
      select: { id: true, rejectedAt: true },
    });
    if (!current?.rejectedAt) return notFound();
    return res.json({ conversation: { id: current.id, rejectedAt: current.rejectedAt } });
  }

  void notifyConversationRejected(convo.mentiUserId, convo.tenantId);
  return res.json({ conversation: { id: convo.id, rejectedAt: now } });
}

// ─── POST /api/conversations/:id/read — okundu işaretle ────────────────────────
export async function markRead(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }
  const convo = await prisma.conversation.findUnique({ where: { id: req.params['id'] as string } });
  if (!convo) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Konuşma bulunamadı.' });
  }
  // Okundu yalnız tarafın kendi işaretidir (admin okundu yazmaz).
  const side = sideOf(convo, req.auth.userId);
  if (!side) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Konuşma bulunamadı.' });
  }

  const now = new Date();
  const data = side === 'mentor' ? { mentorLastReadAt: now } : { mentiLastReadAt: now };
  await prisma.conversation.update({ where: { id: convo.id }, data });

  return res.json({ ok: true, readAt: now.toISOString() });
}

// ─── GET /api/conversations/unread-count — çan rozeti için toplam unread ───────
export async function unreadCount(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Giriş gerekli.' });
  }
  const me = req.auth.userId;
  const convos = await prisma.conversation.findMany({
    where: { OR: [{ mentorUserId: me }, { mentiUserId: me }] },
    select: {
      id: true,
      tenantId: true,
      mentorUserId: true,
      mentiUserId: true,
      mentorLastReadAt: true,
      mentiLastReadAt: true,
    },
  });

  const perConvo = await Promise.all(
    convos.map((c) => {
      const side = sideOf(c, me)!;
      const lastRead = lastReadForSide(c, side);
      return prisma.message.count({
        where: {
          conversationId: c.id,
          senderUserId: { not: me },
          ...(lastRead ? { createdAt: { gt: lastRead } } : {}),
        },
      });
    }),
  );

  const count = perConvo.reduce((a, b) => a + b, 0);
  return res.json({ count });
}
