-- TenantMembership.certLastAttemptAt + certPrevAttemptAt — sertifika sınavı KAYAN 24 SAAT
-- deneme sınırı (madde 158 · kuyruk I-08 · KARAR-135: 24 saatte en fazla 2 deneme; sonraki
-- hak, son iki denemenin öncekisinin üzerinden 24 saat geçince açılır).
-- Additive + nullable (default YOK) → mevcut kayıtlar DEĞİŞMEZ, veri kaybı YOK, backfill YOK.
--   null = "pencerede deneme yok" sayılır; mevcut cooldownUntil molaları aynen geçerli kalır.
-- Neon shadow-DB güvenli deseni: ADD COLUMN IF NOT EXISTS (idempotent, iki kez çalışsa da bozmaz).
-- ⚠️ BU TUR ÇALIŞTIRILMADI — yalnız dosya üretildi. Uygulama (AYRI TUR, PO "EVET"i ZORUNLU —
--    canlı=lokal aynı Neon): ÖNCE tarihli yedek tablo
--   `CREATE TABLE "TenantMembership_yedek_YYYYMMDD" AS TABLE "TenantMembership";` (satır sayısı 02-ILERLEME'ye),
--   sonra `prisma db execute --file prisma/migrations/20261219120000_add_cert_attempt_times/migration.sql`
--   + `prisma migrate resolve --applied 20261219120000_add_cert_attempt_times`
-- (CLAUDE.md Migration Kuralı: `db push --accept-data-loss` YASAK.)

-- AlterTable
ALTER TABLE "TenantMembership" ADD COLUMN IF NOT EXISTS "certLastAttemptAt" TIMESTAMP(3);
ALTER TABLE "TenantMembership" ADD COLUMN IF NOT EXISTS "certPrevAttemptAt" TIMESTAMP(3);
