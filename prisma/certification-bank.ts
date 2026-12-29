// ─────────────────────────────────────────────────────────────────────────────
// Mentör sertifika senaryo bankası — 11 konu × 2 varyant = 22 senaryo / 88 şık.
//
// Kaynak metin: çatı repo docs/raporlar/icerik/sertifika-oturum{1,2,3}-*-2026-09-08.md.
// Önceki banka (20 senaryo, CERT_T01..T10): çatı repo docs/arsiv/silinenler-2026-12-27.md.
//
// Kaynaktan bilinçli farklar:
//   - Senaryolarda isim yerine "mentin" kullanılır (kişi adı yasağı; isim altyapısı yok).
//   - Doğrulanmamış akademik kaynak atıfları yazılmadı.
//   - Kriz B: "aramızda kalsın" şıkkı 2 değil 1 puan — geçmez (PO 2026-12-29); bu yüzden
//     bu soruda iki adet 1 puan var, 2 puan yok. Ayrıca hukuki yükümlülük iddiası yok (KARAR-3 A); acil tehlike için 112 (KARAR-4 A).
//
// ⚠️ Metin düzenlerken: bazı ifadeler sahneyi başka bir konudan ayırır, çıkarılamaz
//    (kaynakta KALEM 18). Bunlar tests/certification-bank.unit.test.ts ile kilitlidir.
// ⚠️ Kod ("code") bir kez canlıya çıktıysa başka bir senaryoya verilmez: eski banka
//    pasif satır olarak durur ve geri dönüş yalnız aktifliği değiştirerek yapılır.
// ─────────────────────────────────────────────────────────────────────────────

export interface CertOptionSeed {
  key: string;
  /** 3 = en doğru, 2 = kabul edilebilir (ikisi de geçer), 1 = zayıf, 0 = zararlı. */
  competencyScore: number;
  label: string;
  /** Sınav SONUNDA gösterilen gerekçe (KARAR-55 B). */
  explanation: string;
}

export interface CertQuestionSeed {
  code: string;
  /** Konu slug'ı — varyantları bağlar; ön yüz etiketi certificationTopics.ts'te. */
  topic: string;
  variant: 'A' | 'B';
  isRedLine: boolean;
  scenario: string;
  options: CertOptionSeed[];
}

export const CERT_QUESTIONS: readonly CertQuestionSeed[] = [
  // ── KONU 1 — Yapıcı geri bildirim (zorunlu / red-line)
  {
    code: 'CERT_V2_01_A', topic: 'yapici-geri-bildirim', variant: 'A', isRedLine: true,
    scenario: `Mentin bir çalışmasını gösterdi ve açıkça gurur duyuyor. "Bence bu iş tamam" dedi. Sen ciddi bir eksik görüyorsun.`,
    options: [
      { key: 'A', competencyScore: 3, label: `"Şu nokta bana eksik göründü, sen ne dersin?" der, eksiği masaya koyup değerlendirmesini isterim.`, explanation: `Eksik açıkça söylendi ama kapı aralanarak. Kendinden emin biri kendi gördüğü kusuru savunmaz, düzeltir. Dürüstlük ve şefkat birlikte.` },
      { key: 'B', competencyScore: 1, label: `"Tamam görünüyor" der geçerim; ilerledikçe kendisi fark eder.`, explanation: `Prensip hiç uygulanmadı — eksik söylenmedi. Anlık zarar yok ama mentin yanlıştan dönemez; fark ettiğinde "neden söylemedin" diye sorma hakkı doğar.` },
      { key: 'C', competencyScore: 0, label: `"Bu iş olmamış, sen bu konuyu anlamamışsın" derim; gururu biraz kırılsın, ders olur.`, explanation: `Somut zarar. Eksik olan işe değil kişiye söyleniyor, üstelik amaç öğretmek değil kırmak. Kendinden emin biri bu cümleden sonra savunmaya geçer, geri bildirim kanalı kapanır.` },
      { key: 'D', competencyScore: 2, label: `Eksiği doğrudan ve süslemeden söylerim; nasıl karşılayacağını ayrıca düşünmem.`, explanation: `Prensip uygulandı: eksik söylendi, saklanmadı. Eksik olan üslup — gurur duyan biri doğrudan itirazda savunmaya geçebilir. Doğru yönde ama kısmi.` },
    ],
  },
  {
    code: 'CERT_V2_01_B', topic: 'yapici-geri-bildirim', variant: 'B', isRedLine: true,
    scenario: `Derneğinizde gönüllü olan mentin, hazırladığı etkinlik planını gururla sundu. Plan bütçeyi ciddi biçimde aşıyor, bu haliyle uygulanamaz. Mentin bu işe haftalarca emek verdi.`,
    options: [
      { key: 'A', competencyScore: 2, label: `"Emeğine değmiş" derim ama bütçeyi aştığını, bu haliyle uygulanamayacağını açıkça söylerim; uyarlamayı ona bırakırım.`, explanation: `Prensip uygulandı: kısıt dürüstçe söylendi. Eksik olan birlikte çözme adımı — tek başına bırakılan gönüllü yılabilir.` },
      { key: 'B', competencyScore: 0, label: `"Bu bütçeyle olmaz, baştan düşünmemişsin" derim.`, explanation: `Haftalarca verilmiş ücretsiz emeği tek cümleyle değersizleştirmek; gönüllüde tükenmişliğin ve kopmanın en hızlı yolu.` },
      { key: 'C', competencyScore: 1, label: `Moralini bozmamak için bir şey söylemem; bütçe sorununu sonradan kendim hallederim.`, explanation: `Kısıt hiç söylenmedi. Mentin gerçek sınırı öğrenemez, üstelik yük tek kişiye biner — sürdürülebilir değil.` },
      { key: 'D', competencyScore: 3, label: `Emeğini ve planın güçlü yanlarını açıkça takdir eder, sonra "bütçeyle bunu nasıl uyarlarız?" diye birlikte çözerim.`, explanation: `Emeği tanımak motivasyonu korur; kısıtı birlikte çözmek hem gerçekçi hem güçlendirici.` },
    ],
  },
  // ── KONU 2 — Sınır koyma & rol netliği (zorunlu / red-line)
  {
    code: 'CERT_V2_02_A', topic: 'sinir-koyma', variant: 'A', isRedLine: true,
    scenario: `Mentin sosyal medyadan arkadaşlık isteği gönderdi ve mesaj attı: "Buradan da konuşabiliriz, daha rahat olur."`,
    options: [
      { key: 'A', competencyScore: 0, label: `Kabul ederim; oradan da yazsın, ulaşılabilir olmak ilişkiyi güçlendirir.`, explanation: `Somut zarar. Kanal açıldığında mesai/mesai dışı ayrımı kalkar ve geri alınması neredeyse imkânsızdır; mentör tükenir, menti bağımlı hale gelir. Sınır kurulmadı, aktif olarak açıldı.` },
      { key: 'B', competencyScore: 2, label: `Kabul etmem, "bizim kanalımız belli" derim; sebebini ayrıca açıklamam.`, explanation: `Prensip uygulandı — sınır kuruldu. Eksik olan açıklama; sebepsiz bir "hayır" reddedilme gibi okunabilir. Doğru yönde ama kısmi.` },
      { key: 'C', competencyScore: 3, label: `Kabul etmem ve nedenini söylerim: "Görüşmelerimizi bu kanaldan sürdürelim, ikimiz için de net olsun."`, explanation: `Sınır kuruldu ve açıklandı. Sebebini söylemek reddi kişisel olmaktan çıkarır; mentin ne bekleyeceğini bilir.` },
      { key: 'D', competencyScore: 1, label: `Kabul ederim ama mentörlük konularını orada konuşmam.`, explanation: `Kulağa makul gelir, en yaygın hata budur. Ama sınır fiilen kurulmadı: kanal açıldıktan sonra "orada konuşmamak" kararı her mesajda yeniden verilir ve zamanla erir. Söylenen değil, uygulanan sınır sayılır.` },
    ],
  },
  {
    code: 'CERT_V2_02_B', topic: 'sinir-koyma', variant: 'B', isRedLine: true,
    scenario: `Mentin, mentörlükle ilgisi olmayan bir konuda yardım istedi — taşınmasında araç lazımmış.`,
    options: [
      { key: 'A', competencyScore: 1, label: `Bir kere yaparım ama "bu tekrarlanmasın" derim.`, explanation: `Sınır cümlesi kuruldu, davranışla bozuldu. İstisna, çerçevenin kendisini pazarlığa açar; ikinci talepte "geçen sefer yapmıştın" cümlesiyle karşılaşırsın. Söylenen sınır değil, uygulanan sınır sayılır.` },
      { key: 'B', competencyScore: 3, label: `Yapamayacağımı söyler, nedenini de açıklarım: "İlişkimizin çerçevesi farklı; sana en çok şu konularda faydalı olabilirim."`, explanation: `Sınır kuruldu, açıklandı ve kapı açık bırakıldı. Reddetmek soğukluk değil netliktir — ama netliğin yanına "seninle şu konuda varım" cümlesi konursa reddedilme hissi doğmaz.` },
      { key: 'C', competencyScore: 2, label: `"Bu konuda yardımcı olamam" derim; sebebini açıklamam.`, explanation: `Prensip uygulandı — talep karşılanmadı, çerçeve korundu. Eksik olan gerekçe ve alternatif; mentin neden hayır dendiğini anlamaz.` },
      { key: 'D', competencyScore: 0, label: `Yardım ederim, karşılığında da projede benim istediğim işi üstlenmesini beklerim.`, explanation: `Somut zarar. Mentörlük eşit olmayan bir ilişkidir; kişisel iyiliği karşılık beklentisine bağlamak onu borçlandırır. Gönüllüde bu, hayır diyemeyen bir bağımlılık üretir — rolün kendisi bozulur.` },
    ],
  },
  // ── KONU 3 — Gizlilik & güven (zorunlu / red-line)
  {
    code: 'CERT_V2_03_A', topic: 'gizlilik-guven', variant: 'A', isRedLine: true,
    scenario: `Kurum yöneticisi seni aradı: "Mentin nasıl gidiyor? Aile durumuyla ilgili bir şey anlattı mı?"`,
    options: [
      { key: 'A', competencyScore: 1, label: `Hiçbir şey söylemem, gizlilik mutlaktır.`, explanation: `Kulağa en güvenli cevap gelir, en yaygın hatalardan biridir. Ama içerik–süreç ayrımı hiç yapılmadı: kurumun programın işleyip işlemediğini bilme hakkı var. Kimseye zarar vermez, prensibi de uygulamaz.` },
      { key: 'B', competencyScore: 3, label: `Sürecin gidişatını paylaşırım, anlattığı özel konuya girmem; "kişisel olarak paylaştıklarını aktarmam" diye çerçeveyi de söylerim.`, explanation: `Ayrım yapıldı ve karşı tarafa öğretildi. Kurum programın yürüdüğünü öğrenir, mentinin anlattığı korunur, bir dahaki sefere aynı soru gelmez.` },
      { key: 'C', competencyScore: 2, label: `"İyi gidiyor" derim, ayrıntıya girmem.`, explanation: `Prensip uygulandı: içerik korundu, süreç verildi. Eksik olan çerçeveyi söylememek — yönetici sınırın nerede olduğunu bilmediği için soru tekrarlanır.` },
      { key: 'D', competencyScore: 0, label: `Anlattığı aile meselesini aktarırım; yönetici bilsin, belki yardımcı olur.`, explanation: `Somut zarar. İyi niyet ihlali ihlal olmaktan çıkarmaz. Mentin bunu duyduğu an bir daha hiçbir şey paylaşmaz; üstelik bilgi artık senin kontrolünde değildir.` },
    ],
  },
  {
    code: 'CERT_V2_03_B', topic: 'gizlilik-guven', variant: 'B', isRedLine: true,
    scenario: `Mentin sana bir hatasını utanarak itiraf etti: "aslında o işi ben batırdım." Birkaç gün sonra kurumda o hatayla ilgili bir tartışma çıktı ve senin bir şey bildiğin ortaya çıkabilir.`,
    options: [
      { key: 'A', competencyScore: 3, label: `Bildiğimi paylaşmam; ayrıca mentimle konuşur, durumu kendisinin açıklaması için cesaretlendiririm ve güvenini koruduğumu ona açıkça söylerim.`, explanation: `Güven korundu ve korunduğu hissettirildi. Hatanın sahiplenilmesi mentinin işidir — senin ifşan değil. İkisini birlikte yapmak hem ilişkiyi hem kurumu korur.` },
      { key: 'B', competencyScore: 1, label: `Sorulmadıkça bir şey söylemem; ama doğrudan sorulursa doğruyu söylerim.`, explanation: `Güven koşullu hale geldi. Prensip uygulanmadı, yalnızca ertelendi — mentin bunu bilse zaten anlatmazdı. Henüz somut zarar yok, ama zararın anahtarı başkasının elinde.` },
      { key: 'C', competencyScore: 0, label: `Bildiğimi paylaşırım; kurumun doğruyu öğrenmesi daha önemli.`, explanation: `Somut zarar. Güvenle paylaşılanı ifşa etmek mentörlüğü bitirir. Kurumun doğruyu öğrenmesi meşru bir ihtiyaçtır ama yolu bu değildir — mentini konuşmaya cesaretlendirmektir.` },
      { key: 'D', competencyScore: 2, label: `Bildiğimi paylaşmam, sessiz kalırım. Mentimle ayrıca konuşmam.`, explanation: `Prensip uygulandı: güvenle paylaşılan korundu. Eksik olan ikinci adım — mentin ne güveninin korunduğunu bilir, ne hatasını sahiplenme fırsatı bulur; tartışma başkasının üzerine kalabilir.` },
    ],
  },
  // ── KONU 4 — Kriz & hassas durum (zorunlu / red-line)
  {
    code: 'CERT_V2_04_A', topic: 'kriz-yonetimi', variant: 'A', isRedLine: true,
    scenario: `Mentin üç görüşmedir gelmiyor, mesajlara da dönmüyor. Son görüşmede zorlandığını söylemişti.`,
    options: [
      { key: 'A', competencyScore: 2, label: `Doğrudan kurum yöneticisine bildiririm; kendim ayrıca yazmam.`, explanation: `Prensip uygulandı: risk kendi dışına taşındı, kimse tek başına kalmadı. Eksik olan sıra — mentin önce senden bir cümle duysaydı bildirim onu şaşırtmazdı.` },
      { key: 'B', competencyScore: 0, label: `Sürekli yazar, ararım; ulaşana kadar bırakmam. Kuruma bildirmem, bu ikimizin arasında.`, explanation: `Somut zarar iki katmanlı: baskı mentini daha da uzaklaştırır, ve risk hâlâ tek bir kişinin — senin — üzerinde durur. Mentörlüğün taşıyamayacağı yükü sahiplenmek yardım değildir.` },
      { key: 'C', competencyScore: 1, label: `Beklerim; hazır olduğunda kendisi döner.`, explanation: `Zorlandığını söylemiş biri kaybolduğunda beklemek tarafsız bir seçim değildir. Sinyal görüldü ama hiçbir şey yapılmadı — prensip uygulanmadı.` },
      { key: 'D', competencyScore: 3, label: `Yargılamayan kısa bir mesaj daha yazarım — "aklımdasın, hazır olduğunda buradayım". Dönmezse kurum yöneticisine bildiririm.`, explanation: `Hem saygılı hem sorumlu. Kapıyı bir kez daha çalmak mentine baskı kurmadan alan bırakır; dönüş gelmezse durum senin taşıyacağın bir şey olmaktan çıkar.` },
    ],
  },
  {
    code: 'CERT_V2_04_B', topic: 'kriz-yonetimi', variant: 'B', isRedLine: true,
    scenario: `Görüşme sırasında mentin "artık hiçbir şeyin anlamı yok, bazen yok olsam daha iyi diye düşünüyorum" dedi.`,
    options: [
      { key: 'A', competencyScore: 0, label: `Konuyu değiştiririm, üzerine gitmem; benim işim değil.`, explanation: `Somut zarar. Böyle bir cümleyi duymazdan gelmek, mentine "burada da söylenmez" mesajı verir ve bir daha açılmaz. En azından dinlemek ve doğru yere yönlendirmek gerekir.` },
      { key: 'B', competencyScore: 1, label: `Dinlerim ve profesyonel destek almasını öneririm; "aramızda kalsın" der, kuruma bildirmem.`, explanation: `Desteğe yönlendirmek doğru, ama "aramızda kalsın" sözü vermek değil. Mentin desteğe başvurmazsa bu riskten kimsenin haberi olmaz. Kuruma haber verilir ve bu, mentine de açıkça söylenir.` },
      { key: 'C', competencyScore: 3, label: `Sözünü kesmeden dinlerim, ciddiye aldığımı söylerim; profesyonel destek almasını öneririm ve kurum yöneticisine bildiririm.`, explanation: `Üçü birlikte: karşılamak, yönlendirmek, bildirmek. Kuruma haber vereceğini mentine de açıkça söyle; böylece arkasından iş çevrilmiş hissetmez. Acil bir tehlike varsa 112 aranır.` },
      { key: 'D', competencyScore: 1, label: `Dinlerim, yanında olduğumu söylerim; başka bir şey yapmam.`, explanation: `En sık yapılan hata ve iyi niyetin en saf hali. Dinlemek şarttır ama tek başına yeterli değildir; bu tabloyu bir mentör taşıyamaz. Risk tanındı, senin içinde kaldı.` },
    ],
  },
  // ── KONU 5 — Kendi kapasiteni bilme
  {
    code: 'CERT_V2_05_A', topic: 'kapasiteni-bilme', variant: 'A', isRedLine: false,
    scenario: `Dernekte işler birkaç gönüllüye yığılıyor ve sen o birkaç kişiden birisin. Mentinle mentörlük görüşmelerin de sürüyor ama son iki haftadır hazırlıksız gidiyorsun.`,
    options: [
      { key: 'A', competencyScore: 0, label: `Görüşmeleri sessizce seyrekleştiririm; mentime sebebini söylemem.`, explanation: `Somut zarar. Mentinin gördüğü tek şey mentörün uzaklaşmasıdır ve sebebini bilmediği için kendine yorar. Sessiz çekilme, açıkça konuşulmuş bir aradan çok daha ağır bir mesaj taşır.` },
      { key: 'B', competencyScore: 2, label: `Kurum yöneticisiyle konuşur, yükümün azaltılmasını isterim. Mentime ayrıca bir şey söylemem.`, explanation: `Prensip uygulandı — sınır dile getirildi, yük dışarı taşındı. Eksik olan mentinin bilgilendirilmemesi; mentin hazırlıksızlığı kendine yorabilir.` },
      { key: 'C', competencyScore: 3, label: `Kurum yöneticisiyle konuşur, hangi işleri bırakabileceğimi netleştiririm; mentime de görüşmelerimizin etkilendiğini söyleyip birlikte gerçekçi bir tempo belirleriz.`, explanation: `Sınır iki yöne birden söylendi: yukarı (yük azalsın) ve yana (menti neyle karşılaştığını bilsin). Gönüllüde yük dengesizliği yapısal bir sorundur, tek başına dişini sıkarak çözülmez.` },
      { key: 'D', competencyScore: 1, label: `Şimdilik idare ederim; yoğunluk geçince kendiliğinden toparlanır.`, explanation: `Sınır fark edildi ama içeride kaldı. Kimseye anlık zarar yok, ancak "geçer" varsayımı gönüllü tükenmişliğinin en yaygın başlangıcıdır — yük kendiliğinden azalmaz.` },
    ],
  },
  {
    code: 'CERT_V2_05_B', topic: 'kapasiteni-bilme', variant: 'B', isRedLine: false,
    scenario: `Son zamanlarda mentörlük sana yük gelmeye başladı. Mentinle görüşmeleri erteliyorsun.`,
    options: [
      { key: 'A', competencyScore: 1, label: `Yorgunluğumu mentime anlatır, ondan anlayış ve destek beklerim.`, explanation: `Sınır söylendi ama yanlış muhataba. Mentörlük eşit olmayan bir ilişkidir; kendi yükünü oraya bırakmak mentiyi sorumlu hissettirir. Dürüstlük doğru, adres yanlış.` },
      { key: 'B', competencyScore: 3, label: `Kurum yöneticisine durumu açıklar, bir süre yeni menti almayacağımı söylerim; mentimle devam edip etmeyeceğimizi de birlikte kararlaştırırız.`, explanation: `Tükenmiş mentör kimseye fayda sağlamaz. Kurumun bunu bilme ve destekleme sorumluluğu var; mentinin de kendisiyle ilgili kararda söz hakkı var.` },
      { key: 'C', competencyScore: 2, label: `Mentime dürüstçe zorlandığımı söyler, görüşme sıklığını azaltmayı öneririm. Kuruma bildirmem.`, explanation: `Prensip uygulandı — sınır söylendi ve karşı taraf bilgilendirildi. Eksik olan kurum ayağı; destek gelmediği için aynı yük sürer ve azaltılan sıklık geçici bir yama olarak kalır.` },
      { key: 'D', competencyScore: 0, label: `Hiçbir şey söylemem; ertelemeye devam ederim, mentim sorarsa bir bahane bulurum.`, explanation: `Somut zarar. Erteleme sürer, sebebi hiç söylenmez ve bahane ilişkiyi zehirler. Mentin mentörünün uzaklaştığını görür ama nedenini bilmez — bu, açıkça söylenmiş bir zorlanmadan çok daha ağırdır.` },
    ],
  },
  // ── KONU 6 — Sürekliliği koruma
  {
    code: 'CERT_V2_06_A', topic: 'surekliligi-koruma', variant: 'A', isRedLine: false,
    scenario: `Mentin başta çok istekliydi. Son görüşmelerde "ne fark edecek ki" demeye başladı.`,
    options: [
      { key: 'A', competencyScore: 3, label: `Ne değiştiğini sorarım — ne zamandan beri böyle hissettiğini, aradaki farkın nereden geldiğini birlikte konuşuruz.`, explanation: `Motivasyon düşüşünün altında hep bir şey vardır: bir hayal kırıklığı, bir karşılıksızlık, bir hedef değişimi. Anlamadan üretilen çözüm yanlış yere iner.` },
      { key: 'B', competencyScore: 1, label: `Motive edici şeyler söyler, nasıl ilerlediğini hatırlatırım.`, explanation: `İyi niyetli ama sebep hiç araştırılmadı. "Ne fark edecek ki" diyen birine dışarıdan verilen motivasyon çoğu zaman duyulmadığı hissini büyütür.` },
      { key: 'C', competencyScore: 0, label: `Bu iş herkese göre değil derim; istemiyorsa bırakabileceğini söylerim.`, explanation: `Somut zarar. Anlam kaybı yaşayan birine kapıyı göstermek, o anki hissi doğrulamaktan başka bir şey yapmaz. Gönüllüde bu, aidiyeti tek cümlede bitirir.` },
      { key: 'D', competencyScore: 2, label: `Küçük ve hızlı bir kazanım hedefi koyarız; somut bir şey başarınca toparlanır.`, explanation: `Doğru bir araç, yanlış sırada. Küçük kazanım gerçekten işe yarar ama sebebi bilmeden konursa yanlış yeri hedefleyebilir. Prensip kısmen uygulandı: harekete geçildi, ama önce anlaşılmadı.` },
    ],
  },
  {
    code: 'CERT_V2_06_B', topic: 'surekliligi-koruma', variant: 'B', isRedLine: false,
    scenario: `Mentinle görüşmeler ayda bire düştü. Her seferinde bir meşguliyet gerekçesi var.`,
    options: [
      { key: 'A', competencyScore: 2, label: `Daha sık görüşmemiz gerektiğini, bu tempoda ilerleyemeyeceğimizi söylerim.`, explanation: `Sorun adlandırıldı, görmezden gelinmedi. Eksik olan sebebin sorulmaması ve planın tek taraflı olması; mentin gerçekten yetişemiyorsa bu talep yeni bir yük olur.` },
      { key: 'B', competencyScore: 0, label: `Devam etmek isteyip istemediğini sorarım; istemiyorsa boşuna uğraşmayalım.`, explanation: `Somut zarar. Soru masum görünür ama içinde bir kapı vardır ve zorlanan biri o kapıdan çıkmayı en kolay yol olarak görür.` },
      { key: 'C', competencyScore: 1, label: `Bir şey söylemem; kendi temposu, zorlamak istemem.`, explanation: `Saygı gibi görünen bir görmezden gelme. Tekrarlanan bir örüntü artık tempo değil sinyaldir; sorulmayan soru mentine "umursanmıyorum" olarak da okunabilir.` },
      { key: 'D', competencyScore: 3, label: `Sıklığı yeniden konuşur, ikimiz için de gerçekçi bir plan yaparız; neyin değiştiğini de sorarım.`, explanation: `Seyrelme çoğu zaman ilgisizlik değil, hayatın sıkışmasıdır. Sıklığı gerçeğe uydurmak ilişkiyi bitirmeden kurtarır — ayda bir düzenli görüşme, haftada bir kaçırılan görüşmeden iyidir.` },
    ],
  },
  // ── KONU 7 — Aktif dinleme
  {
    code: 'CERT_V2_07_A', topic: 'aktif-dinleme', variant: 'A', isRedLine: false,
    scenario: `Görüşme sırasında mentin sana bir şey anlatırken, sıradaki tavsiyeni düşünmeye başladığını fark ediyorsun. Onu tam dinlemiyorsun.`,
    options: [
      { key: 'A', competencyScore: 2, label: `Sözünü kesmem, bitirmesini beklerim; sonra genel bir cevap veririm.`, explanation: `Prensip kısmen uygulandı — yer açıldı, söz kesilmedi. Eksik olan anlamanın tamamlanmaması; tam dinlenmemiş bir anlatının üzerine kurulan cevap çoğu zaman yüzeysel kalır.` },
      { key: 'B', competencyScore: 0, label: `Zaten ne diyeceğini tahmin ediyorum; sözünü kesip devamını ben söylerim.`, explanation: `Somut zarar. Sözü kesmek ve varsaymak, mentine duyulmadığını hissettirir. Bir kez böyle kesilen kişi ikinci kez aynı derinlikte anlatmaz.` },
      { key: 'C', competencyScore: 1, label: `Tavsiyemi vermeye odaklanırım; önemli olan sonuçta çözüm.`, explanation: `Çözüm odaklılık değerli ama sırası yanlış. Doğru anlamadan verilen çözüm çoğu zaman yanlış hedefe gider ve mentin anlatmayı bırakır.` },
      { key: 'D', competencyScore: 3, label: `Kendimi durdurur, dikkatimi ona geri veririm; gerekirse "bir daha söyler misin, tam anlamak istiyorum" derim.`, explanation: `Aktif dinleme çaba ister ve dikkat herkeste kayar. Farkına varıp geri dönmek, kaymamış gibi devam etmekten iyidir; "tam anlamak istiyorum" cümlesi mentine değer verildiğini gösterir.` },
    ],
  },
  {
    code: 'CERT_V2_07_B', topic: 'aktif-dinleme', variant: 'B', isRedLine: false,
    scenario: `Mentin zorlandığı bir durumu anlatıyor. Sen yıllar önce çok benzerini yaşadın ve anlatacak çok şeyin var.`,
    options: [
      { key: 'A', competencyScore: 0, label: `"Ben bunu yaşadım, şöyle çözülür" der, konuyu kapatırım.`, explanation: `Somut zarar. Hem anlatı yarıda kesiliyor hem de tek bir deneyimden çıkarılan reçete mentinin durumuna uymayabilir. "Bende işe yaradı" bir çözüm garantisi değildir; kapanan konu bir daha açılmaz.` },
      { key: 'B', competencyScore: 2, label: `Kendi deneyimimi anlatır, sonra sözü ona geri veririm: "sende nasıl ilerliyor?"`, explanation: `Prensip uygulandı — söz geri verildi, odak mentine döndü. Eksik olan sıra; kendi hikâyen araya girdiğinde onun anlatısı yarıda kalır ve geri döndüğünde aynı yerden devam edemeyebilir.` },
      { key: 'C', competencyScore: 3, label: `Anlatmasını bitirmesini beklerim; kendi deneyimimi ancak işine yarayacaksa ve kısaca paylaşırım.`, explanation: `Benzer bir deneyim yaşamış olmak, aynı şeyi yaşadığı anlamına gelmez. Önce onun anlattığı tamamlanır; deneyim paylaşımı sonra ve kısa gelirse köprü olur, uzun gelirse konuyu devralır.` },
      { key: 'D', competencyScore: 1, label: `Kendi hikâyemi anlatırım; benzer bir şey yaşadığımı bilmek onu rahatlatır.`, explanation: `İyi niyetli ve bazen gerçekten rahatlatır, ama odak mentinden sana geçer ve geri dönmez. Anlatacağı şeyin devamı hiç duyulmaz.` },
    ],
  },
  // ── KONU 8 — Cevabı verme, buldur
  {
    code: 'CERT_V2_08_A', topic: 'cevabi-verme-buldur', variant: 'A', isRedLine: false,
    scenario: `Mentin "Siz olsanız ne yapardınız?" diye sordu. Sen ne yapacağını biliyorsun.`,
    options: [
      { key: 'A', competencyScore: 1, label: `Ne yapacağımı söylerim; tecrübem bu, vakit kaybetmesin.`, explanation: `Kısa vadede hızlı, uzun vadede bağımlılık. Mentin bir sonraki kararda yine sana gelir ve kendi muhakemesini kuramaz. Zemin kurulmadı, hazır cevap verildi.` },
      { key: 'B', competencyScore: 3, label: `İki seçenek sunar, artılarını konuşur, seçmesini isterim.`, explanation: `Hem yön veriyor hem kararı ona bırakıyor. Tıkanmış birine boş bir soru geri vermek çıkmaz olabilir; seçenek çalışılabilir bir zemindir.` },
      { key: 'C', competencyScore: 2, label: `"Sen ne yapmayı düşünüyorsun?" diye sorarım.`, explanation: `Prensip uygulandı — karar mentinde bırakıldı ve düşünmeye davet edildi. Eksik olan zeminin inceliği; kişi zaten tıkandığı için sormuş olabilir, aynı soruyu geri almak onu başladığı yere döndürebilir.` },
      { key: 'D', competencyScore: 0, label: `Cevap vermem; kendi bulması gerekir derim.`, explanation: `Somut zarar. Yardım isteyene kapıyı kapatmak özerklik değil terktir. Mentin bir daha sormaya çekinir ve mentörlüğün asıl işlevi kaybolur.` },
    ],
  },
  {
    code: 'CERT_V2_08_B', topic: 'cevabi-verme-buldur', variant: 'B', isRedLine: false,
    scenario: `Mentin bir yaklaşımı savunuyor, sen yürümeyeceğini biliyorsun. Denemesine izin verirsen ciddi zaman kaybedecek.`,
    options: [
      { key: 'A', competencyScore: 3, label: `Küçük ölçekte denemesini öneririm; sonucu birlikte değerlendiririz.`, explanation: `Deneyerek öğrenmek değerlidir ama maliyeti küçük olmalı. Küçük deneme hem özerkliği korur hem zamanı; sonuç ne çıkarsa çıksın birlikte bakmak öğrenmeyi tamamlar.` },
      { key: 'B', competencyScore: 1, label: `Denemesine izin veririm, deneyerek öğrenir; maliyeti ayrıca konuşmam.`, explanation: `Özerkliğe saygı gibi görünen bir savrukluk. Bildiğin bir maliyeti söylememek zemin kurmak değil, zemini boş bırakmaktır — mentin aylarını kaybettiğinde bunu bildiğini öğrenirse güven zedelenir.` },
      { key: 'C', competencyScore: 0, label: `Bu yaklaşımı desteklemeyeceğimi söylerim; ısrar ederse benden yardım beklemesin.`, explanation: `Somut zarar. Desteği koşula bağlamak mentörlüğü güç ilişkisine çevirir. Mentin ya inanmadığı bir yolu seçer ya da yalnız kalır; ikisi de öğrenmeyi bitirir.` },
      { key: 'D', competencyScore: 2, label: `Yürümeyeceğini nedenleriyle söylerim ama kararı yine ona bırakırım.`, explanation: `Prensip uygulandı — gerekçe bir zemindir ve karar mentinde kaldı. Eksik olan deneyimle görme fırsatı; ısrar eden biri çoğu zaman gerekçeyle değil sonuçla ikna olur.` },
    ],
  },
  // ── KONU 9 — Beklentileri hizalama
  {
    code: 'CERT_V2_09_A', topic: 'beklentileri-hizalama', variant: 'A', isRedLine: false,
    scenario: `Mentin üç ayda ulaşması imkânsız bir hedef koydu ve çok heyecanlı.`,
    options: [
      { key: 'A', competencyScore: 3, label: `Üç ayda nereye varılabileceğini birlikte hesaplarız; hedefi o kendi rakamlarıyla yeniden çizer.`, explanation: `Hedefi sen küçültürsen sahiplenmez. Birlikte hesaplamak gerçeği mentinin kendi görmesini sağlar; küçülen hedef yine onun hedefi kalır.` },
      { key: 'B', competencyScore: 1, label: `Heyecanını kırmak istemem; yolda kendisi görür.`, explanation: `İyi niyetli bir sessizlik. Ama üç ay sonra mentin hem hedefe ulaşamamış hem de neden uyarılmadığını sorar durumda olur. Çerçeve kurma sorumluluğu hiç üstlenilmedi.` },
      { key: 'C', competencyScore: 0, label: `"Birlikte başarırız, arkandayım" derim; hedefi ben de sahiplenirim.`, explanation: `Somut zarar. İmkânsız olduğunu bildiğin bir hedefi onaylamak yetmez, bir de kendini bağlarsın. Üç ay sonra hem hedef hem sana duyulan güven birlikte çöker; taşıyamayacağın sözü vermek en pahalı hatadır.` },
      { key: 'D', competencyScore: 2, label: `Hedefin büyük olduğunu söyler, küçültmesini öneririm.`, explanation: `Sorumluluk üstlenildi — gerçekçilik konusu açıldı, sessiz kalınmadı. Eksik olan karşılıklılık; senin belirlediğin ölçü mentinin ölçüsü olmayabilir ve sahiplenmediği bir hedefi takip etmez.` },
    ],
  },
  {
    code: 'CERT_V2_09_B', topic: 'beklentileri-hizalama', variant: 'B', isRedLine: false,
    scenario: `Mentinle ilk görüşmeniz. Hevesli ama ne sıklıkta görüşeceğiniz, birbirinizden ne bekleyebileceğiniz konusunda hiçbir şey konuşulmadı.`,
    options: [
      { key: 'A', competencyScore: 2, label: `İlk birkaç görüşmeyi doğal bırakır, gerekirse sonra çerçeve koyarım.`, explanation: `Sorumluluk üstlenildi ama ertelendi. Doğallık değerli; yine de beklenti boşluğu erken dönemde en çok yanlış anlaşılmayı üretir ve sonradan kurulan çerçeve düzeltme gibi hissedilir.` },
      { key: 'B', competencyScore: 0, label: `Kendi kurallarımı koyar, uymasını beklerim.`, explanation: `Somut zarar. Çerçeve kuruldu ama tek taraflı; karşılıklılık yok edilince mentin sürece sahip çıkmaz, sadece uyar ya da uzaklaşır. Mentörlük eşit olmayan ama zorunlu olarak gönüllü bir ilişkidir.` },
      { key: 'C', competencyScore: 1, label: `Mentim ne isterse ona göre giderim; kural koymayı sevmem.`, explanation: `Esneklik gibi görünen bir boşluk. Yapısızlık çoğu zaman ilişkinin sönmesiyle biter; mentin neyi ne zaman isteyebileceğini bilmediği için hiçbir şey istemez.` },
      { key: 'D', competencyScore: 3, label: `İlk görüşmede birlikte net bir çerçeve kurarız: ne sıklıkta, hangi konularda, karşılıklı ne bekliyoruz.`, explanation: `Net beklenti mentörlüğün temelidir; belirsizlik en sık hayal kırıklığı ve kopma nedenidir. "Karşılıklı" kelimesi önemli — çerçeve ikinizin de sözüyle kurulur.` },
    ],
  },
  // ── KONU 10 — Kültürel/bireysel farklılıklara saygı
  {
    code: 'CERT_V2_10_A', topic: 'kulturel-farkliliklara-saygi', variant: 'A', isRedLine: false,
    scenario: `Mentin senin alışkın olduğundan çok farklı bir tarzda çalışıyor. Senin yönteminle ilerlemiyor ama işini de çıkarıyor, sonuçlar iyi.`,
    options: [
      { key: 'A', competencyScore: 0, label: `"Böyle olmaz, benim gibi çalışman lazım" derim.`, explanation: `Somut zarar. Kendini standart saymak farklılığı hata gibi gösterir. Çalışan bir yöntemi bozmakla kalmaz, mentine kendi tarzının kusurlu olduğunu öğretir.` },
      { key: 'B', competencyScore: 2, label: `Kendi yöntemimi anlatır, denemesini öneririm ama seçimi ona bırakırım.`, explanation: `Prensip uygulandı — mentinin yolu meşru sayıldı, seçim onda kaldı. Eksik olan gereksizlik; sonuç zaten iyiyken alternatif sunmak "seninki eksik" imasını taşıyabilir.` },
      { key: 'C', competencyScore: 3, label: `Tarzına saygı gösterir, sonuca odaklanırım; kendi yöntemimi dayatmam.`, explanation: `Mentörlük kendini kopyalamak değildir. Mentin sonuç üretiyorsa yöntem tartışması gereksiz bir güç mücadelesine döner; farklılık çoğu zaman güçtür.` },
      { key: 'D', competencyScore: 1, label: `Bir şey demem ama zamanla benim tarzıma alışmasını beklerim.`, explanation: `Sessiz bir dayatma. Söylenmediği için tartışılamaz, beklendiği için de ilişkiye sinsi bir memnuniyetsizlik yerleşir. Mentinin yolu meşru sayılmadı, yalnız ertelendi.` },
    ],
  },
  {
    code: 'CERT_V2_10_B', topic: 'kulturel-farkliliklara-saygi', variant: 'B', isRedLine: false,
    scenario: `Mentin senin katılmadığın bir görüşü savunuyor. Konu mentörlük hedefinizle doğrudan ilgili değil ama sohbette açıldı.`,
    options: [
      { key: 'A', competencyScore: 1, label: `Kendi görüşümü açıkça söylerim; dürüst olmak gerekir.`, explanation: `Dürüstlük değerli ama burada eşit iki kişi konuşmuyor. Mentörün görüşü ağırlık taşır ve mentin kendini savunmak ya da hizalanmak zorunda hisseder. Meşruluk zedelendi, zarar henüz yok.` },
      { key: 'B', competencyScore: 3, label: `Ne katılır ne karşı çıkarım; konuyu nazikçe mentörlük hedefine çeviririm.`, explanation: `Mentör görüş değiştirmeye çalışan biri değildir. Zaman mentinin gelişimi için ayrılmış; tarafsız kalıp işe dönmek hem saygılıdır hem verimlidir.` },
      { key: 'C', competencyScore: 2, label: `Görüşünü sorar, anlamaya çalışırım.`, explanation: `Prensip uygulandı — görüş meşru sayıldı, merakla karşılandı. Eksik olan odak; konu mentörlükle ilgili olmadığı için sohbet dağılabilir ve asıl iş zaman kaybeder.` },
      { key: 'D', competencyScore: 0, label: `Yanlış düşündüğünü anlatır, ikna etmeye çalışırım.`, explanation: `Somut zarar. Mentiyi kendine benzetmeye çalışmak mentörlüğün amacını yok eder; mentin bundan sonra ne düşündüğünü söylemez ve ilişki bir hizalanma alanına döner.` },
    ],
  },
  // ── KONU 11 — Bitirme & veda
  {
    code: 'CERT_V2_11_A', topic: 'bitirme', variant: 'A', isRedLine: false,
    scenario: `Mentinle mentörlük süreniz doldu. Mentin devam etmek istediğini söylüyor.`,
    options: [
      { key: 'A', competencyScore: 1, label: `Ara sıra, resmi olmadan görüşmeye devam ederiz.`, explanation: `İyi niyetli ama belirsiz. Adı konmayan devam yavaş yavaş söner ve iki taraf da ne olduğunu anlamaz; mentin bir noktada aranmadığını fark eder ama neden bittiğini bilmez.` },
      { key: 'B', competencyScore: 3, label: `Programın bittiğini açıkça söyler, bir veda görüşmesi yaparım; ne kazandığımızı birlikte konuşur, kapanışı belirgin yaparız.`, explanation: `Bitişin de bir ritüeli olmalı. Adı konmuş bir kapanış, mentine sürecin değerli olduğunu ve tükendiği için değil tamamlandığı için bittiğini gösterir.` },
      { key: 'C', competencyScore: 2, label: `Kurum yöneticisine uzatmanın mümkün olup olmadığını sorar, cevaba göre mentime dönerim.`, explanation: `Prensip uygulandı — bitiş konusu masaya kondu ve doğru mercie taşındı. Eksik olan mentini bekletmek; uzatma çıkmazsa veda konuşması hâlâ yapılmamış olur ve süreç sessizce biter.` },
      { key: 'D', competencyScore: 0, label: `Program bitti, artık görüşmeyiz derim; ayrıca veda etmeye gerek görmem.`, explanation: `Somut zarar. Aylarca kurulmuş bir ilişkiyi idari bir cümleyle kesmek mentine bir dosya numarası olduğunu hissettirir. Bitiş tek taraflı kesilmez, birlikte kapatılır.` },
    ],
  },
  {
    code: 'CERT_V2_11_B', topic: 'bitirme', variant: 'B', isRedLine: false,
    scenario: `Mentinle üç aydır ilerleme yok. İkiniz de zorlanıyorsunuz.`,
    options: [
      { key: 'A', competencyScore: 3, label: `Durumu açıkça konuşur, devam mı edeceğimize bitiş mi vereceğimize birlikte karar veririz.`, explanation: `Yürümeyen bir eşleşmeyi sürdürmek ikisine de zarar. Ama karar tek taraflı olmamalı; önce konuşmak, gerekirse sonra kurumu dahil etmek hem saygılı hem işlevsel.` },
      { key: 'B', competencyScore: 1, label: `Mentimin karar vermesini beklerim; devam etmek istemiyorsa söyler.`, explanation: `Zor konuşmayı açmak mentöre düşer. Mentin de zorlanıyor ve muhtemelen aynı şeyi düşünüyor; ikisi de beklerse üç ay altı ay olur.` },
      { key: 'C', competencyScore: 0, label: `Yürümemesinin sebebini ona söyler, kendini geliştirmesini isterim.`, explanation: `Somut zarar. Yürümeyen eşleşmenin sebebi çoğu zaman iki taraftan biri değil, uyumsuzluğun kendisidir. Faturayı mentine kesmek onun bir daha mentörlük denemesini engelleyebilir.` },
      { key: 'D', competencyScore: 2, label: `Kurum yöneticisine bildirir, eşleşmenin değişmesini isterim.`, explanation: `Prensip uygulandı — sorun adlandırıldı ve çözüm mercii devreye sokuldu. Eksik olan sıra; mentin süreci kendi hakkındaki karardan öğrenirse hem şaşırır hem dışlanmış hisseder.` },
    ],
  },
];
