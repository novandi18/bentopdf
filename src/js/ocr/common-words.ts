/**
 * The most common words of languages, to tell which language a text is in. Function
 * words like "the" and "and" make up a third of any text, and differ between languages
 * that share an alphabet.
 *
 * Only languages of which the words are known well enough are here. A text in another
 * language of this app is not told: the lists are never a reason to refuse one.
 */
const LISTS: Record<string, string> = {
    // Latin alphabet
    eng: 'the of and to in is that it was for on are as with his they at be this from have or by not but what all were when we there can an which their if will each about would has been its who',
    deu: 'der die und in den von zu das mit sich des auf für ist im dem nicht ein eine als auch es an werden aus er hat dass sie nach wird bei einer um am sind noch wie einem über einen so zum war haben nur oder aber vor zur bis mehr durch wurde',
    fra: 'de la le et les des en un du une que est pour qui dans par plus pas au sur ne se ce il sont mais comme ou avec son ont aux cette ses été être fait elle nous leur',
    spa: 'de la que el en y los del se las por un para con no una su al lo como más pero sus le ya este porque esta entre cuando muy sin sobre también hasta hay donde desde todo nos',
    ita: 'di e il la che in per un è del non una le si con i da sono della come al più ha lo ma gli dei nel alla anche se questo ci delle era loro cui essere',
    por: 'de a o que e do da em um para é com não uma os no se na por mais as dos como mas foi ao ele das tem à seu sua ou ser quando muito há nos já está também só pelo pela até isso',
    nld: 'de van het een en in is dat op te zijn voor met die niet aan er om ook als dan maar bij of uit nog naar door over ze zich heeft hij werd wordt kan',
    ind: 'yang dan di ini itu dengan untuk dari dalam tidak pada akan adalah ke juga atau oleh sebagai karena bisa telah ada mereka kami kita saya anda tersebut dapat lebih sudah bahwa secara harus serta hanya setelah para',
    msa: 'yang dan di ini itu dengan untuk dari dalam tidak pada akan ialah ke juga atau oleh sebagai kerana boleh telah ada mereka kami kita saya anda tersebut dapat lebih sudah bahawa secara perlu serta hanya selepas para',
    swe: 'och i att det som en på är av för med till den har de inte om ett han men var jag sig från vi så kan när nu ska skulle eller hade vid efter ut upp blev mycket',
    dan: 'og i at det som en på er af for med til den har de ikke om et han men var jeg sig fra vi så kan når nu skal skulle eller havde ved efter ud op blev meget noget kun',
    nor: 'og i å at det som en på er av for med til den har de ikke om et han men var jeg seg fra vi så kan når nå skal skulle eller hadde ved etter ut opp ble mye noe bare',
    fin: 'ja on ei että oli se hän mutta ovat kun niin kuin myös tai sekä joka jossa ole vain sen tämä mukaan olla jo nyt sitä voi kanssa',
    pol: 'i w nie na z do to że się jest o jak ale po co tak za od przez dla czy był tylko jego ich przy oraz być może już',
    ces: 'a v se na je že s z do o to i jako ve pro ale za by po tak jsou byl při od k si jeho být nebo který které také',
    slk: 'a v sa na je že s z do o to aj ako vo pre ale za by po tak sú bol pri od k si jeho byť alebo ktorý ktoré tiež',
    hun: 'a az és hogy nem is egy ez van volt meg de már csak el még mint vagy ki azt ha lesz minden szerint után',
    ron: 'de și în a la cu care pe să nu este un o din pentru că se mai au ca dar sau sunt fost prin după acest între',
    tur: 've bir bu için ile de da olarak olan en gibi daha çok ne var ise ancak kadar her ya veya sonra değil olduğu',
    vie: 'và của là có trong được cho các một không người với những này đã để khi về đó như tôi ở cũng nhiều từ',
    hrv: 'i u je se na da za su s od a ne to kao što koji ili ali iz bi će biti samo po još koja koje nije',
    slv: 'in je v na se za da so z ki pa po ne kot tudi ali bi še od pri bo lahko ter iz biti kar',
    cat: 'de la i a el que en les per un és amb una del els no es com al més dels però o també són va seva',
    fil: 'ang ng sa na at mga ay ni si para kay ito hindi siya nila kung may ako nang rin din pa lang',
    afr: 'die en van in is het nie dat vir met op te om as hy ek sy was aan ook maar wat by word',
    swa: 'na ya wa kwa ni za katika la kuwa hiyo huo hii pia au lakini kama watu kutoka baada moja',
    est: 'ja on ei et oli ka see ta kui mis aga või ning oma kes nii veel siis seda olid kuid',
    lav: 'un ir uz ar no par kas ka bet arī vai tā lai kā pēc pie bija nav tas tikai',
    lit: 'ir yra į iš su kad tai bet kaip ar buvo po apie nuo ne dar jau prie tik bei',
    sqi: 'të e në dhe i për me një që nga është u së si por më ka do edhe nuk janë',
    isl: 'og að í er á sem það til við ekki um var með af en fyrir hann eru frá hefur',
    // Cyrillic alphabet
    rus: 'и в не на что он с как это по но из у за от же так все она было бы для его ее их или если уже был быть только когда мы вы они',
    ukr: 'і в не на що він з як це по але із у за від же так все вона було би для його її їх або якщо вже був бути тільки коли ми ви вони та є до',
    bel: 'і ў не на што ён з як гэта па але у за ад жа так усё яна было бы для яго яе іх або калі ужо быў быць толькі мы вы яны',
    bul: 'и в не на че той с как това по но от за се да е са си към при или ако вече беше само когато ние вие те във със',
    srp: 'и у не на да је се са као што за од су би то или ако већ био бити само када ми ви они који која',
    mkd: 'и во не на да е се со како што за од ги го или ако веќе беше само кога ние вие тие кој која',
    // Arabic alphabet
    ara: 'في من على الى ان هذا التي الذي عن مع كان هذه ما لا او بين قد كل ذلك بعد لم هو هي ثم حتى',
    fas: 'در به از که این را با است برای ان یک خود تا شد بر هم نیز می شود بود های کرد دارد',
    urd: 'کے کی میں ہے کا اور سے کو پر اس نے یہ کہ ہیں بھی تھا ایک جو تو ہو کر گیا',
    // Devanagari
    hin: 'के में है की और से का को पर यह कि हैं भी नहीं एक था इस ने तो ही या हो कर लिए थे',
    mar: 'आहे आणि या ही ते हे तर पण नाही होते करून त्या मध्ये च्या ला की एक असे होता आहेत',
    nep: 'छ र को मा पनि यो हो छन् लागि भने गर्न गरेको थियो तथा का ले लाई भएको हुन्छ गरी',
};

/** Letters that are written as one where the engine may read them as another. */
const FOLDED: Record<string, string> = { ß: 'ss', ø: 'o', æ: 'ae', œ: 'oe', đ: 'd', ð: 'd', ł: 'l', ı: 'i', þ: 'th' };

/**
 * The words of a text in the form in which they are compared: without capitals and
 * without the marks on Latin, Cyrillic and Arabic letters. The engine that reads a
 * page for this may not know the marks of the language that the page is in.
 */
export function plainWords(text: string): string[] {
    const plain = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
        .replace(/[ßøæœđðłıþ]/g, letter => FOLDED[letter])
        // The short vowels of Arabic and the line that stretches a word, then the forms of letters that differ between its languages.
        .replace(/[\u064b-\u0652\u0640]/g, '')
        .replace(/[يىے]/g, 'ی').replace(/ك/g, 'ک').replace(/[ةہھ]/g, 'ه').replace(/[أإآ]/g, 'ا');
    return plain.match(/[\p{L}\p{M}]+/gu) ?? [];
}

const words = new Map(Object.entries(LISTS).map(([code, list]) => [code, new Set(plainWords(list))]));

/** A text with fewer words than this does not tell its language. */
const MIN_WORDS = 12;
/** At least this many of its words, and this part of them, have to be common words of the language. */
const MIN_HITS = 4;
const MIN_SHARE = 0.1;
/** The language has to fit this much better than the next one. */
const CLEARLY = 1.3;

/** The languages of which the common words are known. */
export const hasCommonWords = (code: string) => words.has(code);

/**
 * The language that a text is in, of the languages given, or nothing when the text
 * does not tell clearly. A word that several of the languages have counts less for
 * each of them: "de" is no sign of French among languages of which five have it.
 */
export function identifyLanguage(text: string, candidates: string[]): string | null {
    const found = plainWords(text);
    if (found.length < MIN_WORDS) return null;
    const known = candidates.filter(hasCommonWords);
    const shared = new Map<string, number>();
    for (const code of known) for (const word of words.get(code)) shared.set(word, (shared.get(word) ?? 0) + 1);
    const fits = known.map((code) => {
        const list = words.get(code);
        const hits = found.filter(word => list.has(word));
        return { code, hits: hits.length, weight: hits.reduce((sum, word) => sum + 1 / shared.get(word), 0) };
    }).sort((a, b) => b.weight - a.weight);
    const [best, next] = fits;
    if (!best || best.hits < MIN_HITS || best.hits < MIN_SHARE * found.length) return null;
    return !next || best.weight >= CLEARLY * next.weight ? best.code : null;
}
