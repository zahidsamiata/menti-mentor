/**
 * Mentörlük anlaşması olaylarını e-postayla haber verir. Zil bildirimleri ayrıca notificationFeed'de
 * kayıttan türetilir. Hedef metni e-postaya konmaz (kişisel içerik).
 */
import { prisma } from '../db.js';
import { USER_CONTACT_SELECT } from '../utils/userSelect.js';
import { sendAgreementEmail, type AgreementEmailEvent } from './emailService.js';
import { logger } from './logger.js';

type Side = 'MENTOR' | 'MENTI';

/** Haber alacak taraf(lar)a gönderir. Hata akışı bozmaz: anlaşma işlemi zaten kaydedilmiştir. */
export async function notifyAgreement(
  event: AgreementEmailEvent,
  agreementId: string,
  recipients: readonly Side[],
): Promise<void> {
  try {
    const agreement = await prisma.mentorshipAgreement.findUnique({
      where: { id: agreementId },
      select: {
        id: true,
        mentor: { select: { ...USER_CONTACT_SELECT, isActive: true } },
        menti: { select: { ...USER_CONTACT_SELECT, isActive: true } },
      },
    });
    if (!agreement) return;

    await Promise.all(recipients.map(async (side) => {
      const [recipient, other] = side === 'MENTOR'
        ? [agreement.mentor, agreement.menti]
        : [agreement.menti, agreement.mentor];
      if (!recipient.isActive) return;
      await sendAgreementEmail({
        event,
        toEmail: recipient.email,
        recipientName: recipient.fullName,
        otherName: other.fullName,
        recipientSide: side,
        agreementId: agreement.id,
      });
    }));
  } catch (err) {
    void logger.error('SYSTEM', 'Anlaşma bildirimi gönderilemedi', {
      agreementId, event, error: err instanceof Error ? err.message : String(err),
    });
  }
}
