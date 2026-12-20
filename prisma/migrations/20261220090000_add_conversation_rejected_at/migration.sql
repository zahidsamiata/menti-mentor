-- Conversation.rejectedAt — U-18 (KARAR-97 EVET · KARAR-22 B): mentör kendisine gelen mesaj
-- talebini (konuşmayı) nazikçe reddedebilir. Dolu olunca konuşma kapanır; iki taraf da yeni mesaj
-- yazamaz. Ret sebebi saklanmaz. Match satırı yazılmaz.
-- Eski PR'lardaki (backend #148) 20260926120000 zaman damgası BİLEREK yeniden kullanılmadı.
-- Additive + nullable (TIMESTAMP(3), default YOK) → mevcut kayıtlar DEĞİŞMEZ, veri kaybı YOK, backfill YOK.
-- Neon shadow-DB güvenli deseni: ADD COLUMN IF NOT EXISTS (idempotent, iki kez çalışsa da bozmaz).
-- ⚠️ BU TUR ÇALIŞTIRILMADI — yalnız dosya üretildi. Uygulama (AYRI TUR, PO "EVET"i ZORUNLU —
--    canlı=lokal aynı Neon): ÖNCE tarihli yedek tablo
--   `CREATE TABLE "Conversation_yedek_YYYYMMDD" AS TABLE "Conversation";` (satır sayısı 02-ILERLEME'ye),
--   sonra `prisma db execute --file prisma/migrations/20261220090000_add_conversation_rejected_at/migration.sql`
--   + `prisma migrate resolve --applied 20261220090000_add_conversation_rejected_at`
-- (CLAUDE.md Migration Kuralı: `db push --accept-data-loss` YASAK.)

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "rejectedAt" TIMESTAMP(3);
