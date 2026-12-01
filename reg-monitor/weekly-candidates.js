#!/usr/bin/env node
// 週次レポートの「候補一覧」を出す。
// ★載せる・載せないは三根さんが決める（2026-11-27指示）。この道具は候補を並べるだけで、絞らない。
// 使い方：node weekly-candidates.js 2026-11-19 2026-11-26
'use strict';
const { SITES, crawlSite, isNoise, isRegulatoryContext } = require('./crawler.js');

const [from, to] = process.argv.slice(2);
if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) {
  console.error('使い方: node weekly-candidates.js <開始日 YYYY-MM-DD> <終了日 YYYY-MM-DD>');
  process.exit(1);
}

// 表示の並び。ここに無い機関は「その他」に落とす
const GROUP = [
  ['日本',   ['金融庁', '国家公安委員会', '警察庁（JAFIC）', '日本銀行', '日本取引所グループ', '日本証券業協会', 'JVCEA', '日本公認会計士協会']],
  ['米国',   ['米国連邦官報']],
  ['アジア', ['韓国 金融委員会（FSC）', '香港金融管理局（HKMA）', '台湾 金融監督管理委員会', '中国人民銀行', '中国証券監督管理委員会（CSRC）']],
  ['欧州',   ['欧州銀行監督機構（EBA）', '欧州証券市場監督機構（ESMA）']],
];

(async () => {
  const all = [];
  const failed = [];
  for (const s of SITES) {
    const res = await crawlSite(s);
    if (!res.ok) { failed.push(`${s.name}（${res.error}）`); continue; }
    for (const it of res.items) {
      if (isNoise(it.title)) continue;
      if (it.date >= from && it.date <= to) all.push(it);
    }
  }
  all.sort((a, b) => b.date.localeCompare(a.date) || a.agency.localeCompare(b.agency));

  console.log(`# ${from} 〜 ${to} の候補　${all.length}件\n`);
  const used = new Set();
  for (const [label, names] of GROUP) {
    const rows = all.filter(x => names.includes(x.agency));
    rows.forEach(x => used.add(x));
    if (!rows.length) { console.log(`## ${label}　該当なし\n`); continue; }
    console.log(`## ${label}　${rows.length}件\n`);
    for (const x of rows) {
      const mark = isRegulatoryContext(x.title) ? '★' : '　';
      const who = x.issuer ? `${x.agency}／${x.issuer}` : x.agency;
      console.log(`${mark} ${x.date}  ${who}`);
      console.log(`   ${x.title}`);
      console.log(`   ${x.url}`);
    }
    console.log('');
  }
  const rest = all.filter(x => !used.has(x));
  if (rest.length) {
    console.log(`## その他　${rest.length}件\n`);
    for (const x of rest) console.log(`　 ${x.date}  ${x.agency}\n   ${x.title}\n   ${x.url}`);
    console.log('');
  }
  console.log('★ = 法令名や府令・ガイドライン等の語を含むもの（目印であって、選別ではない）');
  console.log('\n## このクローラで取れないため、毎週手で当たる先');
  console.log('　 シンガポール金融管理局（MAS）  https://www.mas.gov.sg/news');
  console.log('　 香港証券先物委員会（SFC）      https://www.sfc.hk/en/News-and-announcements/Policy-statements-and-announcements');
  console.log('　 欧州連合官報（EUR-Lex）        https://eur-lex.europa.eu/oj/direct-access.html');
  if (failed.length) console.log('\n## 取得に失敗した機関\n　 ' + failed.join('\n　 '));
})();
