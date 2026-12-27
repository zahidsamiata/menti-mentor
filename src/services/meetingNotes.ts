/**
 * PILOT-E: görüşme durum notları — tek kaynak.
 *
 * Neden var: CANCELLED tek bir enum değeri; "mentör reddetti", "taraflardan biri iptal etti",
 * "süresi geçti" ve "gerçekleşmedi" ayrımı yalnız `notes` alanındaki sabit biçimden çıkar
 * (yeni enum = migration; pilot için bilinçli olarak eklenmedi). Bu biçimler eskiden
 * controller ve cron içinde inline yazılıyordu; özet ucu (GET /api/meetings/summary) da
 * aynı ayrımı yapmak zorunda olduğu için biçim burada tek yerde tutulur.
 *
 * `notes` mentörün iç notudur (ret gerekçesi dahil) — menti'ye ASLA dönmez. Sınıflandırma
 * yalnız kategori üretir; metin dışarı çıkmaz.
 */

/** Cron (runExpirePendingMeetingsCron): görüşme saatine kadar yanıtlanmayan talep. */
export const EXPIRED_PENDING_NOTE = 'Süresi geçti: görüşme saatine kadar yanıtlanmadı.';

/** approveMeetingByMentor: onaylanan talep yüzünden aynı saatteki diğer talepler otomatik reddedilir. */
export const AUTO_DECLINED_NOTE = 'Mentör bu saat için başka bir talebi onayladı.';

/**
 * approveMeetingByMentor: mentinin aynı saatte BAŞKA mentöre açtığı bekleyen talep, bu onayla düşer.
 * Menti kendi seçimiyle kesinleştirdiği için ona bildirilmez; iki tarafa "menti iptal etti" görünür.
 */
export const MENTI_BOOKED_ELSEWHERE_NOTE = 'Menti bu saat için başka bir mentörle görüşmesini kesinleştirdi.';

/** gdprService (QA A-03): taraflardan biri hesabını kapattığı için kapanan gelecek görüşme. */
export const ACCOUNT_CLOSED_NOTE = 'İptal edildi: taraflardan biri hesabını kapattı.';

/**
 * POST /api/meetings/:meetingId/not-held: taraflardan biri "görüşme yapılmadı" dedi
 * (otomatik tamamlanmış, kimsenin değerlendirmediği görüşme). Serbest metin YOK — sabit not.
 */
export const NOT_HELD_NOTE = 'Görüşme yapılmadı (katılımcı bildirdi).';

/** adminMeetingClosure: yönetici tarafı askıya aldı/reddetti ya da çifti engelledi. Neden yazılmaz. */
export const ADMIN_CANCELLED_NOTE = 'İptal edildi (kurum yöneticisi).';

export type CancelRole = 'mentör' | 'menti';

/** cancelMeeting'in `notes`'a yazdığı metin. */
export function buildCancelNote(role: CancelRole, reason?: string): string {
  return reason ? `İptal (${role}): ${reason}` : `İptal edildi (${role}).`;
}

function cancelledBy(notes: string): CancelRole | null {
  for (const role of ['mentör', 'menti'] as const) {
    if (notes.startsWith(`İptal (${role}):`) || notes === `İptal edildi (${role}).`) return role;
  }
  return null;
}

/** Menti'ye gösterilecek değişiklik türü. `null` = menti'ye bildirilmez. */
export type MenteeUpdateKind = 'approved' | 'declined' | 'cancelled' | 'expired';

export type MeetingForClassification = {
  status:    string;
  notes:     string | null;
  endsAt:    Date;
  updatedAt: Date;
};

/**
 * Mentinin "son bakışından beri" görmesi gereken değişikliği sınıflandırır.
 * - SCHEDULED → onaylandı
 * - CANCELLED + süre notu → süresi geçti
 * - CANCELLED + mentör iptali → iptal edildi (menti kendi iptalini zaten biliyor → null)
 * - CANCELLED, görüşme bitmeden güncellenmiş → mentör reddetti
 * - CANCELLED, görüşme bittikten sonra güncellenmiş → "gerçekleşmedi" işareti (bildirilmez)
 */
export function classifyMenteeUpdate(m: MeetingForClassification): MenteeUpdateKind | null {
  if (m.status === 'SCHEDULED') return 'approved';
  if (m.status !== 'CANCELLED') return null;
  const notes = m.notes ?? '';
  if (notes === EXPIRED_PENDING_NOTE) return 'expired';
  if (notes === ACCOUNT_CLOSED_NOTE || notes === ADMIN_CANCELLED_NOTE) return 'cancelled';
  if (notes === MENTI_BOOKED_ELSEWHERE_NOTE) return null;
  const by = cancelledBy(notes);
  if (by === 'mentör') return 'cancelled';
  if (by === 'menti') return null;
  return m.updatedAt.getTime() < m.endsAt.getTime() ? 'declined' : null;
}

/**
 * QA A-02: iptal edilmiş (CANCELLED) görüşmenin NEDEN kapandığı — her iki tarafa da döner.
 * Yalnız kategori döner, `notes` metni (mentörün gerekçesi) dışarı çıkmaz (KARAR-22 B).
 * - declined: mentör talebi reddetti · auto_declined: mentör aynı saat için başka talebi onayladı
 * - cancelled_by_mentor / cancelled_by_menti: onaylı ya da bekleyen görüşme iptal edildi
 * - expired: görüşme saatine kadar yanıtlanmadı · account_closed: taraflardan biri hesabını kapattı
 * - cancelled_by_admin: kurum yöneticisi kapattı (üye askıda/reddedildi ya da çift engellendi)
 * - not_happened: tamamlanmış görüşme sonradan "gerçekleşmedi" işaretlendi
 */
export type CancellationKind =
  | 'declined' | 'auto_declined' | 'cancelled_by_mentor' | 'cancelled_by_menti'
  | 'expired' | 'account_closed' | 'cancelled_by_admin' | 'not_happened';

export function classifyCancellation(m: MeetingForClassification): CancellationKind | null {
  if (m.status !== 'CANCELLED') return null;
  const notes = m.notes ?? '';
  if (notes === EXPIRED_PENDING_NOTE) return 'expired';
  if (notes === AUTO_DECLINED_NOTE) return 'auto_declined';
  if (notes === ACCOUNT_CLOSED_NOTE) return 'account_closed';
  if (notes === ADMIN_CANCELLED_NOTE) return 'cancelled_by_admin';
  if (notes === MENTI_BOOKED_ELSEWHERE_NOTE) return 'cancelled_by_menti';
  if (notes === NOT_HELD_NOTE) return 'not_happened';
  const by = cancelledBy(notes);
  if (by === 'mentör') return 'cancelled_by_mentor';
  if (by === 'menti') return 'cancelled_by_menti';
  return m.updatedAt.getTime() < m.endsAt.getTime() ? 'declined' : 'not_happened';
}
