-- KARAR-21 A — kurum anketi sorusuna cevap tipi: Likert (varsayılan, eski davranış) + çoktan seçmeli.
-- Additive: YENİ enum tipi "QuestionAnswerType" + mevcut "Question" tablosuna iki YENİ kolon.
--   "answerType" NOT NULL DEFAULT 'LIKERT' → mevcut her soru LIKERT olur (bugünkü davranışla aynı).
--   "options"    NOT NULL DEFAULT '{}'     → mevcut her soruda boş şık listesi.
-- Mevcut satırlar yeniden yazılmaz (sabit varsayılan, PostgreSQL 11+ yalnız katalog değişikliği),
-- hiçbir şey silinmez. UserResponse DEĞİŞMEZ: çoktan seçmeli cevap da mevcut "value" (Int) kolonuna
-- seçilen şıkkın 1'den başlayan sırası olarak yazılır.
-- Neon shadow-DB uyumu: enum için DO $$ + duplicate_object guard, kolonlar ADD COLUMN IF NOT EXISTS.
-- Geri alma (çoktan seçmeli sorular şıklarını kaybeder; önce kod geri alınmalı):
--   ALTER TABLE "Question" DROP COLUMN IF EXISTS "options";
--   ALTER TABLE "Question" DROP COLUMN IF EXISTS "answerType";
--   DROP TYPE IF EXISTS "QuestionAnswerType";

-- CreateEnum (idempotent guard)
DO $$ BEGIN
  CREATE TYPE "QuestionAnswerType" AS ENUM ('LIKERT', 'MULTIPLE_CHOICE');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- AlterTable
ALTER TABLE "Question" ADD COLUMN IF NOT EXISTS "answerType" "QuestionAnswerType" NOT NULL DEFAULT 'LIKERT';
ALTER TABLE "Question" ADD COLUMN IF NOT EXISTS "options" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
