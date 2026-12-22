/**
 * Uygulama içi bildirim akışı (çan) — TÜRETİLMİŞ, tablosuz (PO 2026-12-21).
 *
 * Neden tablo yok: Notification modeli = migration. Bildirimler zaten görüşme kayıtlarının
 * durumundan çıkıyor (yeni talep, onay, ret, iptal, değerlendirme hatırlatması). Bu dosya saf
 * fonksiyondur: kullanıcının görüşmelerinden bildirim listesi üretir; DB sorgusu controller'da.
 * "Okundu" bilgisi sunucuda tutulmaz — istemci son bakış zamanını yerelde saklar.
 *
 * Gizlilik: mentörün ret gerekçesi (`notes`) yalnız SINIFLANDIRMA için okunur, çıktıya girmez.
 * Karşı tarafın yalnız ilk adı döner.
 */
import { classifyCancellation } from './meetingNotes.js';

export const NOTIFICATION_WINDOW_DAYS = 30;
export const NOTIFICATION_LIMIT = 30;

export type NotificationKind =
  | 'new_request'          // mentör: bekleyen yeni talep
  | 'mentee_cancelled'     // mentör: menti görüşmeyi iptal etti
  | 'approved'             // menti: talep onaylandı
  | 'declined'             // menti: talep kabul edilmedi
  | 'auto_declined'        // menti: mentör aynı saat için başka talebi onayladı
  | 'cancelled'            // iki taraf: karşı taraf iptal etti / hesap kapandı
  | 'expired'              // menti: talep zamanında yanıtlanmadı
  | 'checkin_due'          // iki taraf: tamamlanan görüşmeyi değerlendir
  | 'agreement_draft';     // menti: mentörün anlaşma taslağı onay bekliyor (KARAR-109 A)

export type NotificationItem = {
  id:         string;
  meetingId:  string | null; // anlaşma bildiriminde görüşme yok
  kind:       NotificationKind;
  title:      string;
  otherName:  string;
  time:       string; // ISO
  href:       string;
};

export type FeedMeeting = {
  id:           string;
  status:       string;
  notes:        string | null;
  startsAt:     Date;
  endsAt:       Date;
  createdAt:    Date;
  updatedAt:    Date;
  mentorUserId: string;
  mentiUserId:  string;
  mentor:       { fullName: string };
  menti:        { fullName: string };
  /** İsteyen kullanıcının KENDİ değerlendirmesi var mı. */
  myCheckInDone: boolean;
};

const TITLES: Record<NotificationKind, string> = {
  new_request:      'Yeni görüşme talebi',
  mentee_cancelled: 'Menti görüşmeyi iptal etti',
  approved:         'Talebin onaylandı',
  declined:         'Talebin kabul edilmedi',
  auto_declined:    'Mentör bu saat için başka bir talebi onayladı',
  cancelled:        'Görüşme iptal edildi',
  expired:          'Talebin zamanında yanıtlanmadı',
  checkin_due:      'Görüşmeni değerlendir',
  agreement_draft:  'Mentörün anlaşma taslağı hazırladı',
};

export function firstName(fullName: string): string {
  return fullName.trim().split(/\s+/)[0] ?? '';
}

type Classified = { kind: NotificationKind; time: Date; href: string };

function classifyForMentor(m: FeedMeeting, now: Date): Classified | null {
  if (m.status === 'PENDING') {
    // Saati geçmiş bekleyen talep onaylanamaz (cron iptal eder) → bildirim değil.
    return m.startsAt > now ? { kind: 'new_request', time: m.createdAt, href: '/mentor' } : null;
  }
  if (m.status === 'CANCELLED') {
    const c = classifyCancellation(m);
    if (c === 'cancelled_by_menti') return { kind: 'mentee_cancelled', time: m.updatedAt, href: '/meetings' };
    if (c === 'account_closed')     return { kind: 'cancelled', time: m.updatedAt, href: '/meetings' };
  }
  return null;
}

function classifyForMentee(m: FeedMeeting): Classified | null {
  if (m.status === 'SCHEDULED' || m.status === 'APPROVED') {
    return { kind: 'approved', time: m.updatedAt, href: '/meetings' };
  }
  if (m.status === 'CANCELLED') {
    switch (classifyCancellation(m)) {
      case 'declined':            return { kind: 'declined', time: m.updatedAt, href: '/meetings' };
      case 'auto_declined':       return { kind: 'auto_declined', time: m.updatedAt, href: '/meetings' };
      case 'cancelled_by_mentor':
      case 'account_closed':      return { kind: 'cancelled', time: m.updatedAt, href: '/meetings' };
      case 'expired':             return { kind: 'expired', time: m.updatedAt, href: '/meetings' };
      default:                    return null; // kendi iptali / "yapılmadı" bildirilmez
    }
  }
  return null;
}

export type FeedAgreementDraft = { id: string; createdAt: Date; mentor: { fullName: string } };

/** Görüşmelerden (ve mentinin onayını bekleyen anlaşma taslaklarından) bildirim listesi: en yeni önce, pencere + üst sınır uygulanmış. */
export function buildNotificationFeed(
  meetings: FeedMeeting[],
  userId: string,
  now: Date = new Date(),
  agreementDrafts: FeedAgreementDraft[] = [],
): NotificationItem[] {
  const since = now.getTime() - NOTIFICATION_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const items: NotificationItem[] = [];

  for (const m of meetings) {
    const isMentor = m.mentorUserId === userId;
    const isMentee = m.mentiUserId === userId;
    if (!isMentor && !isMentee) continue; // savunma: sorgu zaten taraf filtreli

    const otherName = firstName(isMentor ? m.menti.fullName : m.mentor.fullName);
    const push = (c: Classified) => {
      if (c.time.getTime() < since) return;
      items.push({
        id: `${m.id}:${c.kind}`, meetingId: m.id, kind: c.kind, title: TITLES[c.kind],
        otherName, time: c.time.toISOString(), href: c.href,
      });
    };

    if (m.status === 'COMPLETED') {
      if (!m.myCheckInDone) {
        // updatedAt = cron'un COMPLETED'a çektiği an (endsAt değil): panel endsAt ile cron arasında
        // açıldıysa hatırlatma "okunmuş" görünmesin.
        push({ kind: 'checkin_due', time: m.updatedAt, href: `/meeting-checkin?meetingId=${encodeURIComponent(m.id)}` });
      }
      continue;
    }
    const c = isMentor ? classifyForMentor(m, now) : classifyForMentee(m);
    if (c) push(c);
  }

  for (const a of agreementDrafts) {
    if (a.createdAt.getTime() < since) continue;
    items.push({
      id: `${a.id}:agreement_draft`, meetingId: null, kind: 'agreement_draft', title: TITLES.agreement_draft,
      otherName: firstName(a.mentor.fullName), time: a.createdAt.toISOString(), href: `/menti/agreement/${a.id}`,
    });
  }

  items.sort((a, b) => b.time.localeCompare(a.time));
  return items.slice(0, NOTIFICATION_LIMIT);
}
