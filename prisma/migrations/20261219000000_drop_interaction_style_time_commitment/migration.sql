-- ─────────────────────────────────────────────────────────────────────────────
-- Migration: drop_interaction_style_time_commitment  (PN-13 + PN-15)
-- PN-13 (KARAR-107 EVET, PO NOTU 2026-10-27 (2)): "görev bazlı / sohbet bazlı" tercihi
--   (User.interactionStyle) kaldırılır — yerini supportApproach aldı (her iki rol).
-- PN-15 (PO NOTU 2026-10-27 (2)): görüşme sıklığı tercihi (User.timeCommitment) ve
--   eşleştirmedeki zaman uyumu filtresi kaldırılır.
-- ⛔ VERİ KAYBI: iki kolondaki değerler silinir. Uygulamadan ÖNCE tarihli yedek tablo alınır
--   (ör. "User_backup_PN13_PN15_YYYYMMDD": id + interactionStyle + timeCommitment) ve
--   satır sayısı docs/otonom/02-ILERLEME.md'ye yazılır. Kod arşivi: docs/arsiv/silinenler-2026-12-19.md.
-- Neon uyumlu: DROP ... IF EXISTS (idempotent). Enum tipleri yalnız User'da kullanılıyordu.
-- (CLAUDE.md: `db push --accept-data-loss` YASAK.)
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "User" DROP COLUMN IF EXISTS "interactionStyle";
ALTER TABLE "User" DROP COLUMN IF EXISTS "timeCommitment";

DROP TYPE IF EXISTS "InteractionStyle";
DROP TYPE IF EXISTS "TimeCommitment";
