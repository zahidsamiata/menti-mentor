/**
 * Big Five senaryo bankası — 39 senaryo · 117 şık (5 çekirdek + 34 havuz).
 *
 * Kaynak (dondurulmuş, PO onaylı içerik): çatı reposu
 * `docs/raporlar/icerik/senaryo-bankasi-2026-09-03.md`. Senaryo ve şık metinleri
 * AYNEN alınmıştır; belgede satır kırılımıyla bölünmüş metinler tek boşlukla birleştirildi.
 *
 * Format (belgenin "ön bölüm"ü): ölçek yok · her senaryoda 3 şık · kişi "en çok ben /
 * en az ben" seçer · şık sırası her gösterimde karıştırılır (bu dosya sırayı belge
 * sırasında tutar; karıştırma gösterim katmanının işidir).
 *
 * Kodlar: çekirdek `BF_CORE_1..5`, havuz belge sırasıyla `BF_P01..BF_P34`.
 * Belgedeki özgün etiket (`U1`, `D3`…) `sourceRef` alanında durur. `U5` ve `A7`
 * belgede bilinçli olarak boştur/çıkarılmıştır → bankada YOK, numaraları yeniden
 * kullanılmaz (havuz sırası onları atlar).
 *
 * Ağırlıklar elle yazılmaz: her şıkkın belgedeki etiketi (`tag`) tek bir sabit
 * (`BIG_FIVE_TAG_WEIGHTS`) üzerinden sayıya çevrilir. Akış: `services/bigFiveProfileService.ts`
 * (BF-3; bayrak: `config.features.bigFiveTestEnabled`, varsayılan açık — kapatmak: BIG_FIVE_TEST_ENABLED=false).
 */

import type { OceanKey } from '../services/scoring.config.js';

export type BigFiveTier = 'CORE' | 'POOL';

/** Belgedeki boyut adları: açıklık · sorumluluk · dışadönüklük · uyumluluk · (duygusal) denge. */
export type BigFiveDimension =
  | 'openness'
  | 'conscientiousness'
  | 'extraversion'
  | 'agreeableness'
  | 'emotionalStability';

/** Belgedeki seviye etiketi: yüksek · orta · düşük. */
export type BigFiveTagLevel = 'HIGH' | 'MEDIUM' | 'LOW';

export interface BigFiveTag {
  dimension: BigFiveDimension;
  level: BigFiveTagLevel;
  /** Belgede "(yan sinyal)" olarak işaretli şık. */
  sideSignal: boolean;
}

export type BigFiveOptionKey = 'A' | 'B' | 'C';

export type BigFiveWeights = Record<OceanKey, number>;

export interface BigFiveOption {
  key: BigFiveOptionKey;
  label: string;
  tag: BigFiveTag;
  weights: BigFiveWeights;
}

export interface BigFiveScenario {
  code: string;
  tier: BigFiveTier;
  /** Çekirdekte 1-5; havuzda belge sırası 1-34. */
  sequence: number;
  /** Belgedeki özgün etiket: çekirdek `1`..`5`, havuz `U1`, `D3`… */
  sourceRef: string;
  /** Havuz senaryosunun belge bölümündeki hedef boyutu; çekirdekte belge boyut belirtmez. */
  dimension?: BigFiveDimension;
  scenario: string;
  options: BigFiveOption[];
}

/**
 * Etiket → sayı çevirisi. PO 2026-12-20: teknik karar ajana bırakıldı; değerler aşağıdaki gibi
 * kesinleşti:
 *   yüksek +3 · orta +1 · düşük −3 · yan sinyal = seviye değeri × 0.5
 *   (yüksek yan sinyal +1.5, düşük yan sinyal −1.5, orta yan sinyal +0.5).
 * `orta` bilinçli olarak 0 DEĞİLDİR: puanlayıcı 0 ağırlığı atlar, orta şık sayılmazdı.
 * Boyut → OCEAN eşlemesi: duygusal denge `n` (nevrotiklik) kanalına TERS işaretle
 * yazılır — yüksek denge = negatif `n`.
 */
export const BIG_FIVE_TAG_WEIGHTS = {
  level: { HIGH: 3, MEDIUM: 1, LOW: -3 } as Record<BigFiveTagLevel, number>,
  sideSignalFactor: 0.5,
  dimension: {
    openness: { key: 'o', sign: 1 },
    conscientiousness: { key: 'c', sign: 1 },
    extraversion: { key: 'e', sign: 1 },
    agreeableness: { key: 'a', sign: 1 },
    emotionalStability: { key: 'n', sign: -1 },
  } as Record<BigFiveDimension, { key: OceanKey; sign: 1 | -1 }>,
} as const;

/** Bir etiketi 5 boyutlu ağırlık vektörüne çevirir (etiketlenmeyen boyutlar 0). */
export function tagToWeights(tag: BigFiveTag): BigFiveWeights {
  const weights: BigFiveWeights = { o: 0, c: 0, e: 0, a: 0, n: 0 };
  const { key, sign } = BIG_FIVE_TAG_WEIGHTS.dimension[tag.dimension];
  const factor = tag.sideSignal ? BIG_FIVE_TAG_WEIGHTS.sideSignalFactor : 1;
  weights[key] = sign * BIG_FIVE_TAG_WEIGHTS.level[tag.level] * factor;
  return weights;
}

// ── Kısa yazım yardımcıları (yalnız bu dosyada) ─────────────────────────────
const O: BigFiveDimension = 'openness';
const C: BigFiveDimension = 'conscientiousness';
const E: BigFiveDimension = 'extraversion';
const A: BigFiveDimension = 'agreeableness';
const N: BigFiveDimension = 'emotionalStability';

type RawOption = [label: string, dimension: BigFiveDimension, level: BigFiveTagLevel, sideSignal?: boolean];

interface RawScenario {
  sourceRef: string;
  dimension?: BigFiveDimension;
  scenario: string;
  options: [RawOption, RawOption, RawOption];
}

const OPTION_KEYS: BigFiveOptionKey[] = ['A', 'B', 'C'];

function buildOptions(raw: RawScenario['options']): BigFiveOption[] {
  return raw.map(([label, dimension, level, sideSignal = false], i) => {
    const tag: BigFiveTag = { dimension, level, sideSignal };
    return { key: OPTION_KEYS[i], label, tag, weights: tagToWeights(tag) };
  });
}

// ── ÇEKİRDEK — 5 senaryo (herkeste aynı, sabit) ────────────────────────────
const CORE_RAW: RawScenario[] = [
  {
    sourceRef: '1',
    scenario: 'Bir arkadaşın seni tanımadığın bir kalabalığa davet etti. Kapıdan girdin, kimseyi tanımıyorsun.',
    options: [
      ['Yanımdakine bir şey sorar, oradan sohbet açarım', A, 'HIGH'],
      ['Etraftaki gruplara bakıp en rahat görüneni seçerim', E, 'HIGH'],
      ['Sohbet kendiliğinden başlar, acelem yok', N, 'HIGH'],
    ],
  },
  {
    sourceRef: '2',
    scenario: 'Bir işi bitirmene iki gün var. Bugün başlarsan rahat yetişir, ama canın hiç istemiyor.',
    options: [
      ['Nasıl yapacağıma bakarım; farklı bir yolunu bulursam elim gider', O, 'HIGH'],
      ['Küçük bir parçasını bugün bitiririm, gerisi kolaylaşır', C, 'HIGH'],
      ['Yarına bırakırım, sıkışınca odağım daha iyi', C, 'LOW'],
    ],
  },
  {
    sourceRef: '3',
    scenario: 'Bir konuda emin olduğun bir şey söyledin. Karşındaki kibarca "ben öyle düşünmüyorum" dedi.',
    options: [
      ['Kendi gerekçemi daha net anlatırım, kolay vazgeçmem', A, 'LOW'],
      ['Konuyu kapatırım, tartışmaya değmez', A, 'HIGH'],
      ['Nereden geldiğini sorarım, bazen fikrimi değiştiriyor', O, 'HIGH'],
    ],
  },
  {
    sourceRef: '4',
    scenario: 'Planladığın bir gün, sabah gelen bir haberle tamamen değişti. Ne yaparsın?',
    options: [
      ['Önce bir soluklanırım; hazır olmadan yeni plana geçmek bende işe yaramıyor', N, 'LOW'],
      ['Hemen yeni bir plan yaparım, boşlukta kalmak istemem', C, 'HIGH'],
      ['Birini arar, birlikte yeni bir şey ayarlarım', E, 'HIGH'],
    ],
  },
  {
    sourceRef: '5',
    scenario: 'Yakın bir arkadaşın, senin de katıldığın bir işte bariz bir hata yaptı. Kimse fark etmedi.',
    options: [
      ['Fark edilmeden düzeltirim, iş aksamasın', C, 'HIGH'],
      ['Baş başayken söylerim, benden duyması daha iyi', A, 'HIGH'],
      ['Ortak işse ortak konuşulmalı, grupta açarım', A, 'LOW'],
    ],
  },
];

// ── HAVUZ — 34 senaryo (adaptif seçim), belge sırasıyla ─────────────────────
const POOL_RAW: RawScenario[] = [
  // ═══ UYUMLULUK (8) — U5 bilinçli boş ═══
  {
    sourceRef: 'U1',
    dimension: A,
    scenario: 'Yüzeysel tanıdığın biri, epey vaktini alacak bir konuda senden yardım istedi. Reddetsen kimse yadırgamaz.',
    options: [
      ['Vaktim olmasa da ayarlamaya çalışırım', A, 'HIGH'],
      ['Önce ne kadar süreceğini netleştiririm', A, 'MEDIUM'],
      ['Yapamayacağımı söylerim, boşuna umutlandırmam', A, 'LOW'],
    ],
  },
  {
    sourceRef: 'U2',
    dimension: A,
    scenario: 'Bir arkadaşın haftalardır aynı derdi anlatıyor. Bugün yine aynı konuyla geldi.',
    options: [
      ['Konuyu değiştiririm, tekrarlamak ona da iyi gelmiyor', A, 'LOW'],
      ['Yine dinlerim, anlatması ona iyi geliyor', A, 'HIGH'],
      ['Bir çözüm önerisi getiririm, dönüp durmayalım', C, 'HIGH', true],
    ],
  },
  {
    sourceRef: 'U3',
    dimension: A,
    scenario: 'Biri sana emek verdiği bir şeyi gösterdi. Beğenmedin ama heyecanlı.',
    options: [
      ['Sorduğu şeyi dürüstçe söylerim, işine yarar', A, 'LOW'],
      ['Ne yapmak istediğini sorar, oradan konuşuruz', A, 'MEDIUM'],
      ['İyi taraflarını söyler, eksiği açmam', A, 'HIGH'],
    ],
  },
  {
    sourceRef: 'U4',
    dimension: A,
    scenario: 'Bir grupta yeni gelen biri var, kimseyle konuşamıyor.',
    options: [
      ['Yanına gider, sohbete dahil ederim', A, 'HIGH'],
      ['Zorlamam, herkesin alışma hızı farklı', A, 'LOW'],
      ['Kendi sohbetime devam ederim, tanışmak isteyen zaten yaklaşır', E, 'LOW', true],
    ],
  },
  {
    sourceRef: 'U6',
    dimension: A,
    scenario: 'Bir işi birlikte yaptınız ama asıl emek sende. Teşekkür herkese gidiyor.',
    options: [
      ['Bir vesileyle payımı belirtirim', A, 'LOW'],
      ['İçimde kalır; hakkımı istemek bana zor geliyor', N, 'LOW', true],
      ['Ses çıkarmam, iş bitti sonuçta', A, 'HIGH'],
    ],
  },
  {
    sourceRef: 'U7',
    dimension: A,
    scenario: 'Bir tanıdığın senin hakkında yanlış bir şey söylemiş, kulağına geldi.',
    options: [
      ['Üstünde durmam, herkes bir şey söyler', A, 'HIGH'],
      ['Doğrudan sorarım, aramızda kalsın', A, 'LOW'],
      ['Bir süre mesafe koyarım', A, 'MEDIUM'],
    ],
  },
  {
    sourceRef: 'U8',
    dimension: A,
    scenario: 'Kalabalık bir sofrada biri sürekli konuşuyor, kimse söz alamıyor.',
    options: [
      ['Bırakırım, konuşmak isteyen bir yolunu bulur', A, 'HIGH'],
      ['Uygun bir yerde araya girer, konuyu açarım', A, 'LOW'],
      ['Yanımdakiyle kendi aramızda konuşmaya başlarım', E, 'LOW', true],
    ],
  },
  {
    sourceRef: 'U9',
    dimension: A,
    scenario: 'Birlikte iş yaptığın biri bugün sessiz, keyifsiz görünüyor. Sana bir şey söylemedi.',
    options: [
      ['Bir şey mi var diye sorarım; sormazsam aklımda kalıyor', A, 'HIGH'],
      ['Sormam ama işini hafifletirim; söylemek isterse söyler', A, 'MEDIUM'],
      ['Karışmam; herkesin kendine göre kötü bir günü olur', A, 'LOW'],
    ],
  },
  // ═══ DUYGUSAL DENGE (7) ═══
  {
    sourceRef: 'D1',
    dimension: N,
    scenario: 'Emek verdiğin bir iş beklediğin gibi gitmedi. Akşam olmuş, evdesin.',
    options: [
      ['Kısa sürede kabullenir, sonrasına bakarım', N, 'HIGH'],
      ['Ertesi güne de sarkar', N, 'LOW'],
      ['Birine anlatırım, konuşunca hafifler', E, 'HIGH', true],
    ],
  },
  {
    sourceRef: 'D2',
    dimension: N,
    scenario: 'Yarın önemli bir görüşmen var. Bu gece uyumadan önce...',
    options: [
      ['Normal uyurum, sabah düşünürüm', N, 'HIGH'],
      ['Aklımdan senaryolar geçer, uyumam zorlaşır', N, 'LOW'],
      ['Nasıl geçeceğini merak ederim; bilmediğim bir şeye gitmek hoşuma gidiyor', O, 'HIGH', true],
    ],
  },
  {
    sourceRef: 'D3',
    dimension: N,
    scenario: 'Biri sana beklemediğin bir anda sert bir eleştiri yaptı.',
    options: [
      ['Sertliğini üstümde bırakmam', N, 'HIGH'],
      ['O an sarsılırım, sonra toparlarım', N, 'MEDIUM'],
      ['Günün geri kalanı bende kalır', N, 'LOW'],
    ],
  },
  {
    sourceRef: 'D4',
    dimension: N,
    scenario: 'Bir yere geç kaldın ve trafikte sıkışmışsın. Yapabileceğin bir şey yok.',
    options: [
      ['Sürekli saate bakar, gerilirim', N, 'LOW'],
      ['Haber verir, sonra kendimi başka şeye veririm', N, 'HIGH'],
      ['Sinirlenirim ama belli etmem', A, 'HIGH', true],
    ],
  },
  {
    sourceRef: 'D5',
    dimension: N,
    scenario: 'Uzun süredir uğraştığın bir şeyde ilk kez gerçek bir ilerleme gördün.',
    options: [
      ['Keyfini çıkarırım, hak ettim', N, 'HIGH'],
      ['Bozulur diye endişelenirim', N, 'LOW'],
      ['Kimlerle kutlarım diye düşünürüm', E, 'HIGH', true],
    ],
  },
  {
    sourceRef: 'D6',
    dimension: N,
    scenario: 'Bir grup içinde senin hakkında konuşulduğunu hissettin ama emin değilsin.',
    options: [
      ['Duymadığım şey beni ilgilendirmez', N, 'HIGH'],
      ['İçime dert olur, ne olduğunu öğrenmek isterim', N, 'LOW'],
      ['Doğrudan sorarım, kim demiş öğrenirim', A, 'LOW', true],
    ],
  },
  {
    sourceRef: 'D7',
    dimension: N,
    scenario: 'Aynı hafta içinde üst üste birkaç şey ters gitti.',
    options: [
      ['Böyle dönemler olur, geçer', N, 'HIGH'],
      ['Bir süre kendimi kötü hissederim, sonra geçer', N, 'MEDIUM'],
      ['Her şey üst üste gelmiş gibi hissederim, ağırlaşır', N, 'LOW'],
    ],
  },
  // ═══ SORUMLULUK (7) ═══
  {
    sourceRef: 'S1',
    dimension: C,
    scenario: 'Söz verdiğin küçük bir işi kimse takip etmiyor. Yapmasan fark edilmez.',
    options: [
      ['Sözünü verdiğim şeyi yaparım, takip edilmesi önemli değil', C, 'HIGH'],
      ['Aklıma gelirse yaparım', C, 'MEDIUM'],
      ['Küçük işleri kafamda tutmam, önemli olan hatırlanır', C, 'LOW'],
    ],
  },
  {
    sourceRef: 'S2',
    dimension: C,
    scenario: 'Bir işe başlamadan önce...',
    options: [
      ['Ne yapacağımı yazar, sıraya koyarım', C, 'HIGH'],
      ['Kabaca planlar, ayrıntıyı yolda çözerim', C, 'MEDIUM'],
      ['Başlarım — plan yapmak beni yavaşlatıyor', C, 'LOW'],
    ],
  },
  {
    sourceRef: 'S3',
    dimension: C,
    scenario: 'Uzun bir listede birkaç madde sürekli sona kalıyor.',
    options: [
      ['Onları en başa alır, kurtulurum', C, 'HIGH'],
      ['Listeye her bakışımda canımı sıkar; o yüzden listeye az bakarım', N, 'LOW', true],
      ['Sona kalıyorsa gerçekten gerekli değildir', C, 'LOW'],
    ],
  },
  {
    sourceRef: 'S4',
    dimension: C,
    scenario: 'Bir şeyi yarım bıraktın, aradan zaman geçti.',
    options: [
      ['Baştan bakmam gerekir, öyle devam ederim', C, 'HIGH'],
      ['Kaldığım yerden devam ederim', C, 'MEDIUM'],
      ['Araya zaman girmişse baştan kurmak daha iyi geliyor', C, 'LOW'],
    ],
  },
  {
    sourceRef: 'S5',
    dimension: C,
    scenario: 'Birine "hallederim" dedin ama sonra işin sandığından büyük olduğunu gördün.',
    options: [
      ['Yine de bitiririm, söz sözdür', C, 'HIGH'],
      ['Baştan haber verir, birlikte küçültürüz', A, 'MEDIUM', true],
      ['Yapabildiğim kadarını yapar, açıkça söylerim', C, 'LOW'],
    ],
  },
  {
    sourceRef: 'S6',
    dimension: C,
    scenario: 'Bir şeyi tam yapmakla hızlı yapmak arasında seçim yapman gerekiyor.',
    options: [
      ['Tam yaparım, geç kalsa da', C, 'HIGH'],
      ['Önemli kısmını tam, gerisini hızlı yaparım', C, 'MEDIUM'],
      ['Hızlı çıkarır, geri bildirime göre düzeltirim', C, 'LOW'],
    ],
  },
  {
    sourceRef: 'S7',
    dimension: C,
    scenario: 'Ay sonunda yapılacaklar listende kalanları...',
    options: [
      ['Takip ederim, ne kaldı bellidir', C, 'HIGH'],
      ['Aşağı yukarı bilirim', C, 'MEDIUM'],
      ['Listeyi takip etmem, önemli olan zaten aklımda kalır', C, 'LOW'],
    ],
  },
  // ═══ AÇIKLIK (6) — A7 çıkarıldı ═══
  {
    sourceRef: 'A1',
    dimension: O,
    scenario: 'Hiç bilmediğin bir müzik türü çalıyor.',
    options: [
      ['Ne olduğunu sorar, sonra karar veririm', O, 'HIGH'],
      ['Bir süre dinlerim, belki tutar', O, 'MEDIUM'],
      ['Sevdiğimi açarım, keyif almak için dinliyorum', O, 'LOW'],
    ],
  },
  {
    sourceRef: 'A2',
    dimension: O,
    scenario: 'Bir konuda uzun süredir savunduğun bir görüş var. Karşı tarafta ikna edici bir yazı okudun.',
    options: [
      ['Görüşümü gözden geçiririm', O, 'HIGH'],
      ['İlginç bulurum ama kendi fikrimde kalırım', O, 'MEDIUM'],
      ['Kaynağına bakarım, her ikna edici yazı doğru olmuyor', O, 'LOW'],
    ],
  },
  {
    sourceRef: 'A3',
    dimension: O,
    scenario: 'Sana hiç ilgi alanın olmayan bir konuda etkinlik önerildi.',
    options: [
      ['Merak eder, giderim', O, 'HIGH'],
      ['Vaktimi ilgi duyduğum şeylere ayırmayı tercih ederim', O, 'LOW'],
      ['Kimlerin geleceğine bakarım', E, 'HIGH', true],
    ],
  },
  {
    sourceRef: 'A4',
    dimension: O,
    scenario: 'Bir işi yapmanın alışık olduğun bir yolu var. Biri farklı bir yol öneriyor.',
    options: [
      ['Denerim, işe yaramazsa eskiye dönerim', O, 'HIGH'],
      ['Neden daha iyi olduğunu sorarım', O, 'MEDIUM'],
      ['Bende işleyen yöntemi bozmam, sonuç önemli', O, 'LOW'],
    ],
  },
  {
    sourceRef: 'A5',
    dimension: O,
    scenario: 'Tatilde bir gün boş kaldın.',
    options: [
      ['Daha önce gitmediğim bir yere giderim', O, 'HIGH'],
      ['Planlamadan çıkar, nereye giderse', O, 'MEDIUM'],
      ['Sevdiğim yere giderim, tatilde deneme yanılma istemem', O, 'LOW'],
    ],
  },
  {
    sourceRef: 'A6',
    dimension: O,
    scenario: 'Biri sana çok farklı bir hayat yaşadığını anlatıyor.',
    options: [
      ['Nasıl olduğunu merak eder, sorular sorarım', O, 'HIGH'],
      ['Kendi hayatımla kıyaslarım', O, 'MEDIUM'],
      ['Dinlerim, herkesin yolu kendine', O, 'LOW'],
    ],
  },
  // ═══ DIŞADÖNÜKLÜK (6) ═══
  {
    sourceRef: 'E1',
    dimension: E,
    scenario: 'Uzun bir haftanın sonunda cuma akşamı.',
    options: [
      ['Kalabalık bir yere giderim, enerjim yerine gelir', E, 'HIGH'],
      ['Bir iki kişiyle görüşürüm, o kadarı yeter', E, 'MEDIUM'],
      ['Evde kalırım, hafta boyu yeterince insan gördüm', E, 'LOW'],
    ],
  },
  {
    sourceRef: 'E2',
    dimension: E,
    scenario: 'Bir grupta tanımadığın insanlar var, sohbet başladı.',
    options: [
      ['İlk konuşanlardan biri olurum', E, 'HIGH'],
      ['Bir süre dinler, sonra katılırım', E, 'MEDIUM'],
      ['Soru sorulmazsa pek konuşmam', E, 'LOW'],
    ],
  },
  {
    sourceRef: 'E3',
    dimension: E,
    scenario: 'Bir haber aldın, paylaşmak istiyorsun.',
    options: [
      ['Aklıma gelen ilk kişiyi ararım', E, 'HIGH'],
      ['Bir yere yazarım, görenler görür', E, 'MEDIUM'],
      ['Kendime saklarım, zamanı gelince söylerim', E, 'LOW'],
    ],
  },
  {
    sourceRef: 'E4',
    dimension: E,
    scenario: 'Bir işi bitirmen gerekiyor, kimse seni beklemiyor. Nasıl ilerlersin?',
    options: [
      ['Birlikte, konuşarak daha iyi ilerliyorum', E, 'HIGH'],
      ['Başlarken yalnız, tıkanınca birine sorarım', E, 'MEDIUM'],
      ['Kendi başıma, sonra fikir alırım', E, 'LOW'],
    ],
  },
  {
    sourceRef: 'E5',
    dimension: E,
    scenario: 'Bir işin peşinde koşarken gün boyu kimseyle konuşmadın.',
    options: [
      ['Akşam birine uğrarım, gün öyle tamamlanıyor', E, 'HIGH'],
      ['Bir mesajlaşma yeter', E, 'MEDIUM'],
      ['Fark etmedim bile, verimli geçti', E, 'LOW'],
    ],
  },
  {
    sourceRef: 'E6',
    dimension: E,
    scenario: 'Sessiz geçen bir gün.',
    options: [
      ['Bir süre sonra sıkılır, birilerini ararım', E, 'HIGH'],
      ['Akşama doğru birileriyle konuşmak isterim', E, 'MEDIUM'],
      ['Bana iyi gelir, kendi kafamda gezerim', E, 'LOW'],
    ],
  },
];

export const BIG_FIVE_CORE: readonly BigFiveScenario[] = CORE_RAW.map((raw, i) => ({
  code: `BF_CORE_${i + 1}`,
  tier: 'CORE',
  sequence: i + 1,
  sourceRef: raw.sourceRef,
  scenario: raw.scenario,
  options: buildOptions(raw.options),
}));

export const BIG_FIVE_POOL: readonly BigFiveScenario[] = POOL_RAW.map((raw, i) => ({
  code: `BF_P${String(i + 1).padStart(2, '0')}`,
  tier: 'POOL',
  sequence: i + 1,
  sourceRef: raw.sourceRef,
  dimension: raw.dimension,
  scenario: raw.scenario,
  options: buildOptions(raw.options),
}));

/** Tüm banka: önce çekirdek (1-5), sonra havuz (belge sırası). */
export const BIG_FIVE_BANK: readonly BigFiveScenario[] = [...BIG_FIVE_CORE, ...BIG_FIVE_POOL];
