-- PN-12 (KARAR-44 C md.6) — PlatformFeedback: üyelerin her sayfadan platforma yazdığı öneri / hata
-- bildirimi. YALNIZ platform yöneticisi okur.
-- Additive: yalnız YENİ tablo + indeks + FK ekler. Mevcut hiçbir tabloya ALTER YOK, mevcut veri
-- ETKİLENMEZ (bu tablo daha önce hiç yoktu — yedek konusu yok).
-- Neon shadow-DB uyumu: tablo/indeks IF NOT EXISTS (idempotent), FK için DO $$ + duplicate_object
-- guard (PostgreSQL "ADD CONSTRAINT IF NOT EXISTS" desteklemiyor).
-- Geri alma (yalnız bu tablo; içindeki bildirimler kaybolur, başka veri etkilenmez):
--   DROP TABLE IF EXISTS "PlatformFeedback";

-- CreateTable
CREATE TABLE IF NOT EXISTS "PlatformFeedback" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "pagePath" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PlatformFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: platform listesi (en yeni önce)
CREATE INDEX IF NOT EXISTS "PlatformFeedback_createdAt_idx" ON "PlatformFeedback"("createdAt");

-- CreateIndex: kullanıcı başı günlük üst sınır sayımı + KVKK dışa aktarma
CREATE INDEX IF NOT EXISTS "PlatformFeedback_userId_createdAt_idx" ON "PlatformFeedback"("userId", "createdAt");

-- AddForeignKey: PlatformFeedback.userId → User.id (idempotent guard)
DO $$ BEGIN
  ALTER TABLE "PlatformFeedback" ADD CONSTRAINT "PlatformFeedback_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- AddForeignKey: PlatformFeedback.tenantId → Tenant.id (idempotent guard)
DO $$ BEGIN
  ALTER TABLE "PlatformFeedback" ADD CONSTRAINT "PlatformFeedback_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;
