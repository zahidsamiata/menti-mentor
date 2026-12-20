-- BF-3 — Big Five senaryo akışı: cevap tablosu + kullanıcı profil kolonu.
-- Additive: yalnız YENİ tablo + indeks + FK ve User'a YENİ, boş (nullable) bir kolon ekler.
-- Mevcut hiçbir kolon değişmez, mevcut veri ETKİLENMEZ (yeni kolon tüm satırlarda NULL başlar).
-- Bayrak (BIG_FIVE_TEST_ENABLED) kapalıyken hiçbir kod bu tabloya/kolona yazmaz.
--
-- Neon shadow-DB uyumu: tablo/indeks/kolon IF NOT EXISTS (idempotent), FK için DO $$ +
-- duplicate_object guard (PostgreSQL "ADD CONSTRAINT IF NOT EXISTS" desteklemiyor).
--
-- Uygulama (PO'nun EVET'i + tarihli yedek sonrası, CANLI=LOKAL AYNI Neon kuralı):
--   `prisma db execute --file <bu dosya>` + ardından
--   `prisma migrate resolve --applied 20261220170000_add_big_five_responses`
-- (CLAUDE.md Migration Kuralı: `db push --accept-data-loss` YASAK.)
--
-- Geri alma (yeni tablo/kolon — mevcut veriye dokunmaz):
--   DROP TABLE IF EXISTS "BigFiveResponse";
--   ALTER TABLE "User" DROP COLUMN IF EXISTS "bigFiveProfile";

-- AlterTable: kullanıcı başına hesaplanmış Big Five profili ({o,c,e,a,n,answered})
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "bigFiveProfile" JSONB;

-- CreateTable
CREATE TABLE IF NOT EXISTS "BigFiveResponse" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scenarioCode" TEXT NOT NULL,
    "mostKey" TEXT NOT NULL,
    "leastKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BigFiveResponse_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: her senaryo kişi başına bir kez
CREATE UNIQUE INDEX IF NOT EXISTS "BigFiveResponse_userId_scenarioCode_key" ON "BigFiveResponse"("userId", "scenarioCode");

-- AddForeignKey: BigFiveResponse.userId → User.id (idempotent guard)
DO $$ BEGIN
  ALTER TABLE "BigFiveResponse" ADD CONSTRAINT "BigFiveResponse_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;
