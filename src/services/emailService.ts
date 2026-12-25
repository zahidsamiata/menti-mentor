import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { logger } from './logger.js';
import { escapeHtml, sanitizeHeaderText } from './htmlEscape.js';
import { formatNpsSample, type NpsSample } from './mask.js';
import { buildPasswordResetUrl } from './passwordReset.js';

// Generic SMTP relay (Resend/Brevo vb.). service:'gmail' KALDIRILDI: Gmail App
// Password kırılgan (Google periyodik iptal ediyor) ve gmail.com'dan sunucu gönderimi
// deliverability düşük. Sağlayıcı değişimi artık yalnızca env değişikliğidir.
const transporter = nodemailer.createTransport({
  host: config.email.smtpHost,
  port: config.email.smtpPort,
  secure: config.email.smtpSecure,
  // V-01/F-25: SMTP erişilemezse verify()/gönderim hızlı başarısız olsun (health/probe asılı kalmasın).
  connectionTimeout: 5000,
  greetingTimeout: 5000,
  auth: {
    user: config.email.smtpUser,
    pass: config.email.smtpPass,
  },
});

// ── SMTP durum görünürlüğü (V-01 / F-25) ────────────────────────────────────
// send() zaten sessiz başarısızlığı engelliyor; burada operatöre "mail çalışıyor mu"
// göstergesi için gerçek SMTP el sıkışması (verify) sonucu tutulur.
let smtpVerified: boolean | null = null; // null = henüz denenmedi

export type SmtpStatus = 'verified' | 'failed' | 'unconfigured' | 'unknown';

/**
 * Canlı SMTP el sıkışması (verify) yapar, sonucu önbelleğe alır. Hata FIRLATMAZ.
 * Başlangıçta bir kez (server.ts) ve platform sağlık ucunda (F-25) çağrılır.
 */
export async function verifyTransporter(): Promise<boolean> {
  if (!config.email.smtpHost || !config.email.smtpUser || !config.email.smtpPass) {
    smtpVerified = false;
    return false;
  }
  try {
    await transporter.verify();
    smtpVerified = true;
  } catch (err) {
    void logger.error('EMAIL', `SMTP verify başarısız: ${err instanceof Error ? err.message : String(err)}`);
    smtpVerified = false;
  }
  return smtpVerified;
}

/** Son verify sonucunu döndürür (önbellekli — /health'i yavaşlatmaz). */
export function getSmtpStatus(): SmtpStatus {
  if (!config.email.smtpHost || !config.email.smtpUser || !config.email.smtpPass) return 'unconfigured';
  if (smtpVerified === null) return 'unknown';
  return smtpVerified ? 'verified' : 'failed';
}

// Teslim edilemeyen (sahte/test) domainler — bunlara gönderim kaçınılmaz bounce üretir.
// Test/dev'de üretilen @test.local adresleri gerçek gönderen kutusunu bounce'la doldurur.
const UNDELIVERABLE_TLDS = ['.local', '.test', '.invalid', '.example'];

/** Alıcı adresi teslim edilemez bir domaine mi ait? Saf fonksiyon — birim testi kolay. */
export function isUndeliverableRecipient(to: string): boolean {
  const at = to.lastIndexOf('@');
  if (at === -1) return true; // '@' yoksa geçersiz adres
  const domain = to.slice(at + 1).trim().toLowerCase();
  if (!domain) return true;
  return UNDELIVERABLE_TLDS.some((tld) => domain.endsWith(tld));
}

/**
 * E-posta gönderir. Dönüş: gerçekten GÖNDERİLDİYSE true, atlandı/başarısızsa false (U-16).
 * Çağıranlar bu değere bakarak "gönderildi" yalanı üretmeyebilir ve tek-atımlık
 * hatırlatma bayrağını (reminderEmailSentAt) boşa yakmayabilir. Hata FIRLATMAZ.
 */
// GV-15: `html` parametresi HAZIR HTML'dir — çağıran, içine koyduğu kullanıcı/kurum
// kaynaklı her değeri `escapeHtml` (htmlEscape.ts) ile kaçırmakla yükümlüdür.
export async function send(to: string, subject: string, html: string): Promise<boolean> {
  // Sahte/teslim edilemez alıcıya gönderme — bounce üretmesin (her ortamda).
  // KVKK/log kuralı: e-posta adresi loglanmaz, yalnızca durum yazılır.
  if (isUndeliverableRecipient(to)) {
    void logger.info('EMAIL', 'Teslim edilemez/sahte alıcı — gönderim atlandı.');
    return false;
  }
  if (!config.email.smtpHost || !config.email.smtpUser || !config.email.smtpPass) {
    void logger.warn('EMAIL', 'SMTP yapılandırması eksik — e-posta gönderilmedi.');
    return false;
  }
  // Sessiz başarısızlığı önle: SMTP/auth hataları (ör. 535) görünür olmalı.
  try {
    // GV-15: konu düz metindir — satır sonu temizliği (başlık enjeksiyonu savunması).
    await transporter.sendMail({ from: config.email.from, to, subject: sanitizeHeaderText(subject), html });
    return true;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    void logger.error('EMAIL', `E-posta gönderilemedi: ${reason}`);
    return false;
  }
}

// PILOT-B: görüşme saatleri e-postada Türkiye saatiyle yazılır. Eskiden `toLocaleString('tr-TR')`
// sunucunun saat dilimini (konteynerde UTC) kullanıyordu → 14:00'lük görüşme e-postada 11:00 görünüyordu.
const MEETING_EMAIL_TIMEZONE = 'Europe/Istanbul';

/** Görüşme anını e-posta için Türkiye saatiyle biçimler (ör. "25 Eylül 2026 13:00"). Saf fonksiyon. */
export function formatMeetingTimeForEmail(at: Date): string {
  return at.toLocaleString('tr-TR', { timeZone: MEETING_EMAIL_TIMEZONE, dateStyle: 'long', timeStyle: 'short' });
}

/** PILOT-F: e-postadaki eylem bağlantısı. Kök adres çalışma anındaki `FRONTEND_URL`'den (config.frontendBaseUrl)
 *  gelir; "sisteme giriş yapın" deyip bağlantı vermeyen e-postalar kullanıcıyı kendi aramaya bırakıyordu. */
export function buildAppUrl(path: string): string {
  return `${config.frontendBaseUrl.replace(/\/+$/, '')}${path}`;
}

function emailButton(path: string, label: string): string {
  const url = escapeHtml(buildAppUrl(path));
  return `<p><a href="${url}" style="background:#6366f1;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;display:inline-block">${escapeHtml(label)}</a></p>
     <p style="font-size:12px;color:#6b7280">Düğme çalışmazsa bu adresi tarayıcınıza yapıştırın: ${url}</p>`;
}

export async function sendMeetingRequestEmail(args: {
  toEmail: string;
  mentorName: string;
  mentiName: string;
  scheduledAt: Date;
}): Promise<void> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  await send(
    args.toEmail,
    'Yeni Görüşme Talebi',
    `<p>Merhaba ${escapeHtml(args.mentorName)},</p>
     <p><strong>${escapeHtml(args.mentiName)}</strong> sizinle <strong>${tarih}</strong> (Türkiye saati) tarihinde bir görüşme talep etti.</p>
     <p>Talebi panelinizden onaylayabilir veya reddedebilirsiniz.</p>
     ${emailButton('/mentor', 'Talebi Görüntüle')}`,
  );
}

export async function sendMeetingApprovalEmail(args: {
  toEmail: string;
  mentiName: string;
  mentorName: string;
  scheduledAt: Date;
}): Promise<boolean> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  // PILOT-B: görüşme bağlantısı/adresi/telefonu e-postaya BİLİNÇLİ konmaz (SMTP sağlayıcısına
  // gereksiz veri gitmesin); menti bunları panelinde ("Yaklaşan görüşmen") ve Görüşmelerim'de görür.
  return send(
    args.toEmail,
    'Görüşme Talebiniz Onaylandı',
    `<p>Merhaba ${escapeHtml(args.mentiName)},</p>
     <p><strong>${escapeHtml(args.mentorName)}</strong>, <strong>${tarih}</strong> (Türkiye saati) tarihli görüşme talebinizi onayladı.</p>
     <p>Görüşme bağlantısı ya da adresi için sisteme giriş yapıp panelinize veya Görüşmelerim sayfasına bakın.</p>
     <p>Görüşmeye hazırlıklı gelmeyi unutmayın!</p>`,
  );
}

// PILOT-B: onaylı ya da bekleyen bir görüşme taraflardan biri tarafından iptal edildiğinde
// KARŞI tarafa bilgi. İptal gerekçesi (serbest metin) BİLİNÇLİ olarak parametre değildir —
// ret e-postasıyla aynı ilke (KARAR-22 B): kullanıcı yazısı e-postaya/SMTP sağlayıcısına konmaz.
export async function sendMeetingCancelledEmail(args: {
  toEmail: string;
  recipientName: string;
  cancelledByName: string;
  scheduledAt: Date;
}): Promise<boolean> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  return send(
    args.toEmail,
    'Görüşme İptal Edildi',
    `<p>Merhaba ${escapeHtml(args.recipientName)},</p>
     <p><strong>${escapeHtml(args.cancelledByName)}</strong>, <strong>${tarih}</strong> (Türkiye saati) tarihli görüşmeyi iptal etti.</p>
     <p>Dilerseniz sisteme giriş yaparak yeni bir görüşme planlayabilirsiniz.</p>`,
  );
}

// P-05 / KARAR-22 (B): mentör görüşme talebini reddettiğinde mentiye nazik, jenerik bilgi.
// Mentörün yazdığı ret gerekçesi (Meeting.notes) BİLİNÇLİ olarak parametre bile değildir —
// menti "hayır"ı "ben yetersizim" diye okumasın; alternatif mentör önerisi de yoktur (KARAR-22 B).
export async function sendMeetingRejectedEmail(args: {
  toEmail: string;
  mentiName: string;
  scheduledAt: Date;
}): Promise<boolean> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  return send(
    args.toEmail,
    'Görüşme Talebiniz Hakkında',
    `<p>Merhaba ${escapeHtml(args.mentiName)},</p>
     <p><strong>${tarih}</strong> tarihli görüşme talebiniz bu sefer gerçekleşemiyor: mentörünüz şu an yeni görüşme alamıyor.</p>
     <p>Bu durum sizinle ya da profilinizle ilgili bir değerlendirme değildir.</p>
     <p>Gelişim yolculuğunuza devam etmek için dilediğiniz zaman sisteme giriş yapabilirsiniz.</p>`,
  );
}

/**
 * COKLU: aynı saate gelen taleplerden biri onaylanınca diğerlerine giden bilgi. Ret e-postasından ayrıdır:
 * mentör kişiyi reddetmedi, saat doldu. Saati kimin aldığı YAZILMAZ.
 */
export async function sendMeetingSlotTakenEmail(args: {
  toEmail: string;
  mentiName: string;
  scheduledAt: Date;
}): Promise<boolean> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  return send(
    args.toEmail,
    'Görüşme Talebiniz Hakkında',
    `<p>Merhaba ${escapeHtml(args.mentiName)},</p>
     <p><strong>${tarih}</strong> (Türkiye saati) için gönderdiğiniz görüşme talebi gerçekleşemiyor: bu saat doldu.</p>
     <p>Bu durum sizinle ya da profilinizle ilgili bir değerlendirme değildir. Sisteme giriş yapıp mentörünüzün uygun olduğu başka bir saat için yeni talep gönderebilirsiniz.</p>`,
  );
}

export async function sendNewChatMessageEmail(args: {
  toEmail: string;
  recipientName: string;
  senderName: string;
}): Promise<void> {
  // Okundu-bazlı bildirim (alıcının okunmamışı yokken ilk yeni mesajda) tarafından çağrılır.
  // PII: mesaj METNİ e-postaya KONMAZ — yalnızca "yeni mesaj var" + gönderen adı.
  await send(
    args.toEmail,
    'Yeni mesajınız var',
    `<p>Merhaba ${escapeHtml(args.recipientName)},</p>
     <p><strong>${escapeHtml(args.senderName)}</strong> size yeni bir mesaj gönderdi.</p>
     <p>Mesajı okumak için sisteme giriş yapıp Mesajlar bölümüne gidin.</p>`,
  );
}

// IC-03: e-postada ham rol kodu (MENTOR/MENTI/ADMIN) yerine Türkçe ad. Bilinmeyen değer olduğu gibi.
const ROLE_LABELS: Record<string, string> = { ADMIN: 'Kurum Yöneticisi', MENTOR: 'Mentör', MENTI: 'Menti' };

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

export async function sendAdminNewUserNotification(args: {
  toEmail: string;
  adminName: string;
  newUserFullName: string;
  newUserRole: string;
  tenantName: string;
}): Promise<void> {
  await send(
    args.toEmail,
    `[${args.tenantName}] Onay Bekleyen Yeni Kayıt`,
    `<p>Merhaba ${escapeHtml(args.adminName)},</p>
     <p><strong>${escapeHtml(args.newUserFullName)}</strong> adlı yeni bir <strong>${escapeHtml(roleLabel(args.newUserRole))}</strong> kaydı sisteme girdi.</p>
     <p>Kullanıcı eşleşme havuzuna dahil edilebilmesi için onayınızı bekliyor.</p>
     <p>Lütfen yönetici panelinizden inceleyip onaylayın veya reddedin.</p>
     ${emailButton('/admin/approvals', 'Onay Bekleyenleri Gör')}`,
  );
}

export async function sendUserApprovalNotification(args: {
  toEmail: string;
  userName: string;
  approved: boolean;
  // Red/düzeltme gerekçesi (varsa) — kibar, destekleyici tonla eklenir.
  rejectionReason?: string | null;
}): Promise<void> {
  const subject = args.approved ? 'Kaydınız Onaylandı' : 'Başvurunuz Hakkında';
  const reasonBlock =
    !args.approved && args.rejectionReason
      ? `<p><strong>Güncellenmesi gerekenler:</strong> ${escapeHtml(args.rejectionReason)}</p>`
      : '';
  const body = args.approved
    ? `<p>Merhaba ${escapeHtml(args.userName)},</p><p>Kaydınız onaylandı. Artık mentorluk eşleşme havuzuna dahilsiniz. Sisteme giriş yapabilirsiniz.</p>${emailButton('/login', 'Giriş Yap')}`
    : `<p>Merhaba ${escapeHtml(args.userName)},</p>` +
      `<p>Başvurunuz şu an onaylanmadı. Aşağıdaki notu dikkate alarak <strong>dilerseniz tekrar başvurabilirsiniz</strong> — daha önce doldurduğunuz test ve profil bilgileriniz korunur, baştan yapmanız gerekmez.</p>` +
      reasonBlock +
      `<p>İlginiz için teşekkür ederiz.</p>`;
  await send(args.toEmail, subject, body);
}

export async function sendPasswordResetEmail(args: {
  toEmail: string;
  userName: string;
  rawToken: string;
}): Promise<void> {
  const resetUrl = buildPasswordResetUrl(args.rawToken);
  await send(
    args.toEmail,
    'Şifre Sıfırlama Talebi',
    `<p>Merhaba ${escapeHtml(args.userName)},</p>
     <p>Şifrenizi sıfırlamak için aşağıdaki bağlantıya tıklayın:</p>
     <p><a href="${escapeHtml(resetUrl)}">${escapeHtml(resetUrl)}</a></p>
     <p>Bu bağlantı <strong>60 dakika</strong> geçerlidir.</p>
     <p>Bu talebi siz yapmadıysanız bu e-postayı güvenle yoksayabilirsiniz.</p>`,
  );
}

export async function sendAdminTestCompletedNotification(args: {
  toEmail: string;
  adminName: string;
  userName: string;
  userRole: string;
  tenantName: string;
}): Promise<void> {
  await send(
    args.toEmail,
    `[${args.tenantName}] Kullanıcı Kişilik Testini Tamamladı — Onay Bekliyor`,
    `<p>Merhaba ${escapeHtml(args.adminName)},</p>
     <p><strong>${escapeHtml(args.userName)}</strong> (${escapeHtml(roleLabel(args.userRole))}) kişilik testini tamamladı.</p>
     <p>Kullanıcı eşleşme havuzuna dahil edilebilmesi için onayınızı bekliyor.</p>
     <p>Lütfen admin panelinizden inceleyip onaylayın veya reddedin.</p>`,
  );
}

export async function sendAlgorithmAdjustmentProposal(args: {
  toEmail: string;
  adminName: string;
  tenantName: string;
  tenantId: string;
  reason: string;
  /** AJ-69: istatistik nesnesi — e-posta kendisi de maskeler (eşik altında ortalama yazılmaz). */
  phase1Nps: NpsSample;
  phase3Nps: NpsSample;
  prevSector: number; prevDisc: number;
  newSector: number;  newDisc: number;
}): Promise<void> {
  const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:3001';
  const approveUrl = `${frontendUrl}/admin/algorithm-tuner?action=approve&tenantId=${encodeURIComponent(args.tenantId)}`;
  const rejectUrl  = `${frontendUrl}/admin/algorithm-tuner?action=reject&tenantId=${encodeURIComponent(args.tenantId)}`;

  await send(
    args.toEmail,
    `[${args.tenantName}] Algoritma Kalibrasyon Önerisi — Onayınız Bekleniyor`,
    `<p>Merhaba ${escapeHtml(args.adminName)},</p>
     <p>Bu hafta öneri algoritmanız analiz edildi. Aşağıdaki kalibrasyon önerilmektedir:</p>
     <table style="border-collapse:collapse;width:100%">
       <tr><th style="text-align:left;padding:8px;background:#f3f4f6">Kriter</th><th style="padding:8px;background:#f3f4f6">Önceki</th><th style="padding:8px;background:#f3f4f6">Önerilen</th></tr>
       <tr><td style="padding:8px">Sektör Ağırlığı</td><td style="padding:8px">%${escapeHtml(args.prevSector)}</td><td style="padding:8px"><strong>%${escapeHtml(args.newSector)}</strong></td></tr>
       <tr><td style="padding:8px">Kişilik Uyumu Ağırlığı</td><td style="padding:8px">%${escapeHtml(args.prevDisc)}</td><td style="padding:8px"><strong>%${escapeHtml(args.newDisc)}</strong></td></tr>
     </table>
     <p><strong>Neden bu öneri?</strong><br>${escapeHtml(args.reason)}</p>
     <p>NPS Verileri: 1. ay = ${escapeHtml(formatNpsSample(args.phase1Nps))} | 3. ay = ${escapeHtml(formatNpsSample(args.phase3Nps))}</p>
     <p>Bu değişiklik küçük (±%5) ve geri alınabilir. Son karar sizindir.</p>
     <p>
       <a href="${escapeHtml(approveUrl)}" style="background:#6366f1;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;margin-right:8px">✅ Onayla</a>
       <a href="${escapeHtml(rejectUrl)}"  style="background:#ef4444;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px">❌ Reddet</a>
     </p>`,
  );
}

/**
 * Faz 3 — Taslak kurtarma e-postası.
 * Yalnızca onboardingStep in ['TEMPLATE','LOGO','PREVIEW'] olan tenant adminlerine gönderilir.
 * Step4 geçilmiş = e-posta + KVKK onayı alınmıştır.
 * KVKK zorunluluğu: her e-postada unsubscribe linki bulunmalı.
 */
export async function sendDraftTenantReminderEmail(args: {
  toEmail:          string;
  adminName:        string;
  tenantName:       string;
  unsubscribeToken: string;
}): Promise<boolean> {
  const frontendUrl    = process.env['FRONTEND_URL'] ?? 'http://localhost:3001';
  // BACKEND_URL kullan: /api/tenants/unsubscribe bir backend route'u.
  // Tek-domain deploy'da FRONTEND_URL ile aynı; ayrı-domain deploy'da farklı olabilir.
  const backendUrl     = process.env['BACKEND_URL'] ?? process.env['FRONTEND_URL'] ?? 'http://localhost:3000';
  const resumeUrl      = `${frontendUrl}/onboarding/stk`;
  const unsubscribeUrl = `${backendUrl}/api/tenants/unsubscribe?token=${encodeURIComponent(args.unsubscribeToken)}`;

  return send(
    args.toEmail,
    `${args.tenantName} — Programınızı Tamamlamayı Unutmayın`,
    `<p>Merhaba ${escapeHtml(args.adminName)},</p>
     <p><strong>${escapeHtml(args.tenantName)}</strong> için kurulum sürecinizi başlattınız ancak henüz tamamlamadınız.</p>
     <p>Birkaç adım kaldı — programınızı aktive etmek için:</p>
     <p><a href="${escapeHtml(resumeUrl)}" style="background:#6366f1;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;display:inline-block">Kuruluma Devam Et →</a></p>
     <p style="margin-top:32px;font-size:12px;color:#6b7280">
       Bu e-postayı almak istemiyorsanız
       <a href="${escapeHtml(unsubscribeUrl)}" style="color:#6b7280">buraya tıklayarak</a> abonelikten çıkabilirsiniz.
     </p>`,
  );
}

export async function sendAlreadyRegisteredEmail(args: {
  toEmail: string;
  userName: string;
}): Promise<boolean> {
  return send(
    args.toEmail,
    'Hesabınızla İlgili Bilgilendirme',
    `<p>Merhaba ${escapeHtml(args.userName)},</p>
     <p>E-posta adresinizle yeni bir hesap oluşturulmaya çalışıldı. Zaten bir hesabınız bulunmaktadır — giriş yapmak için <a href="${escapeHtml(`${config.frontendBaseUrl}/login`)}">buraya tıklayın</a>.</p>
     <p>Eğer bu işlemi siz yapmadıysanız herhangi bir şey yapmanıza gerek yok; hesabınız güvende.</p>`,
  );
}

/** Reddedilen kurumun yöneticisi yanlış şifreyle yeniden başvurdu → nasıl başvuracağını anlatır. */
export async function sendTenantReapplyHelpEmail(args: {
  toEmail: string;
  userName: string;
}): Promise<boolean> {
  return send(
    args.toEmail,
    'Kurum Başvurunuz Hakkında',
    `<p>Merhaba ${escapeHtml(args.userName)},</p>
     <p>Bu e-posta adresiyle yeniden kurum başvurusu yapılmak istendi, ancak girilen şifre hesabınızın şifresiyle eşleşmediği için başvuru alınamadı.</p>
     <p>Yeniden başvurmak için kayıt formunda ilk başvurunuzda belirlediğiniz şifreyi kullanın. Hatırlamıyorsanız önce <a href="${escapeHtml(`${config.frontendBaseUrl}/forgot-password`)}">şifrenizi yenileyin</a>.</p>
     <p>Bu işlemi siz yapmadıysanız herhangi bir şey yapmanıza gerek yok; hesabınız güvende.</p>`,
  );
}

/**
 * U-12C (KARAR-82 C) — kişiye özel davet. Bağlantı yalnız bu e-posta adresiyle, bir kez ve süresi
 * içinde çalışır (sunucu doğrular). Gönderim sonucu çağırana döner (yönetici "gönderilemedi" görür).
 */
export async function sendPersonalInvitationEmail(args: {
  toEmail: string;
  tenantName: string;
  role: string;
  invitationLink: string;
  validDays: number;
}): Promise<boolean> {
  return send(
    args.toEmail,
    `${args.tenantName} mentörlük programına davetlisin`,
    `<p>Merhaba,</p>
     <p><strong>${escapeHtml(args.tenantName)}</strong> seni mentörlük programına <strong>${escapeHtml(roleLabel(args.role))}</strong> olarak davet etti.</p>
     <p><a href="${escapeHtml(args.invitationLink)}">Daveti kabul etmek ve hesabını oluşturmak için tıkla</a></p>
     <p>Bu bağlantı yalnız bu e-posta adresiyle (${escapeHtml(args.toEmail)}), bir kez ve ${args.validDays} gün içinde kullanılabilir. Lütfen başkasıyla paylaşma.</p>
     <p>Bu daveti beklemiyorsan e-postayı yok sayabilirsin.</p>`,
  );
}

// Not: Mentöre otomatik sertifika hatırlatma maili KALDIRILDI (maliyet). Yerine STK
// yöneticisine uygulama-içi bildirim kullanılıyor (notificationService.notifyAdminsMentorCertLapsed).
// İleride kurum kendi mail hesabından göndermek isterse buraya bir e-posta fonksiyonu eklenebilir.

/**
 * Yönetici "dürtme"si — pasif üyeye / hareketsiz eşleşmeye nazik re-engagement hatırlatması.
 * İçerik kullanıcıyı geri dâvet eder; suçlayıcı/spam dili yok.
 */
export async function sendNudgeReminderEmail(args: {
  toEmail: string;
  recipientName: string;
  tenantName: string;
  message?: string; // yöneticinin eklediği kısa kişisel not (opsiyonel)
}): Promise<boolean> {
  const extra = args.message
    ? `<p style="padding:12px;border-left:3px solid #ccc;color:#444;">${escapeHtml(args.message)}</p>`
    : '';
  // GUV: gönderim sonucu çağırana döner — "gönderildi" yalanı üretilmesin (U-16 deseni).
  return send(
    args.toEmail,
    `${args.tenantName} — seni aramızda görmek isteriz`,
    `<p>Merhaba ${escapeHtml(args.recipientName)},</p>
     <p><strong>${escapeHtml(args.tenantName)}</strong> mentörlük programında bir süredir seni göremedik.
        Kaldığın yerden devam etmek için harika bir zaman!</p>
     ${extra}
     <p>Panele giriş yaparak eşleşmeni ilerletebilir, görüşme planlayabilirsin.</p>`,
  );
}

export async function sendFeedbackReminderEmail(args: {
  toEmail: string;
  recipientName: string;
  meetingId: string;
  scheduledAt: Date;
}): Promise<boolean> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  return send(
    args.toEmail,
    'Görüşme Geri Bildiriminizi Bekliyoruz',
    `<p>Merhaba ${escapeHtml(args.recipientName)},</p>
     <p>${tarih} (Türkiye saati) tarihli görüşme için henüz geri bildirim vermediniz.</p>
     <p>Birkaç dakikanızı ayırarak değerlendirmenizi tamamlamanız, eşleşme kalitesini artırmaktadır.</p>
     ${emailButton(`/meeting-checkin?meetingId=${encodeURIComponent(args.meetingId)}`, 'Değerlendirme Yap')}`,
  );
}

// HATIRLATMA: onaylı (SCHEDULED) görüşmeden ~24 saat ve ~1 saat önce iki tarafa hatırlatma.
// Biçim etiketi Türkçe; saat Türkiye saatiyle (formatMeetingTimeForEmail).
const MEETING_FORMAT_LABELS: Record<string, string> = {
  ONLINE: 'Çevrim içi',
  IN_PERSON: 'Yüz yüze',
  PHONE: 'Telefon',
};

export type UpcomingMeetingReminderKind = 'DAY' | 'HOUR';

/**
 * Hatırlatma e-postası gövdesinin "nerede" satırı (saf — test edilebilir).
 * PILOT-B onay e-postası bağlantı/adres koymuyordu; hatırlatmada görüşmeye katılmak için gereken
 * bilgi bilinçli eklenir: çevrim içi bağlantı (yalnız http/https — kullanıcı girdisi, `javascript:`
 * gibi şemalar link olmaz) ve yüz yüze adres metni. Telefon numarası KONMAZ (kişisel iletişim verisi;
 * SMTP sağlayıcısına gitmesin) — kişi onu panelinde görür.
 */
export function buildMeetingWhereLine(args: {
  format: string;
  locationUrl: string | null;
  locationText: string | null;
}): string {
  const panelHint = 'Ayrıntılar için Görüşmelerim sayfasına bakın.';
  if (args.format === 'ONLINE' && args.locationUrl && /^https?:\/\//i.test(args.locationUrl)) {
    const url = escapeHtml(args.locationUrl);
    return `Görüşme bağlantısı: <a href="${url}">${url}</a>`;
  }
  if (args.format === 'IN_PERSON' && args.locationText?.trim()) {
    return `Adres: ${escapeHtml(args.locationText.trim())}`;
  }
  return panelHint;
}

export async function sendUpcomingMeetingReminderEmail(args: {
  toEmail: string;
  recipientName: string;
  otherPartyName: string;
  scheduledAt: Date;
  format: string;
  locationUrl: string | null;
  locationText: string | null;
  kind: UpcomingMeetingReminderKind;
}): Promise<boolean> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  const formatLabel = escapeHtml(MEETING_FORMAT_LABELS[args.format] ?? args.format);
  const meetingsUrl = escapeHtml(`${config.frontendBaseUrl}/meetings`);
  const subject = args.kind === 'DAY' ? 'Yarın görüşmeniz var' : 'Görüşmeniz yaklaşık 1 saat sonra';
  const opening = args.kind === 'DAY'
    ? 'Yaklaşan görüşmenizi hatırlatmak isteriz.'
    : 'Görüşmeniz yaklaşık 1 saat sonra başlıyor.';
  return send(
    args.toEmail,
    subject,
    `<p>Merhaba ${escapeHtml(args.recipientName)},</p>
     <p>${opening}</p>
     <ul>
       <li>Kiminle: <strong>${escapeHtml(args.otherPartyName)}</strong></li>
       <li>Ne zaman: <strong>${tarih}</strong> (Türkiye saati)</li>
       <li>Biçim: ${formatLabel}</li>
       <li>${buildMeetingWhereLine(args)}</li>
     </ul>
     <p>Katılamayacaksanız lütfen <a href="${meetingsUrl}">Görüşmelerim</a> sayfasından görüşmeyi iptal ederek karşı tarafa haber verin.</p>`,
  );
}

// AN-09: public şüphe formundan yeni kayıt geldiğinde platform yöneticisine haber verir.
// Bilinçli olarak YALNIZ kayıt no gider — bildirenin adı/iletişimi/açıklaması e-postaya (ve SMTP sağlayıcısına)
// konmaz; içerik platform panelinde okunur.
export async function sendSuspicionReportAlert(args: { toEmail: string; reportId: string }): Promise<boolean> {
  return send(
    args.toEmail,
    'Yeni şüphe bildirimi',
    `<p>Platforma yeni bir şüphe bildirimi geldi (kayıt no: <strong>${escapeHtml(args.reportId)}</strong>).</p>
     <p>Kişisel verilerin korunması için bildirimin içeriği bu e-postaya eklenmedi.
     Lütfen platform panelindeki şüphe bildirimleri bölümünden inceleyin.</p>`,
  );
}

// PN-16 (KARAR-98): menti mesaj talebi açtı, mentör henüz yanıt vermedi → mentöre nazik hatırlatma
// (3. ve 7. gün). Menti adı ve mesaj METNİ e-postaya KONMAZ — yalnız "bir menti" + konuşma bağlantısı.
export async function sendMentorResponseReminderEmail(args: {
  toEmail: string;
  mentorName: string;
  conversationId: string;
  reminderNo: 1 | 2;
}): Promise<boolean> {
  const conversationUrl = `${config.frontendBaseUrl}/messages/${encodeURIComponent(args.conversationId)}`;
  const opening = args.reminderNo === 1
    ? 'Bir menti birkaç gün önce size mesaj gönderdi ve yanıtınızı bekliyor.'
    : 'Bir menti yaklaşık bir haftadır yanıtınızı bekliyor.';
  return send(
    args.toEmail,
    'Bir menti yanıtınızı bekliyor',
    `<p>Merhaba ${escapeHtml(args.mentorName)},</p>
     <p>${opening}</p>
     <p>Kısa bir yanıt bile menti için çok değerli. Uygun değilseniz talebi nazikçe geri çevirmeniz de yeterli.</p>
     <p><a href="${escapeHtml(conversationUrl)}">Konuşmayı açmak için tıklayın</a></p>`,
  );
}

// PN-16 (KARAR-98): 10 gündür yanıtsız talep → kurum yöneticisine haber.
// Yalnız mentör adı + bekleme süresi; menti adı ve mesaj içeriği KONMAZ (veri minimizasyonu).
export async function sendMentorNoResponseEscalationEmail(args: {
  toEmail: string;
  adminName: string;
  mentorName: string;
  daysWaiting: number;
  /** TT-03b: bekleyen görüşme (randevu) talebi için de kullanılır; varsayılan mesaj talebi. */
  requestKind?: 'message' | 'meeting';
}): Promise<boolean> {
  const panelUrl = `${config.frontendBaseUrl}/admin/kpi`;
  const isMeeting = args.requestKind === 'meeting';
  const what = isMeeting ? 'görüşme talebine' : 'mesaj talebine';
  const actions = isMeeting
    ? 'mentöre mesaj gönderebilir ya da iletişim bilgisini görebilirsiniz. Talep, görüşme saati geçince kendiliğinden kapanır.'
    : 'mentöre mesaj gönderebilir, iletişim bilgisini görebilir ya da uyarıyı yoksayabilirsiniz.';
  return send(
    args.toEmail,
    'Yanıt bekleyen bir mentorluk talebi var',
    `<p>Merhaba ${escapeHtml(args.adminName)},</p>
     <p>Mentör <strong>${escapeHtml(args.mentorName)}</strong>, bir mentinin ${what}
        <strong>${escapeHtml(args.daysWaiting)} gündür</strong> yanıt vermedi.</p>
     <p>Yönetici panelindeki "Yanıt bekleyen talepler" listesinden ${actions}</p>
     <p><a href="${escapeHtml(panelUrl)}">Yönetici panelini açın</a></p>`,
  );
}

// TT-03b: menti görüşme (randevu) talebi gönderdi, mentör onaylamadı/reddetmedi → 3. ve 7. gün
// mentöre hatırlatma. Menti adı ve talep mesajı e-postaya KONMAZ — yalnız görüşme saati + bağlantı.
export async function sendPendingMeetingReminderEmail(args: {
  toEmail: string;
  mentorName: string;
  scheduledAt: Date;
  reminderNo: 1 | 2;
}): Promise<boolean> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  const opening = args.reminderNo === 1
    ? 'Bir menti birkaç gün önce sizden görüşme talep etti ve yanıtınızı bekliyor.'
    : 'Bir mentinin görüşme talebi yaklaşık bir haftadır yanıtınızı bekliyor.';
  return send(
    args.toEmail,
    'Bir görüşme talebi yanıtınızı bekliyor',
    `<p>Merhaba ${escapeHtml(args.mentorName)},</p>
     <p>${opening} Talep edilen saat: <strong>${tarih}</strong> (Türkiye saati).</p>
     <p>Uygunsanız onaylayabilir, değilseniz talebi nazikçe reddedebilirsiniz — menti böylece başka bir saat seçebilir.</p>
     ${emailButton('/mentor', 'Talebi Görüntüle')}`,
  );
}

/** Platform yöneticisinin tek kullanımlık giriş bağlantısı (bkz. services/platformLoginLink.ts). */
export async function sendPlatformLoginLinkEmail(args: {
  toEmail: string;
  loginUrl: string;
  validMinutes: number;
}): Promise<boolean> {
  const url = escapeHtml(args.loginUrl);
  return send(
    args.toEmail,
    'MentiMentor yönetim paneline giriş bağlantın',
    `<p>Merhaba,</p>
     <p>Yönetim paneline girmek için düğmeye bas. Şifre gerekmez.</p>
     <p><a href="${url}" style="background:#6366f1;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;display:inline-block">Panele gir</a></p>
     <p>Bağlantı <strong>${escapeHtml(args.validMinutes)} dakika</strong> geçerlidir ve bir kez kullanılır. Kimseye iletme: bağlantıya basan herkes panele girebilir.</p>
     <p>Bu bağlantıyı sen istemediysen e-postayı silmen yeterli.</p>
     <p style="font-size:12px;color:#6b7280">Düğme çalışmazsa bu adresi tarayıcına yapıştır: ${url}</p>`,
  );
}

/** Yeni ya da yeniden gönderilen kurum başvurusu → platform yöneticisine haber. Başvuranın kişisel bilgisi yazılmaz. */
export async function sendTenantApplicationAlert(args: {
  toEmail: string;
  tenantName: string;
  isNew: boolean;
  needsReview: boolean;
}): Promise<boolean> {
  const heading = args.isNew ? 'Yeni kurum kaydı' : 'Kurum başvurusu yeniden gönderildi';
  const nextStep = args.needsReview
    ? 'Başvuru onayını bekliyor. Panelden inceleyip onaylayabilir ya da reddedebilirsin.'
    : 'Kurumsal e-posta adresiyle kaydolduğu için kendiliğinden onaylandı. Bir şey yapman gerekmiyor.';
  return send(
    args.toEmail,
    heading, // başvuranın yazdığı ad konuya konmaz: konu, güvenilen gönderenden gelen serbest metin olmasın
    `<p>Merhaba,</p>
     <p><strong>${escapeHtml(args.tenantName)}</strong> platforma başvurdu.</p>
     <p>${nextStep}</p>
     ${emailButton('/platform/dashboard', 'Kurumları gör')}`,
  );
}

export type AgreementEmailEvent = 'DRAFT' | 'CONFIRMED' | 'DECLINED' | 'RENEWAL_DUE' | 'RENEWED' | 'ENDED' | 'CLOSED';

const AGREEMENT_EMAIL_TEXT: Record<AgreementEmailEvent, { subject: string; body: (other: string) => string; button: string }> = {
  DRAFT: {
    subject: 'Mentörün sana bir anlaşma taslağı hazırladı',
    body: (other) => `${other} birlikte çalışmanız için hedefi, görüşme sıklığını ve süreyi yazdı. İnceleyip onaylayabilir ya da kabul etmeyebilirsin.`,
    button: 'Taslağı incele',
  },
  CONFIRMED: {
    subject: 'Mentin anlaşmayı onayladı',
    body: (other) => `${other} hazırladığın taslağı onayladı, anlaşmanız başladı.`,
    button: 'Anlaşmayı gör',
  },
  DECLINED: {
    subject: 'Mentin anlaşma taslağını kabul etmedi',
    body: (other) => `${other} hazırladığın taslağı kabul etmedi. Neyi değiştirmek istediğini konuşup yeni bir taslak hazırlayabilirsin. Görüşmeleriniz etkilenmez.`,
    button: 'Yeni taslak hazırla',
  },
  RENEWAL_DUE: {
    subject: 'Mentörlük anlaşmanın süresi doluyor',
    body: (other) => `${other} ile anlaşmanızın süresi dolmak üzere. Aynı koşullarla devam edebilir ya da anlaşmayı bitirebilirsiniz.`,
    button: 'Karar ver',
  },
  RENEWED: {
    subject: 'Mentörlük anlaşman yenilendi',
    body: (other) => `${other} anlaşmanızı aynı koşullarla yeniledi.`,
    button: 'Anlaşmayı gör',
  },
  ENDED: {
    subject: 'Mentörlük anlaşman bitirildi',
    body: (other) => `${other} anlaşmanızı bitirdi. Görüşme geçmişin silinmez.`,
    button: 'Panelime git',
  },
  // Kapanan hesabın adı anonimleştiği için kimin olduğu yazılmaz.
  CLOSED: {
    subject: 'Mentörlük anlaşman sona erdi',
    body: () => 'Birlikte çalıştığın kişi hesabını kapattı, bu yüzden anlaşmanız sona erdi. Görüşme geçmişin silinmez.',
    button: 'Panelime git',
  },
};

/** Anlaşma olayları (bkz. services/agreementNotices.ts). Hedef metni bilerek konmaz. */
export async function sendAgreementEmail(args: {
  event: AgreementEmailEvent;
  toEmail: string;
  recipientName: string;
  otherName: string;
  recipientSide: 'MENTOR' | 'MENTI';
  agreementId: string;
}): Promise<boolean> {
  const text = AGREEMENT_EMAIL_TEXT[args.event];
  const isOver = args.event === 'ENDED' || args.event === 'CLOSED';
  const mentiPath = isOver ? '/menti' : `/menti/agreement/${encodeURIComponent(args.agreementId)}`;
  return send(
    args.toEmail,
    text.subject,
    `<p>Merhaba ${escapeHtml(args.recipientName)},</p>
     <p>${text.body(`<strong>${escapeHtml(args.otherName)}</strong>`)}</p>
     ${emailButton(args.recipientSide === 'MENTOR' ? (args.event === 'CLOSED' ? '/mentor' : '/mentor/agreement') : mentiPath, text.button)}`,
  );
}
