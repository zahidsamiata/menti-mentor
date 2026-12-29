-- SharedSector: platform yöneticisinin bütün kurumların listesine açtığı sektörler (PO 2026-12-29).
-- Additive: yalnız YENİ tablo + indeks ekler. Mevcut hiçbir tabloya ALTER YOK, mevcut veri
-- ETKİLENMEZ (bu tablo daha önce hiç yoktu — yedek konusu yok).
-- Neon shadow-DB uyumu: IF NOT EXISTS (idempotent).
-- Geri alma (önce kod geri alınmalı; açılmış alanlar kaybolur, başka veri etkilenmez):
--   DROP TABLE IF EXISTS "SharedSector";

-- CreateTable
CREATE TABLE IF NOT EXISTS "SharedSector" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SharedSector_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SharedSector_key_key" ON "SharedSector"("key");
