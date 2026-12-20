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
  const by = cancelledBy(notes);
  if (by === 'mentör') return 'cancelled';
  if (by === 'menti') return null;
  return m.updatedAt.getTime() < m.endsAt.getTime() ? 'declined' : null;
}
