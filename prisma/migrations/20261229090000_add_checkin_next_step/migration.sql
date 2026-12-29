-- Görüşme değerlendirmesi: "hedefe yaklaşma" puanının yerini mentinin kendi adımı alır.
--   "nextStep"       VARCHAR(200)      — mentinin görüşmeden çıktığı adım; NULL = net adım yok ya da eski kayıt
--   "stepResult"     CheckInStepResult — önceki adımın sonucu; NULL = sorulmadı
--   "progressRating" artık NULL olabilir; eski puanlar olduğu gibi kalır
-- Additive: mevcut satırlar yeniden yazılmaz, hiçbir şey silinmez. Neon shadow-DB uyumu: idempotent.
-- Uygulamadan önce "MeetingCheckIn" tablosunun tarihli yedeği alınır.
-- Geri alma (yazılan adımlar kaybolur; önce kod geri alınmalı):
--   ALTER TABLE "MeetingCheckIn" DROP COLUMN IF EXISTS "stepResult";
--   ALTER TABLE "MeetingCheckIn" DROP COLUMN IF EXISTS "nextStep";
--   DROP TYPE IF EXISTS "CheckInStepResult";
--   "progressRating" için NOT NULL'a dönmeden önce NULL satırlara puan verilmelidir.

DO $$ BEGIN
  CREATE TYPE "CheckInStepResult" AS ENUM ('YAPTIM', 'BASLADIM', 'YAPAMADIM');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "MeetingCheckIn" ADD COLUMN IF NOT EXISTS "nextStep" VARCHAR(200);
ALTER TABLE "MeetingCheckIn" ADD COLUMN IF NOT EXISTS "stepResult" "CheckInStepResult";
ALTER TABLE "MeetingCheckIn" ALTER COLUMN "progressRating" DROP NOT NULL;
