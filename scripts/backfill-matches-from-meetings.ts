/**
 * S-08 geriye dönük doldurma — onaylı/tamamlanmış görüşmesi olup eşleşme (Match) kaydı olmayan
 * her (kurum, mentör, menti) çifti için eşleşme açar ve çiftin görüşmelerini bağlar. İdempotent.
 * Saf mantık + DB işi: src/services/meetingMatch.service.ts (runMatchBackfill). Bu dosya yalnız CLI.
 *
 * YAZDIĞI TABLOLAR (--apply'dan ÖNCE tarihli yedek al — root CLAUDE.md § KİŞİSEL MOD):
 *   "Match"        → yeni satır (çift başına en fazla 1)
 *   "Meeting"      → yalnız matchId sütunu (NULL olanlar doldurulur)
 *   "UserProfile"  → profili olmayan mentör/menti için varsayılan alanlı satır
 *
 * ⚠️ CANLI = LOKAL AYNI NEON DB → canlıda yalnız PO onayı + yedek sonrası.
 *
 * KULLANIM (backend dizininde):
 *   npx tsx scripts/backfill-matches-from-meetings.ts            # dry-run (yalnız sayılar, YAZMAZ)
 *   npx tsx scripts/backfill-matches-from-meetings.ts --apply    # uygula
 *   DATABASE_URL env'de yoksa aynı dizindeki .env'den okunur. Çıktıda kişi verisi YOK, yalnız sayılar.
 */
import { readFileSync } from 'node:fs';

function resolveDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const t = readFileSync('.env', 'utf8');
    const m = t.match(/^DATABASE_URL=(.*)$/m);
    if (m?.[1]) return m[1].trim().replace(/^["']|["']$/g, '').replace(/\r$/, '');
  } catch { /* .env yok */ }
  return undefined;
}

async function main(): Promise<void> {
  const url = resolveDatabaseUrl();
  if (!url) { console.error('[backfill-matches] HATA: DATABASE_URL bulunamadı.'); process.exit(1); }
  // src/db.ts istemcisi DATABASE_URL'i modül yüklenirken okur → servis bundan SONRA dinamik yüklenir.
  process.env.DATABASE_URL = url;

  const host = (url.split('@')[1] || '').split('/')[0] || '(bilinmiyor)';
  const APPLY = process.argv.includes('--apply');
  console.log(`[backfill-matches] hedef DB host: ${host}`);
  console.log(`[backfill-matches] mod: ${APPLY ? 'APPLY (yazacak)' : 'DRY-RUN (yazmaz)'}`);
  console.log('[backfill-matches] yazılacak tablolar: "Match" (yeni) · "Meeting".matchId · "UserProfile" (eksik profil)');

  const { runMatchBackfill } = await import('../src/services/meetingMatch.service.js');
  const { prisma } = await import('../src/db.js');
  try {
    if (APPLY) {
      console.log('[backfill-matches] APPLY modu — 5 sn içinde başlıyor (durdurmak için Ctrl+C)...');
      await new Promise((r) => setTimeout(r, 5000));
    }
    const r = await runMatchBackfill({ apply: APPLY });
    console.log(`[backfill-matches] kurum: ${r.tenants} | onaylı görüşmeli çift: ${r.pairs} | eşleşmesi EKSİK çift: ${r.missingMatches}`);
    if (!APPLY) {
      console.log(`[backfill-matches] DRY-RUN bitti. Bağlanacak görüşme: ${r.linkedMeetings}. Uygulamak için: npx tsx scripts/backfill-matches-from-meetings.ts --apply`);
      return;
    }
    console.log(`[backfill-matches] açılan eşleşme: ${r.created} | bağlanan görüşme: ${r.linkedMeetings} | başka kurumda eşleşmesi olan (atlandı): ${r.otherTenant}`);
    const again = await runMatchBackfill({ apply: false });
    console.log(`[backfill-matches] kalan eksik eşleşme (0 olmalı, başka-kurum hariç): ${again.missingMatches}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error('[backfill-matches] HATA:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
