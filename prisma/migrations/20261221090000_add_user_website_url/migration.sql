-- KARAR-2 A — profilde tek serbest bağlantı alanı: User.websiteUrl (isteğe bağlı, https).
-- Additive: mevcut "User" tablosuna yalnız NULL'a izin veren YENİ bir kolon ekler. Varsayılan NULL →
-- mevcut satırlar geçerli kalır, hiçbir satır yeniden yazılmaz, hiçbir şey silinmez.
-- Neon shadow-DB uyumu: ADD COLUMN IF NOT EXISTS (idempotent — iki kez koşsa da hata vermez).
-- Geri alma (yalnız bu kolonu kaldırır; kolona yazılmış bağlantılar kaybolur):
--   ALTER TABLE "User" DROP COLUMN IF EXISTS "websiteUrl";

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "websiteUrl" TEXT;
