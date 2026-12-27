/**
 * The texts that the benchmark draws and reads back. They were written for it: the
 * same minutes of a meeting in four writing systems, with numbers in the lines, and
 * once more in two writing systems on one page.
 */
export interface SampleText {
    /** The languages that the standard engine is told to read. */
    languages: string[];
    /** A font file of the project that has the letters, and the CSS name it gets. */
    font: { family: string; url: string };
    isRightToLeft?: boolean;
    /** Written without spaces between the words, as Chinese is. */
    isUnspaced?: boolean;
    title: string;
    paragraphs: string[];
}

// Each address is written out: Vite only finds the files of addresses that it can read in the code.
const SANS = new URL('../node_modules/@embedpdf/fonts-latin/fonts/NotoSans-Regular.ttf', import.meta.url).href;
const NASKH = new URL('../node_modules/@embedpdf/fonts-arabic/fonts/NotoNaskhArabic-Regular.ttf', import.meta.url).href;
const HANS = new URL('../node_modules/@embedpdf/fonts-sc/fonts/NotoSansHans-Regular.otf', import.meta.url).href;

export const TEXTS: Record<string, SampleText> = {
    latin: {
        languages: ['eng'],
        font: { family: 'Bench Sans', url: SANS },
        title: 'Minutes of the Annual Meeting, 14 March 2023',
        paragraphs: [
            'The meeting was opened at 9:30 by the chairman, Mr. Jonathan Blake. Twenty-seven members were present; apologies were received from four others. The minutes of the previous meeting were read, approved without change, and signed.',
            'The treasurer reported that income for the year was 48,250.75 and that expenses came to 39,104.20, which leaves a surplus of 9,146.55. She explained that the cost of printing rose by 12% while postage fell slightly. Questions were asked about item 6 (repairs to the roof) and item 11 (insurance). Both were answered to the satisfaction of the members.',
            'It was agreed that the subscription should stay at 35 per person, and that families of three or more would pay 90. A proposal to move the library from Room 204 to the ground floor was carried by 19 votes to 8.',
            'Any other business: Dr. Evelyn Quist thanked the volunteers who had organised the summer fair, which raised 2,360 for the hospital. The next meeting will take place on Thursday, 6 June, at 7 o\'clock. The meeting closed at 11:45.',
        ],
    },
    cyrillic: {
        languages: ['rus'],
        font: { family: 'Bench Sans', url: SANS },
        title: 'Протокол годового собрания, 14 марта 2023 года',
        paragraphs: [
            'Собрание открыл в 9:30 председатель Иван Петрович Соколов. Присутствовали двадцать семь членов общества; четверо сообщили, что прийти не смогут. Протокол предыдущего собрания был зачитан, утвержден без изменений и подписан.',
            'Казначей сообщила, что доходы за год составили 48250 рублей, а расходы 39104 рубля, так что остаток равен 9146 рублям. Она объяснила, что печать подорожала на 12%, а почтовые расходы немного снизились. Были заданы вопросы по пункту 6 (ремонт крыши) и пункту 11 (страхование). На оба вопроса даны подробные ответы.',
            'Решено оставить взнос прежним: 350 рублей с человека, а семьи из трех и более человек платят 900 рублей. Предложение перенести библиотеку из комнаты 204 на первый этаж принято 19 голосами против 8.',
            'Разное: Елена Юрьевна Жукова поблагодарила добровольцев, которые провели летнюю ярмарку и собрали 2360 рублей для больницы. Следующее собрание состоится в четверг, 6 июня, в 7 часов вечера. Собрание закрыто в 11:45.',
        ],
    },
    arabic: {
        languages: ['ara'],
        font: { family: 'Bench Naskh', url: NASKH },
        isRightToLeft: true,
        title: 'محضر الاجتماع السنوي في 14 مارس 2023',
        paragraphs: [
            'افتتح الرئيس الاجتماع في الساعة 9:30 صباحا. حضر الاجتماع 27 عضوا واعتذر 4 أعضاء عن الحضور. تمت قراءة محضر الاجتماع السابق والموافقة عليه دون تعديل.',
            'ذكرت أمينة الصندوق أن دخل السنة بلغ 48250 دينارا وأن المصروفات بلغت 39104 دنانير، فيكون الفائض 9146 دينارا. وأوضحت أن تكلفة الطباعة ارتفعت بنسبة 12 في المئة وأن تكلفة البريد انخفضت قليلا. طرحت أسئلة عن البند 6 الخاص بإصلاح السقف وعن البند 11 الخاص بالتأمين، وتمت الإجابة عنها.',
            'تقرر أن يبقى الاشتراك 35 دينارا للشخص، وأن تدفع الأسرة المكونة من 3 أفراد أو أكثر 90 دينارا. ووافق 19 عضوا على نقل المكتبة من الغرفة 204 إلى الطابق الأرضي وعارضه 8 أعضاء.',
            'شكرت الدكتورة ليلى المتطوعين الذين نظموا معرض الصيف الذي جمع 2360 دينارا للمستشفى. يعقد الاجتماع القادم يوم الخميس 6 يونيو في الساعة 7 مساء. انتهى الاجتماع في الساعة 11:45.',
        ],
    },
    // A page in two writing systems, as a contract in two languages has them. German
    // has letters that only the model for the Latin alphabet reads: ä, ö, ü and ß.
    mixed: {
        languages: ['deu', 'rus'],
        font: { family: 'Bench Sans', url: SANS },
        title: 'Protokoll der Jahresversammlung vom 14. März 2023',
        paragraphs: [
            'Die Sitzung wurde um 9:30 Uhr vom Vorsitzenden, Herrn Jürgen Müller, eröffnet. Siebenundzwanzig Mitglieder waren anwesend; vier weitere ließen sich entschuldigen. Das Protokoll der letzten Sitzung wurde verlesen, ohne Änderung genehmigt und unterschrieben.',
            'Собрание открыл в 9:30 председатель Юрген Мюллер. Присутствовали двадцать семь членов общества; четверо сообщили, что прийти не смогут. Протокол прошлого собрания был зачитан, утвержден без изменений и подписан.',
            'Die Schatzmeisterin berichtete, dass die Einnahmen des Jahres 48250 Euro betrugen und die Ausgaben 39104 Euro, so dass ein Überschuss von 9146 Euro bleibt. Sie erklärte, dass die Druckkosten um 12% gestiegen sind, während das Porto etwas günstiger wurde.',
            'Казначей сообщила, что доходы за год составили 48250 евро, а расходы 39104 евро, так что остаток равен 9146 евро. Она объяснила, что печать подорожала на 12%, а почтовые расходы немного снизились.',
            'Es wurde beschlossen, den Beitrag bei 35 Euro pro Person zu belassen; Familien mit drei oder mehr Personen zahlen 90 Euro. Der Vorschlag, die Bücherei aus Raum 204 ins Erdgeschoss zu verlegen, wurde mit 19 zu 8 Stimmen angenommen. Die nächste Sitzung findet am Donnerstag, dem 6. Juni, um 19 Uhr statt.',
            'Решено оставить взнос прежним: 35 евро с человека, а семьи из трех и более человек платят 90 евро. Предложение перенести библиотеку из комнаты 204 на первый этаж принято 19 голосами против 8. Следующее собрание состоится в четверг, 6 июня, в 19 часов.',
        ],
    },
    cjk: {
        languages: ['chi_sim'],
        font: { family: 'Bench Hans', url: HANS },
        isUnspaced: true,
        title: '年度会议纪要 2023年3月14日',
        paragraphs: [
            '会议于上午9:30由主席王建国先生宣布开始。到会成员27人，另有4人请假。上次会议的纪要经过宣读，未作修改，一致通过并签字。',
            '财务主管报告说，全年收入为48250元，支出为39104元，结余9146元。她解释说，印刷费用上涨了12%，邮寄费用略有下降。成员就第6项（屋顶维修）和第11项（保险）提出了问题，都得到了满意的答复。',
            '会议决定会费保持不变，每人35元，三人以上的家庭交90元。把图书室从204房间搬到一楼的建议以19票对8票获得通过。',
            '其他事项：李晓梅医生感谢组织夏季义卖的志愿者，义卖为医院筹得2360元。下次会议定于6月6日星期四晚上7点举行。会议于11:45结束。',
        ],
    },
};

/** Two and three columns of the Latin text, for the order in which the lines are read. */
export const COLUMN_TEXT = TEXTS.latin;

/**
 * Shorter pages in more languages, for the suggestion of languages only (--suggest):
 * of the alphabets above, a language other than the one that its text is in.
 */
export const LANGUAGE_TEXTS: Record<string, SampleText> = {
    ind: {
        languages: ['ind'],
        font: { family: 'Bench Sans', url: SANS },
        title: 'Notulen Rapat Tahunan, 14 Maret 2023',
        paragraphs: [
            'Rapat dibuka pada pukul 9.30 oleh ketua, Bapak Budi Santoso. Dua puluh tujuh anggota hadir, dan empat orang lainnya tidak dapat datang. Notulen rapat sebelumnya dibacakan, disetujui tanpa perubahan, dan ditandatangani.',
            'Bendahara melaporkan bahwa pemasukan tahun ini adalah 48250 dan pengeluaran 39104, sehingga ada sisa 9146. Ia menjelaskan bahwa biaya cetak naik 12%, sedangkan biaya pos sedikit turun. Pertanyaan tentang perbaikan atap dan asuransi telah dijawab dengan baik.',
            'Disepakati bahwa iuran tetap 35 untuk setiap orang, dan keluarga dengan tiga orang atau lebih membayar 90. Usul untuk memindahkan perpustakaan dari Ruang 204 ke lantai dasar diterima dengan 19 suara melawan 8. Rapat berikutnya akan diadakan pada hari Kamis, 6 Juni.',
        ],
    },
    fra: {
        languages: ['fra'],
        font: { family: 'Bench Sans', url: SANS },
        title: 'Procès-verbal de l\'assemblée annuelle du 14 mars 2023',
        paragraphs: [
            'La séance a été ouverte à 9 h 30 par le président, M. Jean Dupont. Vingt-sept membres étaient présents ; quatre autres se sont excusés. Le procès-verbal de la dernière séance a été lu, approuvé sans changement et signé.',
            'La trésorière a indiqué que les recettes de l\'année étaient de 48250 euros et les dépenses de 39104 euros, ce qui laisse un excédent de 9146 euros. Elle a expliqué que le coût de l\'impression a augmenté de 12 %, alors que les frais de port ont un peu baissé.',
            'Il a été décidé que la cotisation reste à 35 euros par personne, et que les familles de trois personnes ou plus paient 90 euros. La proposition de déplacer la bibliothèque de la salle 204 au rez-de-chaussée a été adoptée par 19 voix contre 8.',
        ],
    },
    spa: {
        languages: ['spa'],
        font: { family: 'Bench Sans', url: SANS },
        title: 'Acta de la asamblea anual del 14 de marzo de 2023',
        paragraphs: [
            'La sesión fue abierta a las 9:30 por el presidente, el señor Juan García. Estuvieron presentes veintisiete miembros; otros cuatro se disculparon. El acta de la sesión anterior fue leída, aprobada sin cambios y firmada.',
            'La tesorera informó que los ingresos del año fueron de 48250 euros y los gastos de 39104 euros, lo que deja un saldo de 9146 euros. Explicó que el costo de la imprenta subió un 12 %, mientras que los gastos de correo bajaron un poco.',
            'Se acordó que la cuota siga en 35 euros por persona, y que las familias de tres o más personas paguen 90 euros. La propuesta de trasladar la biblioteca de la sala 204 a la planta baja fue aprobada por 19 votos contra 8.',
        ],
    },
    ukr: {
        languages: ['ukr'],
        font: { family: 'Bench Sans', url: SANS },
        title: 'Протокол річних зборів від 14 березня 2023 року',
        paragraphs: [
            'Збори відкрив о 9:30 голова Іван Петренко. Були присутні двадцять сім членів товариства; четверо повідомили, що прийти не зможуть. Протокол минулих зборів було зачитано, затверджено без змін і підписано.',
            'Скарбник повідомила, що доходи за рік склали 48250 гривень, а витрати 39104 гривні, так що залишок дорівнює 9146 гривням. Вона пояснила, що друк подорожчав на 12%, а поштові витрати трохи знизилися.',
            'Вирішено залишити внесок таким, як він був: 35 гривень з людини, а сім\'ї з трьох і більше людей платять 90 гривень. Пропозицію перенести бібліотеку з кімнати 204 на перший поверх прийнято 19 голосами проти 8.',
        ],
    },
    fas: {
        languages: ['fas'],
        font: { family: 'Bench Naskh', url: NASKH },
        isRightToLeft: true,
        title: 'صورت جلسه مجمع سالانه در 14 مارس 2023',
        paragraphs: [
            'جلسه در ساعت 9:30 با سخنان رئیس آغاز شد. در این جلسه 27 عضو حاضر بودند و 4 عضو دیگر از آمدن عذر خواستند. صورت جلسه قبل خوانده شد و بدون تغییر تایید و امضا شد.',
            'خزانه دار گفت که درآمد سال 48250 تومان و هزینه ها 39104 تومان بوده است، و از این رو 9146 تومان باقی مانده است. او توضیح داد که هزینه چاپ 12 درصد بیشتر شده و هزینه پست کمی کمتر شده است.',
            'قرار شد که حق عضویت برای هر نفر 35 تومان بماند، و خانواده های سه نفره یا بیشتر 90 تومان بپردازند. پیشنهاد انتقال کتابخانه از اتاق 204 به طبقه همکف با 19 رای در برابر 8 رای پذیرفته شد.',
        ],
    },
};
