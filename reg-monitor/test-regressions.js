// 2026-09-01 の検証で見つかった欠陥に対する回帰テスト。
//
//   node test-regressions.js
//
// ## このテストの読み方
//
// 各テストは次のどちらかで、見出しに区別を書いてある。
//
//   [回帰] 修正を巻き戻すと必ず落ちる。mutation を kill する
//   [互換] 修正前から変わっていないことを確かめる。巻き戻しても落ちない
//
// 「全部が巻き戻しで落ちる」とは書かない。落ちないテストを落ちるかのように書くと、
// 次に読む人が mutation testing を済ませたものと誤解する。互換テストは
// 「直したつもりが従来の挙動まで変えていないか」を守るためにある。
//
// ## 本物を叩く
//
// crawler.js は `require.main === module` で main() を守り、関数を export している。
// テスト側に同じ処理を書き写すと、本番を壊してもテストが通る（実際、RSS日付の3件が
// その状態だった＝本番の変換を JST 加算なしに戻しても 32/32 成功した）。

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const E = require('./enrich.js');
const C = require('./crawler.js');            // main() は走らない
const { resolveWeek } = require('./jstweek.js');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log(`  OK   ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n         ${e.message}`); }
}

console.log('■ [回帰] 漢数字の条番号（位取りを含まない連記）');
t('「二〇五」は205', () => assert.strictEqual(E.kanToNum('二〇五'), '205'));
t('「一〇〇」は100', () => assert.strictEqual(E.kanToNum('一〇〇'), '100'));
console.log('■ [互換] 従来の漢数字解釈を壊していない');
t('二百五＝205', () => assert.strictEqual(E.kanToNum('二百五'), '205'));
t('三十七＝37', () => assert.strictEqual(E.kanToNum('三十七'), '37'));
t('二千二十六＝2026', () => assert.strictEqual(E.kanToNum('二千二十六'), '2026'));
t('算用数字はそのまま', () => assert.strictEqual(E.kanToNum('１２３'), '123'));

console.log('■ [回帰] 見出しの正規化（重複判定キー）');
t('（概要）と（新旧対照表）は別キー', () => {
  assert.notStrictEqual(E.normNewsTitle('金融商品取引法改正案（概要）'), E.normNewsTitle('金融商品取引法改正案（新旧対照表）'));
});
t('未知の括弧書きも潰さない（（案）と（確定版））', () => {
  assert.notStrictEqual(E.normNewsTitle('資金決済法改正（案）'), E.normNewsTitle('資金決済法改正（確定版）'));
});
console.log('■ [回帰] 一覧に無い媒体名も落とす（同一記事が2件並ばない）');
t('（ロイター）と（Yahoo）は同一キー ※ロイターは NEWS_SOURCES に無い', () => {
  assert.strictEqual(E.normNewsTitle('資金決済法を改正へ（ロイター）'), E.normNewsTitle('資金決済法を改正へ（Yahoo）'));
});
t('「 - 媒体名」形式とカッコ形式が同一キー', () => {
  assert.strictEqual(E.normNewsTitle('資金決済法を改正へ - ロイター'), E.normNewsTitle('資金決済法を改正へ（ロイター）'));
});
console.log('■ [互換] 既知の媒体名は従来どおり落とす');
t('（日本経済新聞）と（時事通信）は同一キー', () => {
  assert.strictEqual(E.normNewsTitle('資金決済法を改正へ（日本経済新聞）'), E.normNewsTitle('資金決済法を改正へ（時事通信）'));
});

console.log('■ [回帰] ニュース欄のノイズ判定が当局の公表を捨てない');
for (const title of [
  '暗号資産交換業者の月次報告について',
  '主要行等の令和8年3月期決算の概要',
  '資金移動業者の決算に関する留意点',
]) t(`捨てない: ${title}`, () => assert.strictEqual(E.isNewsNoise(title), false));
console.log('■ [回帰] 例外規定をやめたことで、規制語を含むノイズも正しく捨てる');
for (const title of [
  '[7203] トヨタ自動車 会社法に基づく自己株式の取得状況',
  'A社 月次売上高・会員登録者数のお知らせ',
  '適時開示：法定開示資料の訂正',
]) t(`捨てる: ${title}`, () => assert.strictEqual(E.isNewsNoise(title), true));
console.log('■ [互換] 上場会社の開示物は従来どおり捨てる');
for (const title of ['A社 決算短信', 'B社 株主優待の変更', 'C社 月次売上高', '適時開示：D社', 'E社 業績予想の修正', '株価急落 F社', '[7203]トヨタ']) {
  t(`捨てる: ${title}`, () => assert.strictEqual(E.isNewsNoise(title), true));
}

console.log('■ [回帰] 主フィードのノイズ判定（本物の isNoise を呼ぶ）');
for (const title of [
  '資金決済法に関するQ&Aの対応を更新しました',
  'マネー・ローンダリング対策ガイドラインの対応を更新しました',
]) t(`規制文脈は残す: ${title}`, () => assert.strictEqual(C.isNoise(title), false));
console.log('■ [回帰] 法令名を含んでいても、上場会社の開示は捨てる');
for (const title of [
  '会社法に基づく自己株式の取得状況を更新しました',
  '適時開示：金融商品取引法に基づく訂正報告書の一覧を更新しました',
]) t(`捨てる: ${title}`, () => assert.strictEqual(C.isNoise(title), true));
console.log('■ [互換] 法令辞書に無いものは従来どおり捨てる（旧実装でも落ちない＝mutationはkillしない）');
for (const title of [
  '[マーケット情報] 法定開示情報を更新しました',
  '法定開示情報一覧を更新しました',
  '利用法のページを更新しました',
]) t(`捨てる: ${title}`, () => assert.strictEqual(C.isNoise(title), true));
console.log('■ [互換] 従来のノイズは従来どおり捨てる');
for (const title of ['気配提示状況を更新しました', '制度信用・貸借銘柄一覧を更新しました', '会社概要のページを更新しました']) {
  t(`捨てる: ${title}`, () => assert.strictEqual(C.isNoise(title), true));
}

console.log('■ [回帰] 週の区切り（先週金曜〜今週木曜）');
t('基準の金曜を渡すと 先週金〜今週木', () => {
  const w = resolveWeek('2026-09-04');
  assert.strictEqual(w.from, '2026-08-28');
  assert.strictEqual(w.to, '2026-09-03');
});
t('金曜付の項目は必ずどこかの週に入る（8/28 → 9/4号）', () => {
  const prev = resolveWeek('2026-08-28'), next = resolveWeek('2026-09-04'), d = '2026-08-28';
  assert.strictEqual(d >= prev.from && d <= prev.to, false, '前の週には入らないこと');
  assert.strictEqual(d >= next.from && d <= next.to, true, '次の週に入ること');
});
t('★weekly-brief.js も同じ週を指す（自前実装を持たない）', () => {
  const src = fs.readFileSync(path.join(__dirname, 'weekly-brief.js'), 'utf8');
  assert.ok(/require\('\.\/jstweek'\)/.test(src), 'weekly-brief.js が jstweek を使っていません');
  assert.ok(!/function\s+weekEnd|function\s+deliveryFriday|function\s+parseYmdStrict/.test(src), 'weekly-brief.js に週計算の自前実装が復活しています');
});
console.log('■ [互換] 週の連続性・不正入力の排除');
t('連続する週に隙間も重複も無い', () => {
  const a = resolveWeek('2026-08-28'), b = resolveWeek('2026-09-04');
  assert.strictEqual(new Date(a.TO.getTime() + 86400000).toISOString().slice(0, 10), b.from);
});
t('号数は配信日の金曜のまま', () => assert.strictEqual(resolveWeek('2026-09-04').base, '2026-09-04'));
t('金曜以外を渡したら止まる', () => assert.throws(() => resolveWeek('2026-09-03')));
t('存在しない日付は止まる', () => assert.throws(() => resolveWeek('2026-02-30')));
t('年末をまたいでも7日間', () => {
  const w = resolveWeek('2027-01-01');
  assert.strictEqual(w.from, '2026-12-25'); assert.strictEqual(w.to, '2026-12-31');
});
t('うるう年の2月末をまたいでも7日間', () => {
  const w = resolveWeek('2028-03-03');
  assert.strictEqual(w.from, '2028-02-25'); assert.strictEqual(w.to, '2028-03-02');
});

console.log('■ [回帰] RSS日付のJST変換（本物の crawler.js の関数を呼ぶ）');
t('JST 03:00 の公表は当日付', () => assert.strictEqual(C.isoFromRSSDate('Fri, 07 Aug 2026 03:00:00 +0900'), '2026-08-07'));
t('JST 08:59 の公表も当日付', () => assert.strictEqual(C.isoFromRSSDate('Fri, 07 Aug 2026 08:59:00 +0900'), '2026-08-07'));
t('UTC表記でも JST の暦日になる', () => assert.strictEqual(C.isoFromRSSDate('2026-08-06T18:00:00Z'), '2026-08-07'));
t('JST 23:59 は翌日付にならない', () => assert.strictEqual(C.isoFromRSSDate('Fri, 07 Aug 2026 23:59:00 +0900'), '2026-08-07'));

console.log('■ [回帰] 巡回本体の防御（実際に crawler.js を起動して確かめる）');
function runCrawlerWith(dataJsonContent, opts) {
  const noNet = !!(opts && opts.noNetwork);
  const base = fs.mkdtempSync(path.join(require('os').tmpdir(), 'crawltest-'));
  fs.mkdirSync(path.join(base, 'reg-monitor'));
  fs.mkdirSync(path.join(base, 'reg-monitor-site'));
  for (const f of ['crawler.js', 'enrich.js', 'package.json', 'test-netstub.js']) {
    fs.copyFileSync(path.join(__dirname, f), path.join(base, 'reg-monitor', f));
  }
  const nm = path.join(__dirname, 'node_modules');
  if (fs.existsSync(nm)) fs.cpSync(nm, path.join(base, 'reg-monitor', 'node_modules'), { recursive: true });
  const out = path.join(base, 'reg-monitor-site', 'data.json');
  fs.writeFileSync(out, dataJsonContent, 'utf8');
  let code = 0, stderr = '';
  try {
    const argv = noNet ? ['-r', './test-netstub.js', 'crawler.js'] : ['crawler.js'];
    const env = { ...process.env };
    if (noNet) env.NETSTUB = (opts && opts.netstub) || 'off';
    execFileSync(process.execPath, argv, { cwd: path.join(base, 'reg-monitor'), timeout: 120000, stdio: 'pipe', env });
  } catch (e) { code = e.status === undefined ? -1 : e.status; stderr = String(e.stderr || ''); }
  return { code, stderr, after: fs.readFileSync(out, 'utf8'), base };
}
t('data.json が壊れていたら中止し、ファイルを一切変更しない', () => {
  const broken = '{ "items": [ {"url":"https://exa';
  const r = runCrawlerWith(broken);
  assert.notStrictEqual(r.code, 0, '異常終了すること');
  assert.strictEqual(r.after, broken, 'ファイルを書き換えていないこと');
  assert.ok(/壊れています/.test(r.stderr), `中止の理由が出ること: ${r.stderr.slice(0, 200)}`);
});
t('items が配列でなければ、その理由を示して中止する', () => {
  // 以前は「異常終了したこと」しか見ていなかったため、型検査を消しても
  // 直後の store.items.filter が TypeError で落ちてテストが通った（mutation が生き残った）。
  // 診断メッセージまで確かめることで、意図した防御が働いたことを保証する。
  const bad = '{ "items": { "a": 1 } }';
  const r = runCrawlerWith(bad);
  assert.notStrictEqual(r.code, 0, '異常終了すること');
  assert.strictEqual(r.after, bad, 'ファイルを書き換えていないこと');
  assert.ok(/items が配列ではありません/.test(r.stderr), `型検査の診断が出ること: ${r.stderr.slice(0, 300)}`);
  assert.ok(!/TypeError/.test(r.stderr), `素の TypeError で落ちていないこと: ${r.stderr.slice(0, 300)}`);
});

console.log('■ [回帰] 巡回本体の残りの防御（コードの形で確認）');
// 全機関失敗・原子的な書き出し・RSS失敗時の継続は、外部ネットワークに出ないと
// 実行では再現できない。ここは形の確認にとどめる＝この3件は mutation を kill しない。
const crawlerSrc = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8');
t('全機関の取得に失敗したら data.json を一切変更せず異常終了する（実挙動）', () => {
  // 以前はソース中の文字列の前後関係しか見ていなかったため、ガードを
  // if (false && okSites === 0) に書き換えても通った。実際にネットワークを塞いで確かめる。
  const before = JSON.stringify({ generatedAt: '2026-01-01T00:00:00.000Z',
    items: [{ agency:'金融庁', title:'既存の公表物です', url:'https://www.fsa.go.jp/news/x.html', date:'2026-01-01', detectedAt:'2026-01-01T00:00:00.000Z' }],
    lawnews: { '421AC0000000059': [{ title:'資金決済法の改正について', url:'https://example.com/n' }] },
    dietbills: { '421AC0000000059': [{ title:'既存議案' }] } }, null, 2);
  const r = runCrawlerWith(before, { noNetwork: true });
  assert.notStrictEqual(r.code, 0, '異常終了すること');
  assert.strictEqual(r.after, before, 'data.json を1バイトも変更していないこと');
  assert.ok(/すべての取得に失敗/.test(r.stderr), `全滅を理由として示すこと: ${r.stderr.slice(0, 300)}`);
  assert.ok(!fs.readdirSync(path.join(r.base, 'reg-monitor-site')).some(f => f.endsWith('.tmp')),
    '一時ファイルを残していないこと');
});

t('巡回は成功したが補助データの取得が落ちた回に、lawnews / dietbills を空で上書きしない', () => {
  // 補助データは毎回まるごと置換されるため、ここが守られないと蓄積が静かに消える。
  // 全滅ガードは okSites>0 なら通過するので、「6機関は成功・補助だけ失敗」という
  // 実際に起きる組み合わせで確かめる必要がある（全遮断では書き出しまで到達しない）。
  const before = JSON.stringify({ generatedAt: '2026-01-01T00:00:00.000Z',
    items: [{ agency:'金融庁', title:'既存の公表物です', url:'https://www.fsa.go.jp/news/x.html', date:'2026-01-01', detectedAt:'2026-01-01T00:00:00.000Z' }],
    lawnews: { '421AC0000000059': [{ title:'資金決済法の改正について', url:'https://example.com/n' }] },
    dietbills: { '421AC0000000059': [{ title:'既存議案' }] } }, null, 2);
  const r = runCrawlerWith(before, { noNetwork: true, netstub: 'aux-fail' });
  const after = JSON.parse(r.after);
  assert.ok(after.items.length >= 1, '巡回自体は成功して書き出されていること');
  assert.ok(after.lawnews && after.lawnews['421AC0000000059'] && after.lawnews['421AC0000000059'].length === 1,
    'lawnews が空で上書きされています');
  assert.ok(after.dietbills && after.dietbills['421AC0000000059'] && after.dietbills['421AC0000000059'].length === 1,
    'dietbills が空で上書きされています');
});

t('取得は成功して本当に0件だった回は、前回値で塗り替えず0件を反映する', () => {
  // 「取得失敗で空」と「成功して空」を区別しないと、国会閉会で議案が全て消えた等のときに
  // 古い情報が永久に残る（再レビューで指摘された回帰）。ここは区別できていることを確かめる。
  const src = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8');
  assert.ok(/if \(res\.ok\) return res\.data;/.test(src), '取得成功時は結果をそのまま採用していません');
  assert.ok(/return \{ ok: qFail === 0, data: out \};/.test(src), 'fetchLawNews が成功/失敗を返していません');
  assert.ok(/if \(!html\) return \{ ok:false, data: out \};/.test(src), 'fetchDietBills が失敗を返していません');
  // 実挙動: 取得成功かつ0件の状況を作れないためコードの形で確認する（ネットワークスタブでは常に失敗側になる）
});
// コメントと文字列リテラルを落としたソース。形の検査をコメントに一致させないため。
// （実測: 実処理を直接上書きへ戻して旧コードをコメントで残すだけで、従来の検査は通っていた）
const crawlerCode = crawlerSrc
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .split('\n').map(l => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');

t('一時ファイルにPIDを入れ、失敗時に消す（コメントを除いた実コードで確認）', () => {
  assert.ok(/process\.pid}\.tmp/.test(crawlerCode), '一時名にPIDが入っていません');
  assert.ok(/unlinkSync\(tmp\)/.test(crawlerCode), '失敗時に一時ファイルを消していません');
  assert.ok(/fs\.renameSync\(tmp, OUT\)/.test(crawlerCode), 'rename で差し替えていません');
  // 直接上書きへ巻き戻されていないこと
  assert.ok(!/fs\.writeFileSync\(\s*OUT\s*,/.test(crawlerCode), 'OUT へ直接 writeFileSync しています（原子的でない）');
});

t('全滅ガードがコメントアウトや無効化で殺されていない（コメントを除いた実コードで確認）', () => {
  const iAbort = crawlerCode.indexOf('okSites === 0');
  const iWrite = crawlerCode.indexOf('fs.renameSync(tmp, OUT)');
  assert.ok(iAbort > 0 && iWrite > 0, '該当箇所がありません');
  assert.ok(iAbort < iWrite, '全滅判定が書き出しより後にあります');
  assert.ok(!/if\s*\(\s*false\s*&&/.test(crawlerCode), 'ガードが if (false && ...) で無効化されています');
});
t('[形のみ] RSS生成の失敗でSlack通知を落とさない', () => {
  const m = crawlerSrc.match(/try \{\s*buildFeed\(store\);[\s\S]*?\} catch/);
  assert.ok(m, 'buildFeed が try/catch に入っていません');
});

// ---- 日付パースとURLスキームの回帰（2026-09-17 の三者レビューで追加）----
const { findDate: _fd } = require('./crawler.js');
console.log('\n■ [回帰] 日付パースの正確性');
t('令和元年を2019年として読む', () => { assert.strictEqual(_fd('令和元年5月1日'), '2019-05-01'); });
t('令和N年は 2018+N', () => { assert.strictEqual(_fd('令和8年9月17日'), '2026-09-17'); });
t('平成元年・平成N年も読む', () => {
  assert.strictEqual(_fd('平成元年1月8日'), '1989-01-08');
  assert.strictEqual(_fd('平成31年4月30日'), '2019-04-30');
});
t('存在しない日付は採用しない（2月31日・13月）', () => {
  assert.strictEqual(_fd('令和8年2月31日'), null);
  assert.strictEqual(_fd('令和8年13月1日'), null);
  assert.strictEqual(_fd('2026年2月30日'), null);
});
t('うるう年は正しく判定する', () => {
  assert.strictEqual(_fd('2024年2月29日'), '2024-02-29');
  assert.strictEqual(_fd('2026年2月29日'), null);
});
t('西暦の各表記は従来どおり読める（回帰）', () => {
  assert.strictEqual(_fd('2026年9月17日'), '2026-09-17');
  assert.strictEqual(_fd('2026.9.17'), '2026-09-17');
  assert.strictEqual(_fd('2026-09-17'), '2026-09-17');
  assert.strictEqual(_fd('2026/9/17'), '2026-09-17');
  assert.strictEqual(_fd('日付なし'), null);
  assert.strictEqual(_fd(''), null);
  assert.strictEqual(_fd(null), null);
});

console.log('\n■ [回帰] URLスキームの検査');
const crawlerMod = require('./crawler.js');
t('abs が http(s) 以外を捨てる', () => {
  assert.ok(typeof crawlerMod.abs === 'function', 'abs が export されていません');
  assert.strictEqual(crawlerMod.abs('javascript:alert(1)', 'https://www.fsa.go.jp/'), null);
  assert.strictEqual(crawlerMod.abs('data:text/html,<script>1</script>', 'https://www.fsa.go.jp/'), null);
  assert.strictEqual(crawlerMod.abs('vbscript:msgbox(1)', 'https://www.fsa.go.jp/'), null);
});
t('abs は正常なURLを従来どおり返し、httpはhttpsへ上げる（回帰）', () => {
  assert.strictEqual(crawlerMod.abs('/news/x.html', 'https://www.fsa.go.jp/'), 'https://www.fsa.go.jp/news/x.html');
  assert.strictEqual(crawlerMod.abs('http://www.fsa.go.jp/a', 'https://www.fsa.go.jp/'), 'https://www.fsa.go.jp/a');
  assert.strictEqual(crawlerMod.abs('', 'https://www.fsa.go.jp/x/'), 'https://www.fsa.go.jp/x/');
});
t('parseRSS が javascript: のリンクを項目にしない', () => {
  assert.ok(typeof crawlerMod.parseRSS === 'function', 'parseRSS が export されていません');
  const xml = `<rss><channel>
    <item><title>悪意のある配信元からの項目です</title><link>javascript:alert(1)</link><pubDate>Thu, 15 Jan 2026 10:00:00 +0900</pubDate></item>
    <item><title>正常な項目です</title><link>https://www.fsa.go.jp/ok.html</link><pubDate>Thu, 15 Jan 2026 10:00:00 +0900</pubDate></item>
  </channel></rss>`;
  const items = crawlerMod.parseRSS(xml, '金融庁', 'https://www.fsa.go.jp/rss.xml');
  assert.ok(!items.some(i => /^javascript:/i.test(i.url || '')), 'javascript: が項目に入っています');
  assert.ok(items.some(i => i.url === 'https://www.fsa.go.jp/ok.html'), '正常な項目まで落としています');
});

// ---- 2026-09-17 codex の修正後 mutation testing で「テストが無い」と指摘された4件 ----
console.log('\n■ [回帰] RSS配信・表示側・週次スクリプト・ワークフロー');

t('RSSの pubDate に Invalid Date を出さない', () => {
  // new Date('不正値').toUTCString() は例外を投げず 'Invalid Date' を返すので try/catch では防げない。
  const crawlerSrcNow = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8');
  const m = crawlerSrcNow.match(/const rfc822 = [^\n]*/);
  assert.ok(m, 'rfc822 が見つかりません');
  const rfc822 = new Function('return ' + m[0].replace(/^const rfc822 = /, '').replace(/;$/, ''))();
  assert.ok(!/Invalid Date/.test(rfc822('こわれた日付')), '不正な日付で Invalid Date を返しています');
  assert.ok(!/Invalid Date/.test(rfc822(undefined)), 'undefined で Invalid Date を返しています');
  assert.ok(!/Invalid Date/.test(rfc822('')), '空文字で Invalid Date を返しています');
  assert.strictEqual(rfc822('2026-01-15T01:00:00.000Z'), new Date('2026-01-15T01:00:00.000Z').toUTCString(),
    '正常な日付の変換が変わっています（回帰）');
});

t('表示側(index.html) の safeUrl が危険なスキームを弾く', () => {
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'reg-monitor-site', 'index.html'), 'utf8');
  const m = htmlSrc.match(/function safeUrl\(u\)\{[\s\S]*?\n\}/);
  assert.ok(m, 'safeUrl が見つかりません');
  // ブラウザの location を差し替えて Node で評価する
  const safeUrl = new Function('location', m[0] + '\nreturn safeUrl;')({ href: 'https://finoject.github.io/finoject-reg-monitor/' });
  assert.strictEqual(safeUrl('javascript:alert(1)'), '#', 'javascript: を通しています');
  assert.strictEqual(safeUrl('data:text/html,<script>1</script>'), '#', 'data: を通しています');
  assert.strictEqual(safeUrl('https://www.fsa.go.jp/news/x.html'), 'https://www.fsa.go.jp/news/x.html',
    '正常なURLを壊しています（回帰）');
  assert.strictEqual(safeUrl('/a/b.html'), 'https://finoject.github.io/a/b.html', '相対URLの解決が壊れています');
  assert.strictEqual(safeUrl(null), '#', 'null が base と連結されて実在しないリンクになります');
  assert.strictEqual(safeUrl(undefined), '#');
  assert.strictEqual(safeUrl(''), '#');
  assert.strictEqual(safeUrl('   '), '#');
  assert.strictEqual(safeUrl(42), '#', '数値も弾くこと');
});

t('週次スクリプトが items の型異常を0件扱いにしない', () => {
  // 「!Array.isArray(data.items) なら throw する」ことだけを見る。
  // if の中身の書き方（!data || を足す等）は問わない。条件を強める修正でテストが落ちると、
  // 防御を厚くしたのに直したくなる圧力がかかる（2026-11-26に実際に起きた）。
  for (const f of ['weekly-brief.js', 'chaindetective-weekly.js']) {
    const src2 = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert.ok(/!Array\.isArray\(data\.items\)[^;{]{0,40}\bthrow new Error/.test(src2),
      `${f}: items が配列でないときに throw していません（0件のブリーフィングを平常どおり出してしまいます）`);
    assert.ok(!/Array\.isArray\(data\.items\)\s*\?\s*data\.items\s*:\s*\[\]/.test(src2),
      `${f}: 空配列へのフォールバックが残っています`);
  }
});

t('crawl.yml の push が3回失敗したらジョブを失敗させる', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'crawl.yml'), 'utf8');
  const i = yml.indexOf('for i in 1 2 3; do');
  assert.ok(i > 0, 'push の再試行ループがありません');
  const after = yml.slice(i, i + 1400);
  assert.ok(/3回試行してもpushできませんでした/.test(after), '3回失敗時のエラー出力がありません');
  assert.ok(/3回試行してもpushできませんでした"\n\s*exit 1/.test(after) || /できませんでした"[\s\S]{0,40}exit 1/.test(after),
    '3回失敗しても exit 1 していません（push失敗が握り潰されます）');
  // rebase 競合を受け止めているか（bash -e で無言終了しないこと）
  assert.ok(/if ! git pull --rebase/.test(after), 'rebase の失敗を受け止めていません（bash -e でステップが無言終了します）');
  assert.ok(/git rebase --abort/.test(after), 'rebase 競合時に abort していません');
  // 健全性チェックが公開後に走ること
  assert.ok(/if: always\(\)/.test(yml) && yml.indexOf('deploy-pages') < yml.indexOf('巡回の健全性チェック'),
    '健全性チェックが Pages 公開の後に置かれていません');
});


// 2026-10-02 追加。金融庁が /news/index.html から一覧を外し rN_news_menu.html へ移した件
// （parseFSA が0件になり crawl が18回連続で失敗した）の回帰。
console.log('■ [回帰] 金融庁の年度別メニュー（rN_news_menu.html）の発見');
const FSA_BASE = 'https://www.fsa.go.jp/news/index.html';
t('index から rN を全部拾い N の大きい順に返す', () => {
  const m = C.discoverFsaMenus(
    '<a href="/news/r1_news_menu.html">a</a><a href="/news/r8_news_menu.html">b</a><a href="/news/r7_news_menu.html">c</a>',
    FSA_BASE);
  assert.deepStrictEqual(m.map(x => x.n), [8, 7, 1]);
});
t('N は数値で比較する（文字列比較だと r10 より r8 が先に来る）', () => {
  const m = C.discoverFsaMenus('<a href="/news/r8_news_menu.html">a</a><a href="/news/r10_news_menu.html">b</a>', FSA_BASE);
  assert.strictEqual(m[0].n, 10, 'r10 が最新として選ばれていません（2027年7月以降に効きます）');
});
t('同じメニューが複数回出ても1本に畳む', () => {
  const m = C.discoverFsaMenus('<a href="/news/r8_news_menu.html">a</a><a href="/news/r8_news_menu.html">b</a>', FSA_BASE);
  assert.strictEqual(m.length, 1);
});
t('相対パスを絶対URLに解決する', () => {
  const m = C.discoverFsaMenus('<a href="/news/r8_news_menu.html">a</a>', FSA_BASE);
  assert.strictEqual(m[0].url, 'https://www.fsa.go.jp/news/r8_news_menu.html');
});
t('href の引用符の書き方に依存しない（DOMから読む）', () => {
  assert.strictEqual(C.discoverFsaMenus("<a href='/news/r8_news_menu.html'>a</a>", FSA_BASE).length, 1, "href='...' を取りこぼします");
  assert.strictEqual(C.discoverFsaMenus('<a href=/news/r7_news_menu.html>a</a>', FSA_BASE).length, 1, '引用符なしの href を取りこぼします');
});
t('同ディレクトリ相対の表記でも拾う（/news/ を必須にしない）', () => {
  assert.strictEqual(C.discoverFsaMenus('<a href="r9_news_menu.html">a</a>', FSA_BASE).length, 1, 'r9_news_menu.html を取りこぼします');
  assert.strictEqual(C.discoverFsaMenus('<a href="./r9_news_menu.html">a</a>', FSA_BASE).length, 1, './r9_news_menu.html を取りこぼします');
});
t('href 以外の属性に書かれたメニュー風の文字列は拾わない', () => {
  assert.strictEqual(C.discoverFsaMenus('<a class="x" data-u="/news/r9_news_menu.html">x</a>', FSA_BASE).length, 0);
});
t('記事リンクしか無いページでは0本を返す（index直接解析へ落とすため）', () => {
  assert.strictEqual(C.discoverFsaMenus('<a href="/news/r8/sonota/20261001/20261001.html">x</a>', FSA_BASE).length, 0);
});

console.log('■ [回帰] 金融庁ソースの「取得失敗」と「0件成功」の区別が殺されていない');
t('年度メニューが全本落ちたら throw する（コメントを除いた実コードで確認）', () => {
  const src = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(/menuFail === menus\.length\) throw/.test(src),
    '全年度失敗時の throw がありません（取得失敗が「0件成功」に化けます）');
  assert.ok(/discoverFsaMenus\(hub, s\.url\)/.test(src),
    'crawlSite が年度メニューを発見していません（index 直読みに戻っています）');
});
t('[互換] 年度メニューが見つからない場合は従来どおり index を解析する', () => {
  const src = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(/if \(!menus\.length\)\{[\s\S]{0,400}parseFSA\(hub, s\.url\)/.test(src),
    'メニュー未検出時の index フォールバックが消えています');
});
t('[互換] 行に公表日が無ければ従来どおりURLの8桁日付から日付を取る', () => {
  const it = C.parseFSA('<a href="/news/r8/sonota/20261001/20261001.html">特定社会基盤事業者の指定について</a>', FSA_BASE);
  assert.strictEqual(it.length, 1);
  assert.strictEqual(it[0].date, '2026-10-01');
  assert.strictEqual(it[0].agency, '金融庁');
});
// 2026-12-01: 12月1日の画面に「2026年12月4日」の審議会項目が最新として並んだ（三根さん指摘）。
// 審議会等のURLは開催日で付番されるため、URLの8桁を公表日として使うと未来日になる。
t('★審議会は一覧の行の公表日を使う（URLの8桁＝開催日を公表日にしない）', () => {
  const html = '<li class="news-item"><p class="news-date">令和８年11月27日</p>'
    + '<p class="news-title"><a href="/news/r8/singi/20261204.html">金融審議会ワーキング・グループ（第４回）の開催の公表</a></p></li>';
  const it = C.parseFSA(html, FSA_BASE);
  assert.strictEqual(it.length, 1);
  assert.strictEqual(it[0].date, '2026-11-27', 'URLの8桁(12/04=開催日)を公表日にしています');
  assert.strictEqual(it[0].dateSrc, 'row');
});
t('★行の公表日が取れず、URLの8桁が未来のときは巡回日に丸める', () => {
  const y = new Date().getFullYear() + 1;
  const it = C.parseFSA(`<a href="/news/r8/singi/${y}1204.html">将来の会合の開催の公表</a>`, FSA_BASE);
  assert.strictEqual(it.length, 1);
  assert.strictEqual(it[0].date, C.ymdJst(new Date()), '未来日がそのまま公表日になっています');
  // 丸めた日付は巡回のたびに進む。'url-clamped' で区別し、再浮上（更新扱い）の対象から外す
  assert.strictEqual(it[0].dateSrc, 'url-clamped');
});
t('★行の公表日が無い未来日の項目を、取りこぼさない（丸めて残す）', () => {
  const y = new Date().getFullYear() + 1;
  const it = C.parseFSA(`<a href="/news/r8/singi/${y}1204.html">将来の会合の開催の公表</a>`, FSA_BASE);
  assert.strictEqual(it.length, 1, '未来日の項目が落ちています（開催予告が丸ごと消えます）');
});
t('★URLの8桁が非実在日なら採らない（20260231）', () => {
  assert.strictEqual(C.parseFSA('<a href="/news/r8/x/20260231.html">存在しない日付のページ</a>', FSA_BASE).length, 0);
});
t('★巡回日に丸めた項目は「更新」として再浮上させない（コメントを除いた実コードで確認）', () => {
  const src = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(/it\.dateSrc !== 'url-clamped' && \(!prev\.date \|\| it\.date > prev\.date\)/.test(src),
    '丸めた日付が毎日前に進み、同じ項目が毎日「更新」として再浮上します');
});
t('★蓄積済みの誤った未来日を、行の公表日で下方修正する（コメントを除いた実コードで確認）', () => {
  const src = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(/it\.dateSrc === 'row'[\s\S]{0,200}it\.date < prev\.date[\s\S]{0,200}prev\.date = it\.date/.test(src),
    '下方修正の分岐がありません（once誤った日付が入ると直らなくなります）');
  assert.ok(/delete rec\.dateSrc/.test(src), 'dateSrc が data.json に混入します');
});

// ===== 海外の巡回（2026-11-27 追加） =====
console.log('■ [回帰] Watch には日本以外の国の情報を入れない（2026-12-01 三根さん指示）');
t('SITES の全件に region が書いてある（japan か overseas）', () => {
  const bad = C.SITES.filter(s => s.region !== 'japan' && s.region !== 'overseas').map(s => s.key || s.name);
  assert.strictEqual(bad.length, 0, 'region を書いていない巡回先があります: ' + bad.join('、'));
});
t('[形の確認] 巡回対象は「japan と書いてあるものを採る」形のままである', () => {
  // 実行では「除外する形」との差が出ない（今は全件に region があるため）。
  // 差が出るのは region を書き落とした巡回先が足されたときだけなので、ここは形で守る。
  const src = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8');
  // 2026-12-06 に weeklyOnly（週次レポートの候補出し専用）が入った。
  // 「japan を採る」形は保ったまま、weeklyOnly だけを落とす形であることを確かめる。
  assert.ok(/const WATCH_SITES = SITES\.filter\(s => s\.region === 'japan' && !s\.weeklyOnly\);/.test(src),
    'WATCH_SITES が「japan を採り weeklyOnly を落とす」形ではありません');
  assert.ok(/region が書かれていません/.test(src), 'region 未記入を止める検査が消えています');
});
t('WATCH_SITES は japan と書いてあるものだけを採る（除外ではなく採用）', () => {
  // region を書き落とした巡回先が Watch に紛れ込まないこと＝「採る」実装であることの確認。
  const fake = { key:'zz-test', name:'テスト機関', type:'html', url:'https://example.invalid/' };
  const picked = [...C.SITES, fake].filter(s => s.region === 'japan').map(s => s.key);
  assert.ok(!picked.includes('zz-test'), 'region 未記入の巡回先が Watch に入っています');
});
t('WATCH_SITES に region:overseas が1件も入っていない', () => {
  const bad = C.WATCH_SITES.filter(s => s.region === 'overseas').map(s => s.name);
  assert.strictEqual(bad.length, 0, '海外の機関が巡回対象に残っています: ' + bad.join('、'));
});
t('WATCH_SITES は SITES の国内ぶん（週次専用を除く）と一致する（国内を1つも落としていない）', () => {
  const watchable = C.SITES.filter(s => s.region === 'japan' && !s.weeklyOnly).map(s => s.key);
  assert.deepStrictEqual(C.WATCH_SITES.map(s => s.key), watchable);
  assert.ok(watchable.length >= 7, '国内の巡回先が減っています（' + watchable.length + '件）');
});
t('weeklyOnly の国内機関は Watch に出さないが、SITES からは消えていない', () => {
  // 2026-12-06 に情報セキュリティ・金融犯罪の機関を週次レポートの候補出し専用として足した。
  // Watch（data.json・feed.xml）には出さない＝ここが崩れると Watch に無関係な記事が流れ込む。
  const weeklyOnlyJp = C.SITES.filter(s => s.region === 'japan' && s.weeklyOnly).map(s => s.key);
  assert.ok(weeklyOnlyJp.length > 0, '週次専用の国内機関が1件も無くなっています');
  const inWatch = C.WATCH_SITES.map(s => s.key).filter(k => weeklyOnlyJp.includes(k));
  assert.deepStrictEqual(inWatch, [], '週次専用の機関が巡回対象に入っています: ' + inWatch.join('、'));
});
t('SITES には海外を残す（週次レポートの候補出しが使うため）', () => {
  const names = C.SITES.filter(s => s.region === 'overseas').map(s => s.name);
  assert.ok(names.includes('香港金融管理局（HKMA）'), '週次レポート用の海外の巡回先が消えています');
  assert.ok(names.includes('米国連邦官報'), '週次レポート用の海外の巡回先が消えています');
});
t('isOverseasItem は region で落とす', () => {
  assert.strictEqual(C.isOverseasItem({ agency:'香港金融管理局（HKMA）', region:'overseas' }), true);
  assert.strictEqual(C.isOverseasItem({ agency:'金融庁' }), false);
});
t('isOverseasItem は region が無い古い記録も機関名で落とす', () => {
  assert.strictEqual(C.isOverseasItem({ agency:'米国連邦官報' }), true);
  assert.strictEqual(C.isOverseasItem({ agency:'韓国 金融委員会（FSC）' }), true);
});
t('公開中の data.json に海外の項目が残っていない', () => {
  const f = path.join(__dirname, '..', 'reg-monitor-site', 'data.json');
  if (!fs.existsSync(f)) return;                       // 初回は data.json が無い
  const store = JSON.parse(fs.readFileSync(f, 'utf8'));
  const bad = store.items.filter(C.isOverseasItem);
  assert.strictEqual(bad.length, 0, '海外の項目が ' + bad.length + '件 残っています（例: ' + (bad[0] && bad[0].agency) + '）');
  const srcBad = (store.sources || []).filter(x => C.SITES.some(s => s.region === 'overseas' && s.name === x.name));
  assert.strictEqual(srcBad.length, 0, '出典一覧に海外が残っています');
});

console.log('■ [回帰] 関連ニュースに、その法令と関係のない記事を入れない（2026-12-01）');
// 実際に出ていた題名。左が見出し、右がその法令に割り当てている検索語。
[
  ['パワハラ、不倫', '会社法 改正'],
  ['「胸を触られ、ホテルに誘われた」就活生につけ込む悪質セクハラ', '会社法 改正'],
  ['丸井グループ人事部長が語る、「赤字2回」からの文化変革（前編）', '貸金業法'],
  ['「元アイドルという職業への偏見」“共産党の論客”が今井絵理子議員へのバッシングに苦言', '貸金業法'],
  ['『ドラえもん』ひみつ道具「フエール銀行」に1万円を預けたら1日でいくら？ 高校数学から学ぶ「お金が増える・減る仕組み」', '貸金業法'],
  ['義父母に500万円の借金があり、夫は援助したいと言っています。自分たちの生活や老後資金も心配ですが、義実家の借金はどこまで援助すべきでしょうか？', '貸金業法'],
  ['実家を片付けていたら、昔もらった未使用の「商品券」が何枚も出てきました。何十年も前のものでも、額面どおり使えるのでしょうか？', '前払式支払手段'],
  ['久しぶりに電子マネーを使おうとしたら、残高「2万円」が有効期限切れで使えなくなっていました', '前払式支払手段'],
  ['今週のWeb3ニュースをおさらい！【毎週土曜日はNADAクイズ_Vol.3】', '銀行法 改正'],
  ['北陸の小さな「無料の鉄道連絡船」先行き不透明!? “電車～船～巨大橋”乗り継ぎ 楽しむなら今のうちか ウクライナに侵攻したロシアへの経済制裁の一環として日本政府は2023年8月、外国為替及び外国貿易法（外為法）に基づいて中古車を含む乗用車の輸出規制', '外為法 制裁'],
  ['もし日本政府が「JT株」をすべて売却したら？──「約4兆円」が持つ意味を考える', '会社法 改正'],
  ['「なんで鍋食べとんですか！ビールまで飲んで！」真冬の夜9時、1,700円を回収するために震えていたノンバンク社員が〈大家〉になって気づいたこと【現役大家CFPが語る実話】', '貸金業法'],
  ['東京海上など損保が上方修正、JTは想定内も下方修正＆減配/日経平均急落【今日の注目株＆日本株市場見通し】', '金融商品取引法'],
].forEach(([title, q]) => t('関係なし: ' + title.slice(0, 16), () => {
  assert.ok(E.isNewsNoise(title) || !E.isTopicalNews(q, title),
    'この記事はその法令の話ではないので落とすべきです');
}));

console.log('■ [回帰] 関連ニュースの、その法令の話は残す');
[
  ['金融庁、暗号資産交換業者の「販売所」誘導を懸念', '暗号資産 規制'],
  ['ステーブルコインとトークン化預金──3メガ銀は「両にらみ」、2大証券は実需を見極め', 'ステーブルコイン'],
  ['【独自】地銀出資先に減税優遇措置を検討 中小企業の再生後押し、金融庁', '銀行法 改正'],
  ['ゲノム・医療・金融３分野の個人情報流出を保護、違反した事業者に罰則', '個人情報保護法'],
  ['アクティビストの排除？ 法務省が進める株主提案権の要件見直しが「改悪」となる理由', '会社法 改正'],
  ['1,000万件超の漏洩が相次ぐ今、CICの開示手数料500円を企業負担にすべき理由', '貸金業法'],
  ['ハイブリッド中古車など73台をロシアに不正輸出', '外為法 制裁'],
  ['免許証をスマホでパシャッ！の本人確認、銀行やPayPayがやめるワケ', 'マネーロンダリング 金融庁'],
  ['サイバー犯罪に手を染めた少年に立ち直り支援 千葉県警、対象3人目 支援を受けたのは、専門学校に通う少年（19）。暗号資産の交換を無登録で行ったとして、資金決済法違反の疑いで県警の捜査を受けている', '資金決済法'],
  ['日産元役員の有罪確定へ ゴーン元会長報酬隠し 起訴内容の大半無罪・最高裁 日産自動車元会長カルロス・ゴーン被告（72）の報酬隠しに関与したとして、金融商品取引法違反罪に問われた', '金融商品取引法'],
].forEach(([title, q]) => t('その法令の話: ' + title.slice(0, 16), () => {
  assert.ok(!E.isNewsNoise(title), 'ノイズ判定で落ちています');
  assert.ok(E.isTopicalNews(q, title), 'その法令の話なので残すべきです');
}));

t('検索語に表が無いときは落とさない（表の付け忘れで全部消えないこと）', () => {
  assert.strictEqual(E.isTopicalNews('知らない検索語', 'なんらかの見出し'), true);
  assert.strictEqual(E.isTopicalNews(undefined, 'なんらかの見出し'), true);
});
t('NEWS_QUERY に出てくる検索語には、すべて話題の表がある', () => {
  const missing = [...new Set(Object.values(E.NEWS_QUERY))].filter(q => !E.NEWS_TOPIC[q]);
  assert.strictEqual(missing.length, 0, '話題の表が無い検索語: ' + missing.join('、'));
});

console.log('■ [回帰] 巡回を実際に走らせて、日本以外の国が data.json に残らないことを確かめる');
t('海外入りの data.json を入力にして巡回すると、items・sources・lawnews から海外が消える（実挙動）', () => {
  // 配列の中身を見るだけのテストでは、main() が WATCH_SITES を使わずに SITES へ戻されても気づけない。
  // 本物の main() を走らせて、出来上がった data.json を見る。
  const before = JSON.stringify({
    generatedAt: '2026-01-01T00:00:00.000Z',
    items: [
      { agency:'金融庁', title:'既存の公表物です', url:'https://www.fsa.go.jp/news/old.html', date:'2026-01-01', detectedAt:'2026-01-01T00:00:00.000Z' },
      { agency:'香港金融管理局（HKMA）', region:'overseas', title:'HKMA press release', url:'https://www.hkma.gov.hk/eng/x/', date:'2026-01-01', detectedAt:'2026-01-01T00:00:00.000Z' },
      { agency:'米国連邦官報', region:'overseas', title:'SEC proposed rule', url:'https://www.federalregister.gov/d/x', date:'2026-01-01', detectedAt:'2026-01-01T00:00:00.000Z' },
      { agency:'韓国 金融委員会（FSC）', title:'region を書いていない古い海外の記録', url:'https://www.fsc.go.kr/eng/x', date:'2026-01-01', detectedAt:'2026-01-01T00:00:00.000Z' },
    ],
    sources: [{ name:'金融庁', url:'https://www.fsa.go.jp/news/index.html' }, { name:'香港金融管理局（HKMA）', url:'https://www.hkma.gov.hk/' }],
    lawnews: { '421AC0000000059': [
      { title:'金融庁、暗号資産「販売所」への誘導を問題提起', url:'https://example.com/jp' },
      { title:'米SEC、投資顧問・ファンド向け暗号資産保管の規則案公表', url:'https://example.com/us' },
      { title:'【時論】市場経済の原則から外れる韓国金融委員会の政策', url:'https://example.com/kr' },
    ] },
    dietbills: { '421AC0000000059': [{ title:'既存議案' }] },
  }, null, 2);
  const r = runCrawlerWith(before, { noNetwork: true, netstub: 'aux-fail' });
  assert.strictEqual(r.code, 0, `正常終了すること: ${r.stderr.slice(0, 300)}`);
  const after = JSON.parse(r.after);

  const ovItems = after.items.filter(C.isOverseasItem);
  assert.strictEqual(ovItems.length, 0, '海外の項目が残っています: ' + ovItems.map(x=>x.agency).join('、'));
  assert.ok(after.items.some(x => x.url === 'https://www.fsa.go.jp/news/old.html'), '国内の既存項目まで落としています');

  const ovSrc = after.sources.filter(x => C.SITES.some(s => s.region === 'overseas' && s.name === x.name));
  assert.strictEqual(ovSrc.length, 0, '出典一覧に海外が残っています');
  assert.strictEqual(after.sources.length, C.WATCH_SITES.length, '出典の数が巡回先の数と合いません');

  const news = after.lawnews['421AC0000000059'] || [];
  const ovNews = news.filter(n => E.isForeignNews(n.title));
  assert.strictEqual(ovNews.length, 0, '他国の関連ニュースが残っています: ' + ovNews.map(n=>n.title).join(' / '));
  assert.ok(news.some(n => /販売所/.test(n.title)), '国内の関連ニュースまで落としています');
});

console.log('■ [回帰] 関連ニュースにも日本以外の国の話を入れない（2026-12-01）');
[
  '【時論】市場経済の原則から外れる韓国金融委員会の政策',
  '中国が越境賭博の取り締まり強化、資本流出抑制-最長3年の出国制限も',
  '米FinCENとFRB、暗号資産含む国際送金のトラベルルール基準額引き下げ案を撤回',
  '米SEC、投資顧問・ファンド向け暗号資産保管の規則案公表。セルフカストディを条件付き容認へ',
  '米財務省、暗号資産取引所MEXCの米金融システム利用を遮断へ',
  '仏上院、2027年予算案の第1部を可決。暗号資産事業者らへの罰金案を5倍に',
  '豪ASIC、暗号資産事業者向け新規制の指針案を公表。2027年4月施行へ',
  'スウェーデン中銀、デジタルクローナの法整備に向けた調査を議会に提起',
  '韓国の郵便局、書留利用者73万人超の個人情報流出',
  'バイナンス、ブータンで原則承認を取得。アジア事業拠点の設立へ',
  'バイナンスペイ・DKバンク・テザー、ブータンでUSDT決済拡大へ覚書締結',
].forEach(title => t('落とす: ' + title.slice(0, 18), () => {
  assert.strictEqual(E.isForeignNews(title), true);
}));
console.log('■ [回帰] 外国名が出てくるだけの日本の記事は落とさない');
[
  '日本、ロシアに自動車を違法輸出した韓国籍の男性を逮捕',
  'ロシアへの自動車不正輸出事件で韓国籍の男を追送致 さらに79台（約2.1億円分）輸出した疑い（島根）',
  '【独自】デジタル庁、ステーブルコインで給付金を検討──シンガポールなど海外事例を調査',
  'メタマスク、ステーブルコイン決済カードを日本で提供開始。マスターカード加盟店でmUSD利用可能に',
  'バイナンス幹部、日本は世界的なデジタル資産拠点になり得ると評価',
  '都心タワマン下落で中国人投資家が悲鳴',
  '金融庁、暗号資産「販売所」への誘導を問題提起。JVCEAに利用者保護強化求める',
  'ハイブリッド中古車など73台をロシアに不正輸出',
  '中古車をロシアに不正に輸出',
  '1:36ウクライナ侵攻で制裁措置のロシアへ中古車を不正輸出 韓国籍の男を起訴「韓国に運ぶ」と申告（島根）',
].forEach(title => t('残す: ' + title.slice(0, 18), () => {
  assert.strictEqual(E.isForeignNews(title), false);
}));
t('isForeignNews は空・未定義で落ちない', () => {
  assert.strictEqual(E.isForeignNews(''), false);
  assert.strictEqual(E.isForeignNews(undefined), false);
  assert.strictEqual(E.isForeignNews(null), false);
});
t('公開中の data.json の関連ニュースに他国当局の記事が残っていない', () => {
  const f = path.join(__dirname, '..', 'reg-monitor-site', 'data.json');
  if (!fs.existsSync(f)) return;
  const store = JSON.parse(fs.readFileSync(f, 'utf8'));
  const bad = [];
  for (const arr of Object.values(store.lawnews || {})) {
    for (const n of (arr || [])) if (E.isForeignNews(n && n.title)) bad.push(n.title);
  }
  assert.strictEqual(bad.length, 0, '他国の記事が残っています: ' + [...new Set(bad)].slice(0, 3).join(' / '));
});

console.log('■ [回帰] 海外の日付の読み方');
t('英語の月名を読む（略形・完全形・ピリオド付き）', () => {
  assert.strictEqual(C.findDate('26 Nov 2026'), '2026-11-26');
  assert.strictEqual(C.findDate('26 November 2026'), '2026-11-26');
  assert.strictEqual(C.findDate('Nov 26, 2026'), '2026-11-26');
  assert.strictEqual(C.findDate('November 26, 2026'), '2026-11-26');
  assert.strictEqual(C.findDate('Nov. 3, 2026'), '2026-11-03');
  assert.strictEqual(C.findDate('Sept 5 2026'), '2026-09-05');
});
t('★月名で始まる英単語を日付と読まない（Decision が dec に当たっていた）', () => {
  for (const x of ['Decision 5 2026', 'Declaration 12 2026', 'Market 10 2026',
                   '10 market 2026', '12 separate 2026', 'A12 jan 2026'])
    assert.strictEqual(C.findDate(x), null, `${x} を日付と誤読しています`);
});
t('★日/月/年は、指定した機関だけ読む（米国式との取り違えを防ぐ）', () => {
  assert.strictEqual(C.findDate('18/11/2026'), null);
  assert.strictEqual(C.findDate('18/11/2026', { dmy: true }), '2026-11-18');
});
t('★西暦の末尾に境界がある（IDの先頭を日付と読まない）', () => {
  assert.strictEqual(C.findDate('2026-11-250'), null);
  assert.strictEqual(C.findDate('2026-11-25'), '2026-11-25');
});
t('元号0年と文字列以外を弾く', () => {
  assert.strictEqual(C.findDate('令和0年1月1日'), null);
  assert.strictEqual(C.findDate('平成0年1月1日'), null);
  assert.strictEqual(C.findDate(20261126), null);
});
t('★海外のRSSはJSTに直さない（現地の日付より1日進む）', () => {
  const s = 'Thu, 26 Nov 2026 16:00:03 +0000';
  assert.strictEqual(C.isoFromRSSDate(s), '2026-11-27', '国内はJSTのまま');
  assert.strictEqual(C.isoFromRSSDate(s, true), '2026-11-26', '海外はUTCで読む');
});

console.log('■ [回帰] 一覧の入れ物・表題・日付の開始階層');
t('★日付はhrefから読まない（画面に出る文字だけを見る）', () => {
  const h = '<ul><li>25 Nov 2026</li><li><a href="/press-releases/2026/11/20261125-3/">Launch of CMU Digital Asset Platform</a></li></ul>';
  const it = C.parseHTML(h, 'X', 'https://example.com/', { dateStart: 2 });
  assert.strictEqual(it.length, 1);
  assert.strictEqual(it[0].date, '2026-11-25', 'URLの中の数字を日付と読んでいます');
});
t('★listSelector が見つからないときは0件を返す（全体へ落ちない）', () => {
  const h = '<nav><a href="/a">ナビゲーションの項目です</a></nav><div>2026-11-25</div>';
  assert.strictEqual(C.parseHTML(h, 'X', 'https://example.com/', { listSelector: '.no-such' }).length, 0,
    '入れ物が無いのに全体を解析しています（ナビを拾い、0件警告が出なくなります）');
});
t('titleSelector でリンクの中の表題だけを取る', () => {
  const h = '<ul class="board-list"><li><span>Nov 24, 2026</span><a href="/x"><dl><dt>表題はこちらです</dt><dd>' + '本文'.repeat(50) + '</dd></dl></a></li></ul>';
  const it = C.parseHTML(h, 'X', 'https://example.com/', { listSelector: 'ul.board-list', titleSelector: 'dt' });
  assert.strictEqual(it.length, 1);
  assert.strictEqual(it[0].title, '表題はこちらです');
});
t('海外の機関が巡回先に入っている', () => {
  const names = C.SITES.map(x => x.name);
  for (const n of ['韓国 金融委員会（FSC）', '香港金融管理局（HKMA）', '欧州銀行監督機構（EBA）',
                   '欧州証券市場監督機構（ESMA）', '台湾 金融監督管理委員会', '中国人民銀行',
                   '中国証券監督管理委員会（CSRC）'])
    assert.ok(names.includes(n), `${n} が巡回先にありません`);
  for (const s of C.SITES.filter(x => /韓国|香港|欧州|台湾|中国|米国/.test(x.name)))
    assert.strictEqual(s.region, 'overseas', `${s.name} に region:'overseas' がありません`);
});
t('★新しい機関の初回は通知しない（コメントを除いた実コードで確認）', () => {
  const src = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(/const siteIsNew = !\(prevBySite\[s\.name\] > 0\);/.test(src), 'baseline の判定が消えています');
  assert.ok(/if \(!siteIsNew\) addedItems\.push\(rec\);/.test(src), '初回の通知抑止が消えています');
});


// ★一覧の入れ物より上の日付を拾わない（見出しの日付を全件に付ける事故）
t('一覧の外の日付を拾わない', () => {
  const h = '<header>2026-11-26</header><ul class="news"><li><a href="/a/">これは十分に長い表題です</a></li></ul>';
  assert.strictEqual(C.parseHTML(h, 't', 'https://x.test/', {listSelector:'.news'}).length, 0);
});

// ★要素の文字を区切り無しでつなぐと日付を落とす
t('要素の間に区切りが無くても日付を読む', () => {
  const h = '<ul class="news"><li><span>2026-11-25</span><a href="/b/">2027年規制見直しに関する十分長い表題</a></li></ul>';
  const r = C.parseHTML(h, 't', 'https://x.test/', {listSelector:'.news'});
  assert.strictEqual(r.length, 1); assert.strictEqual(r[0].date, '2026-11-25');
});

// ★script の中の文字列を日付と読まない
t('scriptの中の日付を読まない', () => {
  const h = '<ul class="news"><li><script>var d="2026-11-25";</scr' + 'ipt><a href="/c/">十分に長い表題がここにあります</a></li></ul>';
  assert.strictEqual(C.parseHTML(h, 't', 'https://x.test/', {listSelector:'.news'}).length, 0);
});

// ★西暦の先頭にも数字の境界がある
t('西暦の先頭に数字が付いていたら読まない', () => {
  assert.strictEqual(C.findDate('12026-11-25'), null);
  assert.strictEqual(C.findDate('2026-11-25'), '2026-11-25');
});

// ★公表日が未来になることはない。本文の施行日・開始日を公表日と取り違えない
t('未来の日付は公表日として採らない', () => {
  assert.strictEqual(C.findDate('One year to go for T+1 settlement 11 October 2027'), null);
  // 時差で翌日付になる機関があるので、2日だけは通す
  const soon = new Date(Date.now() + 86400000);
  const ymd = soon.getUTCFullYear() + '-' + String(soon.getUTCMonth()+1).padStart(2,'0') + '-' + String(soon.getUTCDate()).padStart(2,'0');
  assert.strictEqual(C.findDate(ymd), ymd);
});

// ★ある書き方で弾かれたら、次の書き方を試す（最初の一致で打ち切らない）
t('未来日で弾かれたら別の書き方を試す', () => {
  // 西暦の書き方（先に試す）が未来日で弾かれ、英語の月名（後から試す）が採られること
  assert.strictEqual(C.findDate('T+1 starts 2027-10-11, published 18 November 2026'), '2026-11-18');
});

// ============================================================================
// ★[回帰] 単一ソースが0件のとき、間隔をあけて引き直す（2026-12-01 追加）
//
// 背景：日本公認会計士協会が GitHub Actions のランナーからだけ0件になり、crawl.yml の
//       ステップ11が連続failureになった（2026-11-29〜12-01）。母艦からは同じ時間帯に35件
//       取れ、連続failureの途中でランナーからも35件返る回が2回あった＝間欠的な応答不良。
//       get() は fetch 失敗時に curl へ落ちて本文を返すため例外にならず、遮断ページを掴むと
//       「正常・新着なし」に化ける。そこで「0件なら引き直す」をcrawlSiteに入れた。
//
// ソース文字列の検査ではなく、実際にHTTPサーバを立てて crawlSite を走らせて確かめる
// （源文字列へのregexp検査は、分岐が無効化されていても通ってしまう）。
// ============================================================================
const http = require('http');

function serverThatFailsFirst(nFail) {
  // nFail 回目までは項目の無いページ、その次から項目のあるページを返す
  let hits = 0;
  const body = '<html><body><div><a href="/news/x1.html">これは十分な長さの見出しです</a>'
             + '<span>2026年11月28日</span></div></body></html>';
  const srv = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(hits <= nFail ? '<html><body></body></html>' : body);
  });
  return { srv, hits: () => hits };
}

function serverRss(nFail, noDate) {
  // nFail 回目までは項目の無いRSS、その次から項目のあるRSSを返す。
  // noDate のときは pubDate を書かない＝日付が読めない項目だけが返る。
  let hits = 0;
  const item = '<item><title>これは十分な長さの見出しです</title>'
             + '<link>https://example.test/news/1</link>'
             + (noDate ? '' : '<pubDate>Fri, 28 Nov 2026 09:00:00 +0900</pubDate>')
             + '</item>';
  const rss = n => `<?xml version="1.0"?><rss><channel>${n}</channel></rss>`;
  const srv = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
    res.end(hits <= nFail ? rss('') : rss(item));
  });
  return { srv, hits: () => hits };
}

async function withServerRss(nFail, fn, noDate) {
  return withAny(serverRss(nFail, !!noDate), fn);
}

async function withAny({ srv, hits }, fn) {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try { return await fn(`http://127.0.0.1:${port}/`, hits); }
  finally { await new Promise(r => srv.close(r)); }
}

async function withServer(nFail, fn) {
  const { srv, hits } = serverThatFailsFirst(nFail);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try { return await fn(`http://127.0.0.1:${port}/`, hits); }
  finally { await new Promise(r => srv.close(r)); }
}

async function asyncTests() {
  // テスト中は待ち時間を詰める（配列の中身を差し替える＝exportされた参照をそのまま使う）。
  // 例外で途中終了しても必ず戻すため try/finally で囲う（戻し漏れると後続テストの計測が狂う）。
  const saved = C.RETRY_WAITS_MS.slice();
  const WAIT = 40;                       // 1回あたりの待ち。2回待つので合計80ms以上かかるはず
  C.RETRY_WAITS_MS.splice(0, C.RETRY_WAITS_MS.length, WAIT, WAIT);

  try {
    console.log('\n■ [回帰] 0件のときだけ引き直す');

    // ★間隔をあけていることまで測る。これが無いと crawler.js の `await sleep(wait)` を
    //   丸ごと消しても全部OKになり、「間欠障害だから間隔をあける」という要件を守れない。
    await withServer(2, async (url, hits) => {
      const t0 = Date.now();
      const r = await C.crawlSite({ key: 't', name: 'テスト機関', type: 'html', url });
      const elapsed = Date.now() - t0;
      try {
        assert.ok(r.items.length > 0, '3回目で取れた項目が返っていません');
        assert.strictEqual(hits(), 3, `引いた回数が3回ではありません（${hits()}回）`);
        assert.ok(/3回目の取得で/.test(r.note), `何回目で取れたかが note に出ていません（note="${r.note}"）`);
        // setTimeout は丸めで指定より数ms早く発火することがあるので、2回分ちょうどでは境界が揺れる。
        // sleep を消すと経過は数msになるため、1.5回分でも mutation は確実に落とせる。
        assert.ok(elapsed >= WAIT * 1.5, `引き直しの間隔が空いていません（${elapsed}ms < ${WAIT*1.5}ms）`);
        pass++; console.log('  OK   2回0件→3回目で取れたら、間隔をあけて引き直し note に回数を残す');
      } catch (e) { fail++; console.log(`  FAIL 2回0件→3回目で取れる\n         ${e.message}`); }
    });

    // ★2回目で取れる場合。`if (attempt > 1)` を `if (attempt === 3)` に弱めると落ちる
    await withServer(1, async (url, hits) => {
      const r = await C.crawlSite({ key: 't', name: 'テスト機関', type: 'html', url });
      try {
        assert.strictEqual(hits(), 2, `引いた回数が2回ではありません（${hits()}回）`);
        assert.ok(/2回目の取得で/.test(r.note), `2回目で取れたことが note に出ていません（note="${r.note}"）`);
        pass++; console.log('  OK   2回目で取れたら、そこで止めて note に「2回目」と残す');
      } catch (e) { fail++; console.log(`  FAIL 2回目で取れたら止める\n         ${e.message}`); }
    });

    await withServer(0, async (url, hits) => {
      const r = await C.crawlSite({ key: 't', name: 'テスト機関', type: 'html', url });
      try {
        assert.ok(r.items.length > 0, '1回目で取れるはずの項目がありません');
        assert.strictEqual(hits(), 1, `0件でないのに引き直しています（${hits()}回）`);
        assert.strictEqual(r.note, '', `通常時に note が付いています（note="${r.note}"）`);
        pass++; console.log('  OK   1回目で取れたら引き直さない・noteを汚さない');
      } catch (e) { fail++; console.log(`  FAIL 1回目で取れたら引き直さない\n         ${e.message}`); }
    });

    await withServer(99, async (url, hits) => {
      const r = await C.crawlSite({ key: 't', name: 'テスト機関', type: 'html', url });
      try {
        assert.strictEqual(r.ok, true, '0件は失敗ではなく ok:true で返す（従来どおり）');
        assert.strictEqual(r.items.length, 0, '0件のはずです');
        assert.strictEqual(hits(), 3, `打ち切り回数が3回ではありません（${hits()}回）`);
        assert.ok(/3回引いて0件/.test(r.note), `打ち切りが note に出ていません（note="${r.note}"）`);
        pass++; console.log('  OK   3回引いて0件なら打ち切り、0件のまま返して健全性チェックに拾わせる');
      } catch (e) { fail++; console.log(`  FAIL 3回引いて0件なら打ち切り\n         ${e.message}`); }
    });

    // ★rss 型でも同じ経路が効くこと（html だけで確かめると、片方だけ壊れても気づけない）
    await withServerRss(2, async (url, hits) => {
      const r = await C.crawlSite({ key: 't', name: 'テストRSS', type: 'rss', url });
      try {
        assert.ok(r.items.length > 0, 'rssで3回目に取れた項目が返っていません');
        assert.strictEqual(hits(), 3, `rssで引いた回数が3回ではありません（${hits()}回）`);
        pass++; console.log('  OK   rss型でも0件なら引き直す');
      } catch (e) { fail++; console.log(`  FAIL rss型でも0件なら引き直す\n         ${e.message}`); }
    });

    // ★日付が読めない項目しか無いときも「取れていない」として引き直すこと。
    //   parseRSS は date が null でも title と link があれば配列に積むので、生の件数で
    //   判定していると「取れた」と誤判定し、直後の必須項目フィルタで0件になる。
    await withServerRss(0, async (url, hits) => {
      const r = await C.crawlSite({ key: 't', name: 'テストRSS', type: 'rss', url });
      try {
        assert.strictEqual(r.ok, true, '0件は失敗ではなく ok:true で返す');
        assert.strictEqual(r.items.length, 0, '日付の無い項目は最終的に落ちるはずです');
        assert.strictEqual(hits(), 3, `日付が読めないのに引き直していません（${hits()}回）`);
        assert.strictEqual(r.dropped, 1, `日付が無くて落ちた件数が記録されていません（dropped=${r.dropped}）`);
        assert.ok(/3回引いて0件/.test(r.note), `打ち切りが note に出ていません（note="${r.note}"）`);
        pass++; console.log('  OK   日付が読めない項目しか無いときも引き直す（生の件数で判定しない）');
      } catch (e) { fail++; console.log(`  FAIL 日付が読めないときも引き直す\n         ${e.message}`); }
    }, true);
  } finally {
    C.RETRY_WAITS_MS.splice(0, C.RETRY_WAITS_MS.length, ...saved);
  }
}

// ---- AI要約の取り違え（2026-12-14 ランドピア716Aの見出しに PRO HOLDINGS 594A の要約）----
t('JPXの新規上場一覧（TOKYO PRO Market）は一覧扱い＝要約しない', () => {
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/equities/products/tpm/issues/index.html'));
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/listing/stocks/new/index.html'));
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/listing/stocks/transfers/index.html'));
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/markets/derivatives/price-limits/'));
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/markets/equities/suspended/index.html'));   // 12/11 の既存規則
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/listing/'));                                // 第1階層
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/equities/products/tpm/issues/index.html?page=2'));   // クエリ付き
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/derivatives/products/jgb/jgb-futures/02.html'));   // 番号名の常設ページ
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/rules-participants/rules/revise/03.html'));
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/listing/stocks/new/index.html?file=a.pdf'), 'クエリ内の .pdf で文書扱いにしている');
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/news/index.html'), 'news配下の一覧そのもの');
  assert.ok(C.isRotatingList('https://www.jpx.co.jp/news/1023/'));
});
t('JPXの個別記事・PDFは一覧扱いにしない', () => {
  assert.ok(!C.isRotatingList('https://www.jpx.co.jp/news/1023/20261210-12.html'));
  assert.ok(!C.isRotatingList('https://www.jpx.co.jp/news/1031/20261214_01.html'));
  assert.ok(!C.isRotatingList('https://www.jpx.co.jp/corporate/news/news-releases/0060/20261201-02.html'));
  assert.ok(!C.isRotatingList('https://www.jpx.co.jp/equities/products/tpm/issues/tvdivq0000001abc-att/716A.pdf'));
  assert.ok(!C.isRotatingList('https://www.fsa.go.jp/news/r8/ginkou/index.html'));
  assert.ok(!C.isRotatingList(''));
  assert.ok(!C.isRotatingList(undefined));
});
t('要約を作った見出し・日付と今の見出し・日付が違えば古い要約', () => {
  const it = { title:'A社', date:'2026-06-19', aiSummary:['x'] };
  it.aiSumFor = C.aiSumKey(it);
  assert.strictEqual(C.aiSumStale(it), false);
  it.title = 'B社';
  assert.strictEqual(C.aiSumStale(it), true, '見出しが変わったのに古いと判定しない');
  it.title = 'A社'; it.date = '2026-12-11';
  assert.strictEqual(C.aiSumStale(it), true, '日付が変わったのに古いと判定しない');
});
t('照合の印を持たない既存の要約は、更新を経たものだけ古いとみなす', () => {
  assert.strictEqual(C.aiSumStale({ title:'A', date:'d', aiSummary:['x'], updated:true }), true);
  assert.strictEqual(C.aiSumStale({ title:'A', date:'d', aiSummary:['x'] }), false);
  assert.strictEqual(C.aiSumStale({ title:'A', date:'d', updated:true }), false, '要約が無いものは対象外');
});
t('[形の確認] 同じURLで見出し・日付を更新するとき旧要約を捨てる', () => {
  const src = fs.readFileSync(path.join(__dirname, 'crawler.js'), 'utf8');
  assert.ok(/prev\.updated = true;[\s\S]{0,400}\n\s*dropAiSummary\(prev\); delete prev\.aiSumSkip; delete prev\.aiSumSkipV;/.test(src),
    '同一URLの更新処理で旧要約と要約スキップの印を捨てていません');
  assert.ok(/it\.date < prev\.date\)\{[\s\S]{0,500}\n\s*prev\.date = it\.date;[\s\S]{0,200}\n\s*dropAiSummary\(prev\); delete prev\.aiSumSkip; delete prev\.aiSumSkipV;/.test(src),
    '日付の下方修正で旧要約を捨てていません');
});

async function aiSumTests() {
  const savedFetch = global.fetch;
  // 本文取得（GET）は空の200、AI生成（POST）は失敗させて掃除だけを見る。GETを例外にすると curl に落ちて外へ出る
  global.fetch = async (u, o) => { if (o && o.method === 'POST') throw new Error('offline'); return { ok:true, status:200, text: async () => '' }; };
  try {
    // 生成上限（20件）を超える数の項目を前に置き、誤要約を最後尾に置く
    const items = [];
    for (let i = 0; i < 30; i++) items.push({ title:'通常の件' + i, date:'2026-12-1' + (i % 10), url:'https://example.test/a/' + i + '.html', lawrefs:[{label:'金融商品取引法'}] });
    items.push({ title:'[東証]新規上場の承認（TOKYO PRO Market）：（株）ランドピア', date:'2026-12-11',
      url:'https://www.jpx.co.jp/equities/products/tpm/issues/index.html', updated:true, aiSummary:['（株）PRO HOLDINGSがコード594Aで…'], aiSumV:3 });
    items.push({ title:'別の更新', date:'2026-12-01', url:'https://example.test/z.html', aiSummary:['旧'], aiSumV:3, aiSumFor:'前の見出し|2026-06-01' });
    // 更新の印が無い一覧ページ（＝古い要約の判定では捨てられない）。一覧判定だけで外れることを見る
    items.push({ title:'[東証]新規上場の承認（グロース市場）：（株）例', date:'2026-11-18',
      url:'https://www.jpx.co.jp/listing/stocks/new/index.html', aiSummary:['別会社の要約'], aiSumV:3 });
    // 更新を経ていない正しい既存の要約は残し、いまの見出し・日付を結びつける
    items.push({ title:'正しい既存', date:'2026-11-01', url:'https://example.test/ok.html', aiSummary:['正'], aiSumV:3 });
    // 古い要約を捨てたら、同じ版のスキップの印も解く
    items.push({ title:'新しい見出し', date:'2026-12-02', url:'https://example.test/sk.html', aiSummary:['旧'], aiSumV:3,
      aiSumFor:'古い見出し|2026-06-01', aiSumSkip:'code-mismatch', aiSumSkipV:3 });
    // 一覧でなくなったURLに残る一覧扱いの印は解く
    items.push({ title:'個別記事', date:'2026-12-03', url:'https://example.test/was-list.html', aiSumSkip:'rotating-list', aiSumSkipV:3 });
    await C.aiSummarize(items);
    const lp = items[30], z = items[31], nw = items[32], ok = items[33], sk = items[34], wl = items[35];
    try {
      assert.ok(!lp.aiSummary, 'ランドピアの誤要約が残っています');
      assert.strictEqual(lp.title, '[東証]新規上場の承認（TOKYO PRO Market）：（株）ランドピア');
      assert.strictEqual(lp.date, '2026-12-11');
      assert.strictEqual(lp.url, 'https://www.jpx.co.jp/equities/products/tpm/issues/index.html');
      assert.ok(!z.aiSummary, '見出しが変わった旧要約が残っています');
      assert.ok(!nw.aiSummary, '更新の印が無い一覧ページの要約が残っています');
      assert.strictEqual(nw.aiSumSkip, 'rotating-list');
      assert.deepStrictEqual(ok.aiSummary, ['正'], '正しい既存の要約まで捨てています');
      assert.strictEqual(ok.aiSumFor, '正しい既存|2026-11-01', '既存の要約に見出し・日付を結びつけていません');
      assert.ok(!sk.aiSummary && !sk.aiSumSkip, '古い要約を捨てたのにスキップの印が残っています');
      assert.ok(!('aiSumV' in lp) && !('aiSumFor' in lp) && !('aiSumV' in z) && !('aiSumFor' in z) && !('aiSumSkipV' in sk),
        '要約に付随する印（aiSumV・aiSumFor・aiSumSkipV）が残っています');
      assert.ok(!('aiSumSkip' in wl) && !('aiSumSkipV' in wl), '一覧でなくなったのに一覧扱いの印が残っています');
      pass++; console.log('  OK   誤要約の削除は生成上限（20件）と別に全件へ効く／見出し・日付・URLは残す');
    } catch (e) { fail++; console.log(`  FAIL 誤要約の削除は生成上限と別に全件へ効く\n         ${e.message}`); }
  } finally { global.fetch = savedFetch; }
  // 新しく作った要約には、作ったときの見出し・日付を結びつける
  global.fetch = async (u, o) => (o && o.method === 'POST')
    ? { ok:true, status:200, json: async () => ({ lines:['（株）ランドピアの上場承認'] }) }
    : { ok:true, status:200, text: async () => '' };
  try {
    const it = { title:'新しい件', date:'2026-12-14', url:'https://example.test/new.html', lawrefs:[{label:'金融商品取引法'}] };
    await C.aiSummarize([it]);
    try {
      assert.deepStrictEqual(it.aiSummary, ['（株）ランドピアの上場承認']);
      assert.strictEqual(it.aiSumFor, '新しい件|2026-12-14', '新しく作った要約に見出し・日付を結びつけていません');
      pass++; console.log('  OK   新しく作った要約に見出し・日付を結びつける');
    } catch (e) { fail++; console.log(`  FAIL 新しく作った要約に見出し・日付を結びつける\n         ${e.message}`); }
  } finally { global.fetch = savedFetch; }
}

asyncTests().then(aiSumTests).catch(e => {
  // ハーネス自体が落ちたら、黙って成功扱いにしない
  fail++; console.log(`  FAIL 非同期テストのハーネスが落ちました\n         ${e && e.stack || e}`);
}).then(() => {
  console.log(`\n合計 ${pass + fail} 件 / 成功 ${pass} / 失敗 ${fail}`);
  process.exitCode = fail ? 1 : 0;
});
