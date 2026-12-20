-- PN-16 (KARAR-98 EVET, PO tarifi) — Conversation: yanıtsız talep hatırlatma / yönetici uyarısı alanları.
-- mentorReminder1SentAt (3. gün) · mentorReminder2SentAt (7. gün) · adminEscalatedAt (10. gün e-postası)
-- · adminDismissedAt (yönetici panelde "yoksay").
-- Yalnız ekleme + nullable (TIMESTAMP(3), default YOK) → mevcut kayıtlar değişmez, veri kaybı YOK, backfill YOK.
-- Neon shadow-DB güvenli deseni: ADD COLUMN IF NOT EXISTS (iki kez çalışsa da bozmaz).
-- ⚠️ BU DOSYA ÇALIŞTIRILMADI. Uygulamadan ÖNCE "Conversation" için tarihli yedek tablo alınır
--    (adı + satır sayısı 02-ILERLEME.md'ye). Dockerfile açılışta `prisma migrate deploy` çalıştırır →
--    merge = canlı DB değişikliği. (`db push --accept-data-loss` YASAK.)

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "mentorReminder1SentAt" TIMESTAMP(3);
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "mentorReminder2SentAt" TIMESTAMP(3);
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "adminEscalatedAt" TIMESTAMP(3);
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "adminDismissedAt" TIMESTAMP(3);
