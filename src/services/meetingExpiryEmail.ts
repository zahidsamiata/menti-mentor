/**
 * PILOT-E: mentör yanıt vermeden saati geçen görüşme talebi için mentiye e-posta.
 *
 * Neden ayrı dosya: talep reddi/iptali/onayı mentiye e-posta ile bildiriliyordu, ama cron'un
 * kapattığı (süresi geçen) talep sessiz kalıyordu — menti talebinin neden "gerçekleşmedi"
 * olduğunu öğrenemiyordu. Gönderim emailService'in ortak `send` yardımcısını kullanır
 * (aynı SMTP taşıyıcısı, aynı teslim edilemez alıcı filtresi).
 *
 * Metin ret e-postası gibi nazik ve jeneriktir: mentörü suçlamaz, mentiyi değerlendirmez.
 */

import { send, formatMeetingTimeForEmail } from './emailService.js';
import { escapeHtml } from './htmlEscape.js';

export async function sendMeetingRequestExpiredEmail(args: {
  toEmail: string;
  mentiName: string;
  scheduledAt: Date;
}): Promise<boolean> {
  const tarih = escapeHtml(formatMeetingTimeForEmail(args.scheduledAt));
  return send(
    args.toEmail,
    'Görüşme Talebiniz Yanıtlanmadı',
    `<p>Merhaba ${escapeHtml(args.mentiName)},</p>
     <p><strong>${tarih}</strong> tarihli görüşme talebiniz, görüşme saatine kadar yanıtlanmadığı için kapandı.</p>
     <p>Bu durum sizinle ya da profilinizle ilgili bir değerlendirme değildir.</p>
     <p>Sisteme giriş yapıp Görüşmelerim bölümünden yeni bir saat için talep gönderebilirsiniz.</p>`,
  );
}
