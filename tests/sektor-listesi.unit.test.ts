import { describe, expect, it } from 'vitest';
import { replaceSelectedSector } from '../src/controllers/onboardingController.js';
import { summarizeSectorsKAnonymous } from '../src/services/mask.js';
import { matchesSector, summarizeAvailableSectors } from '../src/services/matching.js';
import { computeSectorScore } from '../src/services/scoring.js';
import { canonicalSectorTag, canonicalSectorTags, industryCodeOf, sectorTagKey } from '../src/services/sectorCatalog.js';

// Eski kayıtlarda 'İ'.toLowerCase() yüzünden görünmez birleşen nokta vardı.
const LEGACY_HR = 'İnsan Kaynakları'.toLowerCase();

describe('sektör listesi: yazım farkları', () => {
  it('harf boyu, Türkçe harf ve ayraç farkı aynı anahtarı verir', () => {
    expect(new Set(['YAZILIM', 'yazilim', ' Yazılım '].map(sectorTagKey)).size).toBe(1);
    expect(sectorTagKey('yapay-zeka')).toBe(sectorTagKey('Yapay Zeka'));
    expect(sectorTagKey(LEGACY_HR)).toBe(sectorTagKey('insan kaynakları'));
  });

  it('farklı alanlar birbirine karışmaz', () => {
    expect(sectorTagKey('finans')).not.toBe(sectorTagKey('fintek'));
  });

  it('listedeki alan listenin yazımıyla, listede olmayan küçük harfle saklanır', () => {
    expect(canonicalSectorTag('SAGLIK')).toBe('sağlık');
    expect(canonicalSectorTag(LEGACY_HR)).toBe('insan kaynakları');
    expect(canonicalSectorTag('Oyun  Tasarımı')).toBe('oyun tasarımı');
    expect(canonicalSectorTags(['Finans', 'FİNANS', 'hukuk'])).toEqual(['finans', 'hukuk']);
  });

  it('taksonomi kodu son liste sektöründen gelir; "Diğer" ve bilinmeyen alan kodsuzdur', () => {
    expect(industryCodeOf(['teknoloji', 'oyun tasarımı', 'finans'])).toBe('FIN');
    expect(industryCodeOf(['diğer'])).toBeNull();
    expect(industryCodeOf(['oyun tasarımı'])).toBeNull();
  });
});

describe('eşleştirme yazım farkından etkilenmez', () => {
  it('aynı alanı farklı yazan iki kişi tam puan alır', () => {
    expect(computeSectorScore(['yazilim'], ['yazılım'])).toBe(100);
    expect(computeSectorScore([LEGACY_HR], ['insan kaynakları'])).toBe(100);
  });

  it('"Diğer" hangi yazımla olursa olsun ortak alan sayılmaz', () => {
    expect(computeSectorScore(['Diger'], ['diğer'])).toBe(0);
  });

  it('filtre ve alan sayıları farklı yazımları tek alanda toplar', () => {
    expect(matchesSector(['yazılım'], 'YAZILIM')).toBe(true);
    expect(summarizeAvailableSectors([['yazılım'], ['yazilim']])).toEqual([{ sector: 'yazılım', count: 2 }]);
    const mentors = Array.from({ length: 6 }, (_, i) => [i % 2 ? LEGACY_HR : 'insan kaynakları']);
    expect(summarizeSectorsKAnonymous(mentors, false)).toEqual([{ sector: 'insan kaynakları', count: 6 }]);
  });
});

describe('kayıt formunda sektör düzeltme', () => {
  it('eski yazımla kayıtlı sektörün yerine yenisi geçer, onaylı etiket kalır', () => {
    expect(replaceSelectedSector(['oyun tasarımı', LEGACY_HR], 'finans')).toEqual(['oyun tasarımı', 'finans']);
  });
});
