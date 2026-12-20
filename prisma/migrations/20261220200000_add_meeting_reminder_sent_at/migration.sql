-- HATIRLATMA — Meeting: yaklaşan görüşme hatırlatma e-postası işaretleri (çift gönderim koruması).
-- reminder24hSentAt (~24 saat önce) · reminder1hSentAt (~1 saat önce).
-- Yalnız ekleme + nullable (TIMESTAMP(3), default YOK) → mevcut kayıtlar değişmez, veri kaybı YOK, backfill YOK.
-- Neon shadow-DB güvenli deseni: ADD COLUMN IF NOT EXISTS (iki kez çalışsa da bozmaz).
-- ⚠️ BU DOSYA ÇALIŞTIRILMADI. Uygulamadan ÖNCE "Meeting" için tarihli yedek tablo alınır
--    (adı + satır sayısı 02-ILERLEME.md'ye). Dockerfile açılışta `prisma migrate deploy` çalıştırır →
--    merge = canlı DB değişikliği. (`db push --accept-data-loss` YASAK.)

-- AlterTable
ALTER TABLE "Meeting" ADD COLUMN IF NOT EXISTS "reminder24hSentAt" TIMESTAMP(3);
ALTER TABLE "Meeting" ADD COLUMN IF NOT EXISTS "reminder1hSentAt" TIMESTAMP(3);
