import { describe, it, expect } from 'vitest';
import { hasCommonWords, identifyLanguage, plainWords } from '@/js/ocr/common-words';
import { tesseractLanguages } from '@/js/config/tesseract-languages';

/** A few sentences of each language, as they could stand in a letter or a report. */
const SAMPLES: Record<string, string> = {
  eng: 'The meeting was opened by the chairman, and the minutes of the previous meeting were read. It was agreed that the report would be sent to all members who were not there.',
  deu: 'Die Sitzung wurde von dem Vorsitzenden eröffnet, und das Protokoll der letzten Sitzung wurde verlesen. Es wurde beschlossen, dass der Bericht an alle Mitglieder geschickt wird, die nicht anwesend waren.',
  fra: 'La réunion a été ouverte par le président, et le procès-verbal de la dernière réunion a été lu. Il a été décidé que le rapport sera envoyé à tous les membres qui ne sont pas venus.',
  spa: 'La reunión fue abierta por el presidente, y se leyó el acta de la reunión anterior. Se acordó que el informe se enviará a todos los miembros que no estuvieron en la sala.',
  ita: 'La riunione è stata aperta dal presidente, ed è stato letto il verbale della riunione precedente. Si è deciso che il rapporto sarà inviato a tutti i soci che non erano presenti.',
  por: 'A reunião foi aberta pelo presidente, e a ata da reunião anterior foi lida. Ficou decidido que o relatório será enviado a todos os membros que não estiveram na sala.',
  nld: 'De vergadering werd geopend door de voorzitter, en de notulen van de vorige vergadering werden voorgelezen. Er werd besloten dat het verslag naar alle leden wordt gestuurd die er niet waren.',
  ind: 'Rapat dibuka oleh ketua, dan notulen rapat sebelumnya dibacakan. Disepakati bahwa laporan akan dikirim kepada semua anggota yang tidak hadir, karena mereka juga harus tahu hasil rapat tersebut.',
  msa: 'Mesyuarat dibuka oleh pengerusi, dan minit mesyuarat yang lalu dibacakan. Dipersetujui bahawa laporan akan dihantar kepada semua ahli yang tidak hadir, kerana mereka juga perlu tahu keputusan mesyuarat itu selepas ini.',
  swe: 'Mötet öppnades av ordföranden, och protokollet från det förra mötet lästes upp. Det beslutades att rapporten ska skickas till alla medlemmar som inte var där.',
  dan: 'Mødet blev åbnet af formanden, og referatet af det forrige møde blev læst op. Det blev besluttet, at rapporten skal sendes til alle medlemmer, som ikke var der.',
  nor: 'Møtet ble åpnet av lederen, og referatet fra det forrige møtet ble lest opp. Det ble bestemt at rapporten skal sendes til alle medlemmer som ikke var der, for å holde dem orientert.',
  fin: 'Puheenjohtaja avasi kokouksen, ja edellisen kokouksen pöytäkirja luettiin. Päätettiin, että raportti lähetetään kaikille jäsenille, jotka eivät olleet paikalla, mutta se on myös luettavissa.',
  pol: 'Zebranie otworzył przewodniczący i odczytano protokół z poprzedniego zebrania. Ustalono, że sprawozdanie zostanie wysłane do wszystkich członków, którzy nie byli obecni, ale tylko na ich prośbę.',
  ces: 'Schůzi zahájil předseda a byl přečten zápis z minulé schůze. Bylo dohodnuto, že zpráva bude zaslána všem členům, kteří nebyli přítomni, nebo si ji mohou vyzvednout, protože je také v kanceláři.',
  slk: 'Schôdzu otvoril predseda a bola prečítaná zápisnica z minulej schôdze. Bolo dohodnuté, že správa bude zaslaná všetkým členom, ktorí neboli prítomní, alebo si ju môžu vyzdvihnúť, pretože je tiež v kancelárii.',
  hun: 'Az ülést az elnök nyitotta meg, és felolvasták az előző ülés jegyzőkönyvét. Megállapodtak abban, hogy a jelentést elküldik minden tagnak, aki nem volt jelen, de csak egy példányban.',
  ron: 'Ședința a fost deschisă de președinte și s-a citit procesul-verbal al ședinței anterioare. S-a hotărât că raportul va fi trimis la toți membrii care nu au fost în sală, dar numai pentru cei care sunt înscriși.',
  tur: 'Toplantı başkan tarafından açıldı ve bir önceki toplantının tutanağı okundu. Raporun toplantıda olmayan her üyeye gönderilmesi için karar verildi, ancak bu daha sonra yapılacak ve çok zaman alacak.',
  vie: 'Cuộc họp được chủ tịch khai mạc, và biên bản của cuộc họp trước đã được đọc. Mọi người đồng ý rằng báo cáo sẽ được gửi cho các thành viên không có mặt trong cuộc họp này.',
  hrv: 'Sjednicu je otvorio predsjednik i pročitan je zapisnik s prošle sjednice. Dogovoreno je da će se izvješće poslati svim članovima koji nisu bili prisutni, ali samo onima koji su to tražili.',
  slv: 'Sejo je odprl predsednik in prebran je bil zapisnik prejšnje seje. Dogovorjeno je bilo, da se poročilo pošlje vsem članom, ki niso bili prisotni, lahko pa ga tudi prevzamejo pri tajniku.',
  cat: 'La reunió va ser oberta pel president, i es va llegir l\'acta de la reunió anterior. Es va acordar que l\'informe s\'enviarà a tots els membres que no hi eren, però només amb el seu permís.',
  fil: 'Binuksan ng tagapangulo ang pulong, at binasa ang katitikan ng nakaraang pulong. Napagkasunduan na ipapadala ang ulat sa mga kasapi na hindi nakadalo, kung may hiling sila para sa kopya ng ulat na ito.',
  afr: 'Die vergadering is deur die voorsitter geopen, en die notule van die vorige vergadering is gelees. Daar is besluit dat die verslag aan al die lede gestuur word wat nie daar was nie.',
  swa: 'Mkutano ulifunguliwa na mwenyekiti, na kumbukumbu za mkutano uliopita zilisomwa. Ilikubaliwa kuwa ripoti itatumwa kwa wanachama wote ambao hawakuwa katika mkutano, lakini pia kwa watu wa ofisi.',
  est: 'Koosoleku avas esimees ja loeti ette eelmise koosoleku protokoll. Lepiti kokku, et aruanne saadetakse kõigile liikmetele, kes ei olnud kohal, aga see on ka kontoris ning seda saab seal lugeda.',
  lav: 'Sapulci atklāja priekšsēdētājs, un tika nolasīts iepriekšējās sapulces protokols. Tika nolemts, ka ziņojums tiks nosūtīts visiem biedriem, kas nebija klāt, bet tikai tiem, kas par to ir lūguši, un tas ir arī birojā.',
  lit: 'Susirinkimą pradėjo pirmininkas, ir buvo perskaitytas praėjusio susirinkimo protokolas. Sutarta, kad ataskaita bus išsiųsta visiems nariams, kurie nedalyvavo, bet tik tiems, kurie to prašė, ir tai yra biure.',
  sqi: 'Mbledhja u hap nga kryetari dhe u lexua procesverbali i mbledhjes së kaluar. U vendos që raporti të dërgohet te të gjithë anëtarët që nuk ishin të pranishëm, por edhe për ata që janë në zyrë.',
  isl: 'Fundurinn var settur af formanni og fundargerð síðasta fundar var lesin. Það var ákveðið að skýrslan verði send til allra félaga sem voru ekki á fundinum, en hún er með í bréfi frá formanni.',
  rus: 'Собрание открыл председатель, и был зачитан протокол прошлого собрания. Решено, что отчет будет отправлен всем членам, которые не были на собрании, но только если они об этом просили.',
  ukr: 'Збори відкрив голова, і було зачитано протокол минулих зборів. Вирішено, що звіт буде надіслано всім членам, які не були на зборах, але тільки якщо вони про це просили, та до кінця тижня.',
  bel: 'Сход адкрыў старшыня, і быў зачытаны пратакол мінулага сходу. Вырашана, што справаздача будзе адпраўлена ўсім членам, якія не былі на сходзе, але толькі калі яны пра гэта прасілі.',
  bul: 'Събранието беше открито от председателя и беше прочетен протоколът от миналото събрание. Реши се, че докладът ще се изпрати на всички членове, които не са били на събранието, но само ако те са поискали това.',
  srp: 'Седницу је отворио председник и прочитан је записник са прошле седнице. Договорено је да се извештај пошаље свим члановима који нису били на седници, али само ако су то тражили од управе.',
  mkd: 'Седницата ја отвори претседателот и беше прочитан записникот од минатата седница. Договорено е извештајот да се испрати до сите членови кои не беа на седницата, но само ако го побараа тоа, и да се чува во архивата.',
  ara: 'افتتح الرئيس الاجتماع وتمت قراءة محضر الاجتماع السابق. تقرر أن يرسل التقرير إلى كل الأعضاء الذين لم يحضروا، على أن يكون ذلك بعد هذا الأسبوع وفي هذه السنة من غير تأخير.',
  fas: 'جلسه را رئیس آغاز کرد و صورت جلسه قبل خوانده شد. قرار شد که گزارش برای همه اعضایی که در جلسه نبودند فرستاده شود، و این کار تا پایان هفته با کمک دفتر انجام می شود.',
  urd: 'اجلاس کا آغاز صدر نے کیا اور پچھلے اجلاس کی کارروائی پڑھی گئی۔ یہ طے پایا کہ رپورٹ ان تمام ارکان کو بھیجی جائے گی جو اجلاس میں نہیں تھے، اور یہ کام اس ہفتے کے آخر تک ہو گا۔',
  hin: 'बैठक की शुरुआत अध्यक्ष ने की और पिछली बैठक का कार्यवृत्त पढ़ा गया। यह तय हुआ कि रिपोर्ट उन सभी सदस्यों को भेजी जाएगी जो बैठक में नहीं थे, और यह काम इस सप्ताह के अंत तक हो जाएगा।',
  mar: 'बैठकीची सुरुवात अध्यक्षांनी केली आणि मागील बैठकीचे इतिवृत्त वाचले गेले. असे ठरले की अहवाल त्या सर्व सदस्यांना पाठवला जाईल जे बैठकीत नव्हते, आणि हे काम या आठवड्यात पूर्ण होणार आहे.',
  nep: 'बैठकको सुरुवात अध्यक्षले गर्नुभयो र अघिल्लो बैठकको निर्णय पढियो। प्रतिवेदन बैठकमा नआएका सबै सदस्यलाई पठाउने निर्णय भयो, र यो काम यो हप्ताको अन्त्यसम्ममा पनि गर्न सकिने छ भने राम्रो हो।',
};

const LATIN = ['eng', 'deu', 'fra', 'spa', 'ita', 'por', 'nld', 'ind', 'msa', 'swe', 'dan', 'nor', 'fin', 'pol', 'ces', 'slk', 'hun', 'ron', 'tur', 'vie',
  'hrv', 'slv', 'cat', 'fil', 'afr', 'swa', 'est', 'lav', 'lit', 'sqi', 'isl'];
const GROUPS = [LATIN, ['rus', 'ukr', 'bel', 'bul', 'srp', 'mkd'], ['ara', 'fas', 'urd'], ['hin', 'mar', 'nep']];

describe('The language of a text, by its common words', () => {
  it('should only know languages that the app has', () => {
    for (const code of GROUPS.flat()) {
      expect(code in tesseractLanguages, code).toBe(true);
      expect(hasCommonWords(code), code).toBe(true);
      expect(SAMPLES[code], code).toBeTruthy();
    }
    expect(hasCommonWords('chi_sim')).toBe(false);
  });

  it.each(GROUPS.flat())('should tell %s among the languages of its alphabet', (code) => {
    const candidates = GROUPS.find((group) => group.includes(code));
    expect(identifyLanguage(SAMPLES[code], candidates)).toBe(code);
  });

  it('should tell a language that was read without the marks on its letters', () => {
    // As an engine reads them that was started with English.
    const bare = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'B').replace(/[øæ]/g, 'o');
    for (const code of ['deu', 'fra', 'spa', 'por', 'pol', 'tur', 'vie', 'ron']) {
      expect(identifyLanguage(bare(SAMPLES[code]), LATIN), code).toBe(code);
    }
  });

  it('should tell nothing from little text, or from text in none of the languages', () => {
    expect(identifyLanguage('The meeting was opened.', LATIN)).toBeNull();
    expect(identifyLanguage('', LATIN)).toBeNull();
    expect(identifyLanguage('Lorem ipsum dolor sit amet consectetur adipiscing elit sed eiusmod tempor incididunt labore magna aliqua', LATIN)).toBeNull();
    // Numbers and names, as in a table.
    expect(identifyLanguage('Blake 48250 Quist 39104 Jonathan 9146 Evelyn 2360 Room 204 Thursday June March Hospital Library Summer', LATIN)).toBeNull();
    // Not among the languages that are asked about.
    expect(identifyLanguage(SAMPLES.rus, LATIN)).toBeNull();
    expect(identifyLanguage(SAMPLES.eng, ['chi_sim', 'chi_tra'])).toBeNull();
  });

  it('should tell nothing when two languages fit about as well', () => {
    // Every word is as common in Danish as in Norwegian.
    expect(identifyLanguage('og det som en er for med til den har de ikke om et han men var jeg vi kan nu skal', ['dan', 'nor'])).toBeNull();
    expect(identifyLanguage(SAMPLES.dan, ['dan'])).toBe('dan');
  });

  it('should compare words without capitals and marks, and with the letter forms of one language', () => {
    expect(plainWords('Die Straße, Über-Müller!')).toEqual(['die', 'strasse', 'uber', 'muller']);
    expect(plainWords('Ещё мой')).toEqual(['еще', 'мои']);
    // The Arabic and the Persian form of the same letters.
    expect(plainWords('كتاب في')).toEqual(plainWords('کتاب فی'));
    expect(plainWords('مُحَمَّد')).toEqual(['محمد']);
    // The vowel signs of Devanagari belong to its words.
    expect(plainWords('के में है')).toEqual(['के', 'में', 'है']);
    expect(plainWords('12 % (3)')).toEqual([]);
  });
});
