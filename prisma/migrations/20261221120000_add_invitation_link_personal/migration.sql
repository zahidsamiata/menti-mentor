-- U-12C (KARAR-82 C) — kişiye özel, e-postaya bağlı, tek kullanımlık davet.
-- Mevcut "InvitationLink" tablosunu (U-12B) yeniden kullanır; üç YENİ, NULL'a izin veren kolon ekler:
--   "email"    TEXT          — davet edilen e-posta (küçük harf); NULL = toplu bağlantı (mevcut davranış)
--   "usedAt"   TIMESTAMP(3)  — kişiye özel davetle kayıt anı (tek kullanım); NULL = kullanılmadı
--   "usedById" TEXT          — davetle oluşan kullanıcının id'si (iz)
-- Additive: varsayılan NULL → mevcut satırlar (toplu bağlantılar) aynen geçerli kalır, hiçbir satır
-- yeniden yazılmaz, hiçbir şey silinmez.
-- Neon shadow-DB uyumu: ADD COLUMN IF NOT EXISTS (idempotent).
-- Geri alma (kişiye özel davetler e-posta bağını ve kullanım izini kaybeder; önce kod geri alınmalı):
--   ALTER TABLE "InvitationLink" DROP COLUMN IF EXISTS "usedById";
--   ALTER TABLE "InvitationLink" DROP COLUMN IF EXISTS "usedAt";
--   ALTER TABLE "InvitationLink" DROP COLUMN IF EXISTS "email";

ALTER TABLE "InvitationLink" ADD COLUMN IF NOT EXISTS "email" TEXT;
ALTER TABLE "InvitationLink" ADD COLUMN IF NOT EXISTS "usedAt" TIMESTAMP(3);
ALTER TABLE "InvitationLink" ADD COLUMN IF NOT EXISTS "usedById" TEXT;
