/**
 * Push Bildirim Servisi (Sprint 7 — Stub Arayüzü)
 *
 * Şu an: Bildirimler SystemLog'a yazılır ve konsola yazdırılır.
 * Production geçişi için:
 *   - Expo Push API: expo-server-sdk paketi + User.pushToken alanı (schema)
 *   - FCM: firebase-admin paketi + User.fcmToken alanı
 *   - Taşıyıcıyı değiştirmek için sadece sendPushNotification() implementasyonu güncellenir.
 *
 * Compliance Note: Bildirim içeriği PII içermemeli.
 * userId log'a yazılır ancak tam isim veya email yazılmaz.
 */

import { logger } from './logger.js';

// ─── Tip tanımları ────────────────────────────────────────────────────────────

export type NotificationChannel = 'push' | 'email' | 'in_app';

export type NotificationPayload = {
  title: string;
  body: string;
  data?: Record<string, string>;  // deep-link veya action parametresi
};

export type NotificationResult = {
  userId: string;
  channel: NotificationChannel;
  sent: boolean;
  reason?: string;   // başarısızlık nedeni
};

// ─── Temel gönderim fonksiyonu (stub) ────────────────────────────────────────

/**
 * Stub implementasyon — gerçek push provider entegre edilene kadar log'a yazar.
 * Compliance: userId dışında PII loglanmaz.
 */
async function sendPushNotification(
  userId: string,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  void logger.info('SYSTEM', `[PUSH-STUB] Bildirim kuyruğa eklendi`, {
    userId,
    title: payload.title,
    hasData: Boolean(payload.data),
  });

  // TODO: Gerçek implementasyon için:
  // const pushToken = await getUserPushToken(userId);
  // if (!pushToken) return { userId, channel: 'push', sent: false, reason: 'Token yok' };
  // await expoPush.sendPushNotificationsAsync([{ to: pushToken, ...payload }]);

  return { userId, channel: 'push', sent: true };
}

// ─── Uygulama olayları ────────────────────────────────────────────────────────

/** Menti, mentor tarafından onaylandığında gönderilir (Akış A veya B). */
export async function notifyVisibilityApproved(
  mentiId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentiId, {
    title: 'Mentörünüz Sizi Onayladı',
    body: 'Profiliniz mentor tarafından onaylandı. Artık eşleşme isteği gönderebilirsiniz.',
    data: { action: 'OPEN_MATCHES', tenantId },
  });
}

/**
 * P-05 / KARAR-22 (B): mentör görüşme talebini reddettiğinde mentiye jenerik, nazik bildirim.
 * Ret gerekçesi içeriğe KONMAZ.
 */
export async function notifyMeetingRequestDeclined(
  mentiId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentiId, {
    title: 'Görüşme Talebiniz Hakkında',
    body: 'Mentörünüz şu an yeni görüşme alamıyor. Bu durum sizinle ilgili bir değerlendirme değildir.',
    data: { action: 'OPEN_MEETINGS', tenantId },
  });
}

/** COKLU: talep edilen saat başka talebe verildiğinde mentiye (saati kimin aldığı yazılmaz). */
export async function notifyMeetingSlotTaken(
  mentiId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentiId, {
    title: 'Görüşme Talebiniz Hakkında',
    body: 'Seçtiğiniz saat doldu. Mentörünüzün uygun olduğu başka bir saat için yeni talep gönderebilirsiniz.',
    data: { action: 'OPEN_MEETINGS', tenantId },
  });
}

/** PILOT-E: menti randevu talebi açtığında mentöre (POST /api/meetings/book). */
export async function notifyMeetingRequestReceived(
  mentorId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentorId, {
    title: 'Yeni Görüşme Talebi',
    body: 'Bir menti sizinle görüşme talep etti. Onayınızı bekliyor.',
    data: { action: 'OPEN_MEETING_REQUESTS', tenantId },
  });
}

/** PILOT-E: mentör görüşme talebini onayladığında mentiye. */
export async function notifyMeetingRequestApproved(
  mentiId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentiId, {
    title: 'Görüşme Talebiniz Onaylandı',
    body: 'Mentörünüz görüşme talebinizi onayladı. Ayrıntılar Görüşmelerim sayfasında.',
    data: { action: 'OPEN_MEETINGS', tenantId },
  });
}

/** Mentor, menti'nin görünürlük talebini aldığında gönderilir (Akış B). */
export async function notifyPendingVisibilityRequest(
  mentorId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentorId, {
    title: 'Yeni Görünürlük Talebi',
    body: 'Bir menti profilinizi görmek için talepte bulundu. İncelemenizi bekliyor.',
    data: { action: 'OPEN_PENDING_REQUESTS', tenantId },
  });
}

/** MatchRequest oluşturulduğunda mentora bildirim gönderilir. */
export async function notifyMatchRequestReceived(
  mentorId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentorId, {
    title: 'Yeni Eşleşme İsteği',
    body: 'Bir menti sizinle eşleşmek istiyor.',
    data: { action: 'OPEN_MATCH_REQUESTS', tenantId },
  });
}

/** Yeni PENDING kullanıcı oluşturulduğunda tenant admin'lerine toplu bildirim gönderilir. */
export async function notifyAdminsPendingUser(args: {
  tenantId: string;
  newUserFullName: string;
  newUserRole: string;
}): Promise<void> {
  await sendPushNotification(`ADMINS:${args.tenantId}`, {
    title: 'Onay Bekleyen Yeni Kayıt',
    body: `${args.newUserFullName} (${args.newUserRole}) sisteme katıldı. Onayınızı bekliyor.`,
    data: { action: 'OPEN_PENDING_USERS', tenantId: args.tenantId },
  });
}

/**
 * Mentör sertifika hazırlığında geciktiğinde STK yöneticilerine SESSİZ uygulama-içi
 * bildirim (mail DEĞİL — sıfır maliyet). Yönetici mentörü kişisel olarak hatırlatır.
 * Mentör bu bildirimin gönderildiğini BİLMEZ.
 */
export async function notifyAdminsMentorCertLapsed(args: {
  tenantId: string;
  mentorName: string;
}): Promise<NotificationResult> {
  return sendPushNotification(`ADMINS:${args.tenantId}`, {
    title: 'Bir mentör sertifika hazırlığına başlamadı',
    body: `${args.mentorName} mentör sertifika hazırlığını henüz tamamlamadı. Uygun bir anda kişisel olarak hatırlatmanız yardımcı olabilir.`,
    data: { action: 'OPEN_MENTOR_LIST', tenantId: args.tenantId },
  });
}

/**
 * U-18 (KARAR-97 · KARAR-22 B): mentör bir mesaj talebini (konuşmayı) reddettiğinde mentiye gider.
 * Ret sebebi TAŞINMAZ; metin jenerik kalır. Henüz eşleşme olmadığı için "Mentörünüz" DENMEZ.
 * Not: sendPushNotification bugün stub'dır (yalnız log) — menti reddi thread ekranında görür.
 */
export async function notifyConversationRejected(
  mentiId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentiId, {
    title: 'Bir eşleşme gerçekleşmedi',
    body: 'Mentör bu konuşmayı şu an yanıtlayamıyor. Bu, profilinizle ilgili değil.',
    data: { action: 'OPEN_MESSAGES', tenantId },
  });
}

/**
 * PN-16 (KARAR-98): menti mesaj talebi 3/7 gündür yanıtsız → mentöre uygulama içi hatırlatma.
 * Menti adı / mesaj içeriği TAŞINMAZ. Not: sendPushNotification bugün stub'dır (yalnız log) —
 * AN-09 (uygulama içi bildirim) gelince gerçek kanal olur; e-posta hatırlatması ayrıca gider.
 */
export async function notifyMentorResponseReminder(
  mentorId: string,
  tenantId: string,
  conversationId: string,
): Promise<NotificationResult> {
  return sendPushNotification(mentorId, {
    title: 'Bir menti yanıtınızı bekliyor',
    body: 'Size gelen bir mesaj talebi birkaç gündür yanıt bekliyor. Kısa bir yanıt bile çok değerli.',
    data: { action: 'OPEN_CONVERSATION', tenantId, conversationId },
  });
}

/** Rematch talebi oluşturulduğunda mentora bildirim gönderilir. */
export async function notifyRematchRequested(
  targetId: string,
  tenantId: string,
): Promise<NotificationResult> {
  return sendPushNotification(targetId, {
    title: 'Yeniden Eşleşme Talebi',
    body: 'Bir kullanıcı yeniden eşleşme talep etti.',
    data: { action: 'OPEN_REMATCH_REQUESTS', tenantId },
  });
}
