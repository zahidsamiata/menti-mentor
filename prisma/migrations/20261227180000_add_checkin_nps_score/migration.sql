-- PN-10 (KARAR-44 C md.4 + KARAR-89 B): 3. ay görüşme değerlendirmesindeki tek tavsiye sorusu
-- ("Bu mentörlük programını bir arkadaşına önerir misin?" 0-10).
--   "npsScore" INTEGER — NULL = soru sorulmadı ya da boş bırakıldı.
-- Additive: varsayılan NULL → mevcut değerlendirmeler değişmez, hiçbir satır yeniden yazılmaz ya da silinmez.
-- Neon shadow-DB uyumu: ADD COLUMN IF NOT EXISTS (idempotent).
-- Geri alma (toplanan tavsiye puanları kaybolur; önce kod geri alınmalı):
--   ALTER TABLE "MeetingCheckIn" DROP COLUMN IF EXISTS "npsScore";

ALTER TABLE "MeetingCheckIn" ADD COLUMN IF NOT EXISTS "npsScore" INTEGER;
