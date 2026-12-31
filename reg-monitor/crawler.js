// 国内の機関を巡回し、新着項目(日付・タイトル・リンク)を抽出して
// reg-monitor-site/data.json に蓄積する。前回までに見たURLと比較し、新規のみ追加。
//
// ★★Watch（この data.json と feed.xml）には日本以外の国の情報を入れない。
//   2026-12-01 三根さん指示：「香港は入れちゃダメだよ。米国官報だけじゃなく、
//   要するに日本以外の国の情報は入れちゃダメ」。
//   海外の機関は SITES に残してあるが、それは週次レポート（finoject Financial
//   Regulatory Report）の候補出し weekly-candidates.js が直接巡回して使うためで、
//   Watch には一切出さない。巡回対象は WATCH_SITES（＝国内だけ）。
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { buildLawrefs, worthFetching, NEWS_QUERY, matchSource, dedupeNews, isNewsNoise, isForeignNews, isTopicalNews, matchLaws } = require('./enrich');

const OUT = path.join(__dirname, '..', 'reg-monitor-site', 'data.json');
const FEED_OUT = path.join(__dirname, '..', 'reg-monitor-site', 'feed.xml');   // RSS（誰でも自分のSlack等で購読可能にする）
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// fetch を試し、失敗したら curl にフォールバック（一部サイトはNode fetchが繋がらないため）
//
// ★最後に掴んだものを LAST_GET に残す（2026-12-06 追加）。
//   curl へのフォールバックは 403 や遮断ページでも本文を返すため、例外にならない。
//   そのまま parse すると0件になり、「取れていない」が「新着なし」に化ける。
//   0件で打ち切ったときにこの中身をログへ出し、次の実行が自分で理由を語れるようにする。
let LAST_GET = { url:'', status:0, via:'', len:0, head:'' };
async function get(url, { requireSuccess = false } = {}){
  try {
    const r = await fetch(url, { headers:{ 'User-Agent':UA, 'Accept-Language':'ja,en;q=0.8' }, signal: AbortSignal.timeout(25000) });
    LAST_GET = { url, status:r.status, via:'fetch', len:0, head:'' };
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    LAST_GET.len = text.length;
    LAST_GET.head = text.slice(0, 160).replace(/\s+/g, ' ');
    return text;
  } catch (e) {
    // -w で状態コードを本文の後ろに足して受け取る（-s のため stdout は本文＋印）
    const MARK = '\n__HTTP_STATUS__';
    const out = execFileSync('curl', ['-sL','--max-time','30','-A',UA,'-H','Accept-Language: ja','-w',MARK+'%{http_code}',url],
      { encoding:'utf8', maxBuffer: 50*1024*1024 });
    const i = out.lastIndexOf(MARK);
    const body = i >= 0 ? out.slice(0, i) : out;
    const code = i >= 0 ? Number(out.slice(i + MARK.length).trim()) : 0;
    LAST_GET = { url, status:code, via:'curl', len:body.length, head:body.slice(0, 160).replace(/\s+/g, ' ') };
    if (requireSuccess && (code < 200 || code >= 300)) throw new Error('HTTP ' + code);
    return body;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// 単一ソースが0件だったときに引き直す待ち時間。要素数＝再試行の回数（初回と合わせて3回引く）。
// 間欠的な応答不良が相手なので、間隔をあけることに意味がある（即時リトライでは同じ結果になりやすい）。
//
// 所要時間の裏取り（2026-12-01 実測）：
//   ・母艦から15機関を巡回して全体15.7秒。最も遅いCSRCで3.6秒。0件の機関は無し
//   ・本番の Actions run は直近10回で 0.9〜1.8分。`crawl.yml` の timeout-minutes は 20
//   → 単一ソースは12機関あり、全機関で引き直しが起きても増えるのは待ち時間20秒×12＝4分。
//     18分以上の余裕があるので、回数や総量の予算は設けない（設けると、本当に引き直したい
//     機関が後ろに並んでいたときに予算切れで救えなくなる）。
const RETRY_WAITS_MS = [5000, 15000];

// ---- 本文取得（法令連携の精度向上のため、リンク先ページ・PDFのテキストを読む）----
// PDFを一時ファイルへ落として pdftotext で抽出（poppler-utils。失敗時は空文字）
function pdfText(url){
  const tmp = path.join(os.tmpdir(), 'reg_'+Date.now()+'_'+Math.floor(performance.now())+'.pdf');
  try {
    execFileSync('curl', ['-fsL','--max-time','30','-A',UA,'-o',tmp,url], { maxBuffer: 60*1024*1024 });
    const txt = execFileSync('pdftotext', ['-layout','-q','-enc','UTF-8',tmp,'-'], { encoding:'utf8', maxBuffer: 60*1024*1024 });
    return txt || '';
  } catch { return ''; }
  finally { try { fs.unlinkSync(tmp); } catch{} }
}
// リンク先ページの可視テキスト（＋同ページからリンクされた主要PDFの本文）を返す。ネット失敗は空。
async function fetchBodyText(url){
  if (/\.pdf(\?|#|$)/i.test(url)) return pdfText(url).slice(0,200000);   // URL自体がPDF（日銀の会見要旨・講演、FSAのPDF等）→ pdftextで直接抽出
  let html=''; try { html = await get(url, { requireSuccess: true }); } catch { return ''; }
  if (/^%PDF|^\s*%PDF/.test(html)) return pdfText(url).slice(0,200000);   // 拡張子が無くても中身がPDFなら抽出（従来は諦めて空＝「本文未取得」の一因だった）
  let text='', pdfs=[];
  try {
    const $ = cheerio.load(html);
    const pageTitle = $('title').text().trim();
    if (/^(?:403\b|404\b|access denied\b|forbidden\b|just a moment|page not found\b)/i.test(pageTitle) ||
        $('#challenge-form').length) return '';
    $('script,style,noscript,nav,footer,aside').remove();
    const article = $('.entry-content').first();
    article.find('h1, h2, .c-post_meta').remove();
    const scope = article.length ? article : $('main').first();
    text = clean(scope.length ? scope.text() : $('body').text());
    // 改正・パブコメ系の本文PDF（新旧対照表/府令案/概要 等）を最大3本まで読む
    const links = 'a[href$=".pdf"], a[href*=".pdf?"]';
    (scope.length ? scope.find(links) : $(links)).each((i,el)=>{
      const u = abs($(el).attr('href'), url); if (u && pdfs.length<6) pdfs.push(u);
    });
  } catch {}
  let acc = text;
  for (const u of pdfs.slice(0,3)){ acc += '\n' + pdfText(u); if (acc.length > 200000) break; }
  return acc.slice(0, 200000);
}

// ---- ユーティリティ ----
const pad = n => String(n).padStart(2,'0');
// 実在する暦日だけを返す。以前は 2月31日 のような入力をそのまま `2026-02-31` として保存していた。
// 不正な日付は後段の週次抽出（from<=date<=to の文字列比較）を静かにすり抜ける。
function ymdIfReal(y, mo, d){
  if (!(y>=1950 && y<=2100) || !(mo>=1 && mo<=12) || !(d>=1 && d<=31)) return null;   // 平成元年(1989)等があるので2000年始まりにしない
  const dt = new Date(Date.UTC(y, mo-1, d));
  if (dt.getUTCFullYear()!==y || dt.getUTCMonth()!==mo-1 || dt.getUTCDate()!==d) return null;
  // ★公表日が未来になることはない。本文に書かれた施行日・開始日を公表日と取り違える
  //   （ESMAの「One year to go for T+1 settlement」が本文の 11 October 2027 を拾った）。
  //   時差で翌日付になる機関があるので2日だけ猶予する。
  if (dt.getTime() > Date.now() + 2*86400000) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}
// 英語の月名。海外当局は「26 Nov 2026」「Nov 26, 2026」の形で書く。
const EN_MONTH = {jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12};
// opts.dmy を立てた機関だけ「18/11/2026」（日/月/年）として読む。
// 既定で有効にすると、米国式の「11/18/2026」（月/日/年）を取り違える。機関ごとに指定する。
function findDate(text, opts){
  if(!text) return null; let m;
  text = String(text);
  // 全角数字を半角に落としてから判定する。警察庁（JAFIC）は「令和８年11月５日」のように
  // 年と日だけ全角で書く。\d は全角に当たらないため、正規化しないと丸ごと落ちる。
  text = text.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  // 「令和元年」= 2019年。数字表記だけを見ていたため元年の公表物を丸ごと落としていた。
  if ((m = text.match(/令和\s*(元|[1-9]\d*)\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/))) { const v = ymdIfReal(2018+(m[1]==='元'?1:+m[1]), +m[2], +m[3]); if (v) return v; }
  // 「平成」も同様に扱う（過去資料のページに残る）。平成N年 = 1988+N、平成元年 = 1989。
  if ((m = text.match(/平成\s*(元|[1-9]\d*)\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/))) { const v = ymdIfReal(1988+(m[1]==='元'?1:+m[1]), +m[2], +m[3]); if (v) return v; }
  if ((m = text.match(/(?:^|[^\d])(20\d{2})\s*[年.\-\/]\s*(\d{1,2})\s*[月.\-\/]\s*(\d{1,2})(?!\d)/))) { const v = ymdIfReal(+m[1], +m[2], +m[3]); if (v) return v; }
  // 「26 Nov 2026」「26 November 2026」
  if ((m = text.match(/(?:^|[^\dA-Za-z])(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?,?\s+(20\d{2})(?!\d)/i)))
    { const v = ymdIfReal(+m[3], EN_MONTH[m[2].slice(0,3).toLowerCase()], +m[1]); if (v) return v; }
  // 「Nov 26, 2026」「November 26, 2026」
  if ((m = text.match(/(?:^|[^A-Za-z])(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})(?!\d)/i)))
    { const v = ymdIfReal(+m[3], EN_MONTH[m[1].slice(0,3).toLowerCase()], +m[2]); if (v) return v; }
  // 「18/11/2026」。opts.dmy を立てた機関だけ
  if (opts && opts.dmy && (m = text.match(/(?:^|[^\d])(\d{1,2})\/(\d{1,2})\/(20\d{2})(?!\d)/)))
    { const v = ymdIfReal(+m[3], +m[2], +m[1]); if (v) return v; }
  return null;
}
// RSSの日付は必ずJSTの暦日に落とす。getFullYear/getMonth/getDate は実行環境のローカル時刻を返すため、
// GitHub Actions（UTC）で走らせると JST 00:00〜08:59 の公表が前日付になる（実測で確認済み）。
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const ymdJst = d => new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
const ymdUtc = d => d.toISOString().slice(0, 10);
// 海外のRSSをJSTの暦日に落とすと、現地の日付より1日進む（EBAのpubDateは16:00 UTC）。
// 国内はJST、海外はUTCのまま。機関ごとに utc:true を指定する。
// 金融庁のRSSは pubDate の時間帯を「JST」と綴る（例: Mon, 07 Dec 2026 17:00:00 JST）。
// JavaScript の Date は JST を解釈できず Invalid Date になり、findDate にも英字の月名の
// 受け皿が無いため日付なしで落ちる＝必須項目フィルタで全件消える（0件＝「新着なし」に化ける）。
// 数値のオフセットに直してから渡す。他機関のRFC822日付（+0900 / GMT 等）は素通りする。
function isoFromRSSDate(s, utc){
  if(!s) return null;
  const d = new Date(String(s).replace(/\bJST\b/i, '+0900'));
  return !isNaN(d)?(utc?ymdUtc(d):ymdJst(d)):findDate(s);
}
function clean(s){
  return (s||'').replace(/<!\[CDATA\[|\]\]>/g,'').replace(/<[^>]+>/g,'')
    .replace(/&nbsp;/g,' ').replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(+n))
    .replace(/&(apos|rsquo|lsquo);/g,"'").replace(/&(ldquo|rdquo);/g,'"').replace(/&(ndash|mdash);/g,'-')
    .replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"')
    .replace(/\s+/g,' ').trim();
}
// http(s) 以外は捨てる。このURLは最終的にブラウザで <a href="..."> に出るため、
// 配信元RSSが改ざんされて javascript: / data: が入ると公開ページでそのままリンクになる。
// parseHTML 側には既にスキーム検査があったが parseRSS 側に無く、非対称だった。
function abs(href, base){
  try {
    const u = new URL(href, base);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.href.replace(/^http:\/\//,'https://');
  } catch { return null; }
}
function titleClean(t){
  t = t.replace(/^\s*(令和\s*\d+\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[.\-\/]\d{1,2}[.\-\/]\d{1,2})\s*/,'');
  for(let k=0;k<2;k++) t = t.replace(/^\s*(お知らせ|プレスリリース|セミナー|その他|会長声明|報道発表資料|報道発表|新着情報|新着|公表|法定開示|業務情報|JPXからのお知らせ)\s*/,'');
  return t.trim();
}

// ---- ノイズ判定 ----
// 実務的に価値の無い文字列（サイト保守・ページの定期リフレッシュ通知等）。全機関・将来追加分に適用。
// 取りこぼし防止のため保守的に（具体的な無価値パターンのみ）。新たなノイズが出たらここに追記する。
const NOISE_TITLE = [
  /ページを更新しました/,        // 「〜のページを更新しました」＝サイト保守通知
  /^\[マーケット情報\]/,          // JPXサイト更新情報カテゴリ（データページの定期更新通知）
  // 定型データ・一覧の定期更新通知（例: 気配提示状況/最終清算数値・最終決済価格/制度信用・貸借銘柄一覧/不適正意見等一覧/ご紹介/対応 を更新しました）。
  // 鉤括弧「」付きの実質的更新（JSDA「○○統計情報・取扱状況」を更新しました 等）は対象外＝残す。
  /(?:一覧|状況|数値|価格|ご紹介|対応)を更新しました/,
];
// 「〜を更新しました」系は、法令・規制の実質的な公表にも当たる
// （例:「資金決済法に関するQ&Aの対応を更新しました」）。ただし例外を広く取ると
// 明確なノイズまで通す。一度「法」1文字を含めば救う実装にしたところ、
// 「[マーケット情報] 法定開示情報を更新しました」まで残す状態になった。
//
// そこで2段にする。
//   強いノイズ標識（カテゴリ見出し等）＝ 常にノイズ。例外を認めない
//   弱いノイズ標識（〜を更新しました）＝ 規制文脈のときだけ残す
// 規制文脈の判定は推測の正規表現ではなく、**既知の法令辞書 matchLaws（30文書）** と
// 具体的な行政文書の語だけで行う。辞書に無い「利用法」「法定開示」に誤反応しない。
//
// isNoise は蓄積済みの項目も毎回削除する（下の store.items.filter）ため、
// 広すぎる判定は過去分まで遡って消す。迷ったら残す側に倒す。
const NOISE_STRONG = [
  /^\[マーケット情報\]/,          // JPXサイト更新情報カテゴリ（データページの定期更新通知）
  /適時開示/,                     // 上場会社の開示。法令名を含んでも規制の公表ではない
  /自己株式|株主優待|決算短信|業績予想/,   // 同上（「会社法に基づく自己株式の取得状況を更新しました」等）
  /^警察庁トップページ$/,        // パンくずのリンク。近傍に新着欄の日付があるため項目として拾われる
  /^【.+】（https?:\/\//,         // 本文中の参照リンク（「【フィッシング対策】（https://…）」）。公表物ではない
  /職員を募集しています/,         // 金融庁RSSの分類「採用」。規制の公表ではない
  /^採用,/,                       // 同上（分類の接頭辞を落とす前に当たった場合の受け）
];
const REGULATORY_DOC = /府令|政令|省令|告示|ガイドライン|監督指針|事務ガイドライン|パブリックコメント|意見募集|報告徴求|行政処分|業務改善命令|自主規制規則/;
function isRegulatoryContext(t){
  if (REGULATORY_DOC.test(t)) return true;
  return matchLaws(t).length > 0;             // 既知の法令名を含むか（辞書照合＝誤反応しない）
}
function isNoise(title){
  const t = title || '';
  if (NOISE_STRONG.some(re => re.test(t))) return true;      // 例外を認めない
  if (!NOISE_TITLE.some(re => re.test(t))) return false;
  return !isRegulatoryContext(t);
}

// ---- パーサ ----
function parseRSS(xml, agency, base, opts){
  const items=[];
  const blocks = xml.split(/<item[\s>]/i).slice(1).concat(xml.split(/<entry[\s>]/i).slice(1));
  for(const b of blocks){
    let title = clean((b.match(/<title[^>]*>([\s\S]*?)<\/title>/i)||[])[1]);
    // 金融庁のRSSは題名の頭に分類を「国際関係,」「採用,」の形で付ける。
    // 機関名は別の欄に入るので、この接頭辞は落とす。足した機関だけに効かせる（既存機関の題名は変えない）。
    if (opts && opts.stripCategory) title = title.replace(/^[^\s,、]{2,8},\s*/, '');
    let link = (b.match(/<link[^>]*>([\s\S]*?)<\/link>/i)||[])[1];
    if(!link){ const lm=b.match(/<link[^>]*href="([^"]+)"/i); if(lm) link=lm[1]; }
    const dateRaw = (b.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)||b.match(/<dc:date>([\s\S]*?)<\/dc:date>/i)||b.match(/<updated>([\s\S]*?)<\/updated>/i)||[])[1];
    // RSSのlinkが相対パス（JPX等）でも正しく解決するためフィードURLをbaseに使う
    if(title && link) items.push({ agency, title, url: abs(link.trim(), base||('https://'+agency)), date: isoFromRSSDate(dateRaw, opts && opts.utc) });
  }
  return items;
}
// RSSハブ(大元の「RSS」一覧ページ)から子フィードのURLを全て発見する。
// 機関がRSS一覧ページを持つ場合、毎回ここを見て子RSSを動的に辿る→フィードが増減しても自動追従。
function discoverFeeds(html, base, exclude){
  const set = new Set();
  for (const m of html.matchAll(/(?:href|src)="([^"]+\.(?:xml|rdf|rss)(?:\?[^"]*)?)"/gi)){
    const u = abs(m[1], base);
    if (!u || /sitemap/i.test(u)) continue;
    if (exclude && exclude.some(p => u.includes(p))) continue;   // 任意の除外パターン（ノイズフィード等）
    set.add(u);
  }
  return [...set];
}
// 金融庁: /news/index.html は2026年10月1日ごろ「年度別メニューへのハブ」に作り替えられ、
// 報道発表の一覧そのものが /news/rN_news_menu.html（N=元号の年。令和8年＝r8、令和8年7月〜令和9年6月）へ移った。
// index をベタ書きで見続けると parseFSA が0件になり、巡回の健全性チェックが毎回落ちる（2026-10-01に発生）。
// rN をURLにベタ書きすると翌年度（2027年7月のr9）に同じ壊れ方をするため、index から rN を全部拾って
// N の大きい順に使う。年度境目の数日は新年度メニューの掲載が僅少なので、上位2年度分を併合して穴を塞ぐ
// （日付降順→40件で切るので、平常時は最新年度だけで40件が埋まり取得内容は変わらない）。
// 属性を正規表現で拾うと引用符の書き方（"…" / '…' / 無し）に依存する。同じファイルの parseFSA が
// 既に cheerio を使っているので、こちらもDOMから読む。
function discoverFsaMenus(html, base){
  const $ = cheerio.load(html);
  const seen = new Map();
  $('a[href]').each((i, el) => {
    const href = $(el).attr('href') || '';
    // `/news/` を必須にすると `r9_news_menu.html` や `./r9_news_menu.html` のような
    // 同ディレクトリ相対表記を取りこぼす（現在の金融庁はルート相対だが、表記が変わると静かに0件になる）
    const m = href.match(/(?:^|\/)r(\d+)_news_menu\.html/i);
    if (!m) return;
    const u = abs(href, base); if (!u) return;
    if (!seen.has(u)) seen.set(u, +m[1]);
  });
  return [...seen.entries()].sort((a,b)=> b[1]-a[1]).map(([url,n])=>({ url, n }));
}
// 金融庁: ニュースURLに日付(YYYYMMDD)が入る → URLから日付を取得（最も確実）
function parseFSA(html, base){
  const $=cheerio.load(html); const items=[]; const seen=new Set();
  $('a[href]').each((i,el)=>{
    const href=$(el).attr('href')||''; const title=clean($(el).text());
    if(!/\/news\//.test(href) || title.length<6) return;
    const m=href.match(/(20\d{2})(\d{2})(\d{2})/); if(!m) return;
    const mm=+m[2], dd=+m[3]; if(mm<1||mm>12||dd<1||dd>31) return;
    const url=abs(href,base); if(!url||seen.has(url)) return; seen.add(url);
    // 公表日は一覧の行が持つ <p class="news-date">令和８年11月27日</p> を最優先する。
    // URLの8桁は審議会等では「開催日」で付番されるため、公表日より先の日付になる。
    // 例: /news/r8/singi/20261204.html は 11月27日公表・12月4日開催 →
    //     12月1日の画面に「2026年12月4日」の項目が最新として並んだ（2026-12-01 三根さん指摘）。
    const rowDate = findDate(clean($(el).closest('li.news-item').find('p.news-date').first().text()));
    // 20260231 のような非実在日は弾く。ただし ymdIfReal は未来日も弾くので、ここでは暦の妥当性だけを見る
    // （未来日は下で巡回日に丸める。ここで落とすと行日付の無い開催予告が項目ごと消える＝取りこぼしになる）。
    const uy=+m[1], ud=new Date(Date.UTC(uy, mm-1, dd));
    const urlDate = (ud.getUTCFullYear()===uy && ud.getUTCMonth()===mm-1 && ud.getUTCDate()===dd)
      ? `${m[1]}-${m[2]}-${m[3]}` : null;
    if (!rowDate && !urlDate) return;
    const today = ymdJst(new Date());           // 1項目の中で2回評価しない（JST 0時をまたぐと判定と返り値がずれる）
    // 行に日付が無い版面では従来どおりURLの8桁を使う。ただし公表日が未来になることはないので巡回日に丸める。
    // 丸めた日付は巡回のたびに進むので 'url-clamped' と区別し、再浮上（＝更新扱い）の対象から外す。
    const clamped = !rowDate && urlDate > today;
    const date = rowDate || (clamped ? today : urlDate);
    items.push({ agency:'金融庁', title, url, date, dateSrc: rowDate ? 'row' : (clamped ? 'url-clamped' : 'url') });
  });
  return items;
}
// 汎用: 日付が近傍にある本文リンク
function parseHTML(html, agency, base, opts){
  const $=cheerio.load(html); const items=[]; const seen=new Set();
  // コメントアウトされた雛形に日付が残っているページがある（警察庁JAFICの「緊急のお知らせ」＝2012年12月25日）
  $('*').contents().filter((i,el)=>el.type==='comment').remove();
  // script・style の中は画面に出ない。中の文字列を日付と読まないよう先に捨てる。
  // ただし実際に効いているのは下の textOf（cheerio では script の type が 'tag' でない）。
  // この行を消してもテストは通るので、消さないこと
  $('script, style, noscript').remove();
  // ★指定したのに見つからないとき（サイト改装）は、全体へ落ちずに0件を返す
  if (opts && opts.listSelector && !$(opts.listSelector).length) return items;
  const scopeEls = (opts && opts.listSelector) ? $(opts.listSelector).toArray() : null;
  const scope = scopeEls ? $(opts.listSelector) : $.root();

  // ★子要素の文字を区切り無しでつなぐと「2026-11-25」＋「2027年…」が
  //   「2026-11-252027年…」になり、数字の境界に引っかかって日付を落とす。空白を挟む
  function textOf(node){
    let out='';
    node.contents().each((i, el)=>{
      if (el.type === 'text') out += el.data;
      else if (el.type === 'tag') out += ' ' + textOf($(el)) + ' ';
    });
    return out;
  }

  scope.find('a[href]').each((i,el)=>{
    const $a=$(el);
    const $t = (opts && opts.titleSelector) ? $a.find(opts.titleSelector).first() : null;
    const title=clean($t && $t.length ? $t.text() : $a.text()); let href=$a.attr('href');
    if(!href || href.startsWith('#') || /^(javascript|mailto|tel):/i.test(href) || title.length<8) return;
    let date=null, node=$a;
    // ★日付は「画面に出る文字」からだけ取る。$.html() を渡すと href の中の数字を日付と読む
    const ds = (opts && opts.dateStart) || 0;
    for (let k=0;k<ds && node.length;k++) node = node.parent();
    for(let k=ds;k<ds+4 && !date;k++){
      date=findDate(textOf(node), opts);
      if(date) break;
      // ★一覧の入れ物より上は見ない。見出しや他の記事の日付を、その一覧の全件に付けてしまう
      if(scopeEls && scopeEls.indexOf(node[0]) >= 0) break;
      node=node.parent(); if(!node.length) break;
    }
    if(!date) return;
    const url=abs(href,base); if(!url||seen.has(url)) return; seen.add(url);
    items.push({ agency, title:titleClean(title), url, date });
  });
  return items;
}

// ---- 米国連邦官報（Federal Register API）----
// 規範の制定・改正だけを拾う。Notice は取らない。
// 実測(2026-11-26): 直近7日で Rule=1件 / Proposed Rule=4件 / Notice=62件（Noticeの大半はSECの日常的な届出通知）。
// FinCEN の Notice は過去90日で0件のため、Notice を外しても 311条措置等を取りこぼさない。
// 規則案の「撤回(Withdrawal)」も type は Proposed Rule（2026-22809 で実測）。
const FEDREG_ISSUER = {
  'Financial Crimes Enforcement Network': 'FinCEN',
  'Securities and Exchange Commission': 'SEC',
  'Commodity Futures Trading Commission': 'CFTC',
  'Comptroller of the Currency': 'OCC',
  'Federal Deposit Insurance Corporation': 'FDIC',
  'Federal Reserve System': 'FRB',
};
async function fetchFedReg(s){
  const p = new URLSearchParams();
  p.set('per_page', '100');
  p.set('order', 'newest');
  for (const a of s.agencies) p.append('conditions[agencies][]', a);
  for (const t of s.docTypes) p.append('conditions[type][]', t);
  const gte = new Date(Date.now() - (s.days || 30) * 86400000).toISOString().slice(0, 10);
  p.set('conditions[publication_date][gte]', gte);
  for (const f of ['document_number','title','publication_date','type','html_url','agencies','comments_close_on'])
    p.append('fields[]', f);
  const raw = await get(s.url + '?' + p.toString());
  let data;
  try { data = JSON.parse(raw); }
  catch(e){ throw new Error('連邦官報APIの応答がJSONではありません: ' + String(raw).slice(0, 120)); }
  if (!data || !Array.isArray(data.results)){
    if (data && data.count === 0) return [];        // 期間内に該当なし＝正常。空で返す
    throw new Error('連邦官報APIの応答に results がありません');
  }
  // crawlSite は fedreg を40件で切る。実測は30日で12件だが、機関を増やすと境界に近づく。
  // 取りこぼしが起きる規模になったら健全性警告で気づけるようにしておく。
  if (data.total_pages > 1 || data.results.length >= 40)
    warn(`米国連邦官報: ${data.count}件が該当し、40件の上限に触れています（取りこぼしの可能性）`);
  return data.results.map(r => {
    // 親(Treasury Department 等)ではなく実際の発出機関を issuer にする。共同規則は複数併記。
    // 「parent_id を持つか」で選ぶと、SEC・CFTC・FDIC・FRB のような親を持たない独立機関が
    // 子機関との共同規則で落ちる。この応答の中で親として参照されているIDだけを除く。
    const ags = (r.agencies || []).filter(a => a && a.name);
    const parentIds = new Set(ags.map(a => a.parent_id).filter(id => id != null));
    const issuers = ags.filter(a => !parentIds.has(a.id));
    const names = (issuers.length ? issuers : ags).map(a => FEDREG_ISSUER[a.name] || a.name).filter(Boolean);
    return {
      agency: s.name,                               // zeroSites 判定が SITES の name と突き合わせるため、ここは機関名にしない
      issuer: [...new Set(names)].join('・') || '米国連邦官報',
      title: (r.title || '').replace(/\s+/g, ' ').trim(),
      url: abs(r.html_url || '', s.url) || '',                 // 他パーサと同じくスキームを検査（javascript: 等を弾く）
      date: /^\d{4}-\d{2}-\d{2}$/.test(r.publication_date || '') ? r.publication_date : '',
      region: 'overseas',
      docType: r.type || '',
      docNumber: r.document_number || '',
      commentsCloseOn: r.comments_close_on || '',
    };
  });
}

// ---- ブラウザで描かれるページの取得 ----
// MAS・SFC・FATF・Europol は、本文がJavaScriptで描かれるか、素のHTTPだと遮断される。
// curl/fetch では空の器か403しか返らないので、本物のブラウザに描かせてからHTMLを取る。
// 使うのは `render:true` を書いた巡回先だけ。毎時の巡回(crawl.yml)は触らない＝遅くならない。
// ★2026-12-05 実測：FATFは curl 403 / ブラウザ 200。MAS・SFCは curl だと記事のリンクが0件。
const UA_BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
let _browser = null;
function requirePlaywright(){
  const tries = ['playwright', path.join(os.homedir(), 'Vault/ClaudeCode/finoject-site/node_modules/playwright')];
  for (const t of tries){ try { return require(t); } catch(e){} }
  throw new Error('playwright が見つかりません（reg-monitor で npm i playwright && npx playwright install chromium）');
}
async function getRendered(url){
  const { chromium } = requirePlaywright();
  if (!_browser) _browser = await chromium.launch();
  const ctx = await _browser.newContext({ userAgent: UA_BROWSER, locale: 'en-US' });
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3500);          // 描画待ち。実測でMAS・SFCとも3秒あれば一覧が出る
    return await page.content();
  } finally { await ctx.close(); }
}
// ブラウザを開いたままだとNodeが終われない。週次の候補出しは最後にこれを呼ぶ。
async function closeBrowser(){ if (_browser){ await _browser.close(); _browser = null; } }

// 監視対象の全機関。1回の巡回でこの配列を全件ループ取得する（巡回は機関単位でなくワークフロー単位）。
// → cron（crawl.yml: JST 8/11/14/17/20 の1日5回）は全機関共通。ここに機関を追加すれば自動的に同頻度で監視される。
// 【恒久ルール】全組織を1日複数回巡回する。将来追加する組織もこの配列に足すだけで同頻度監視。頻度は減らさない。
const SITES = [
  // url は報道発表のハブ。実際の一覧は discoverFsaMenus が見つける年度別メニュー(rN_news_menu.html)から取る
  { key:'fsa',   name:'金融庁',            region:'japan', type:'fsa',  url:'https://www.fsa.go.jp/news/index.html' },
  // ★金融庁の公式RSS。報道発表(/news/)だけを見る parseFSA の取りこぼしを塞ぐために足した（2026-12-08）。
  //   金融庁はメールマガジンを出しておらず、一次配信はこのRSSとXだけ。
  //   parseFSA は URL に `/news/` を含むものしか採らないため、審議会(/singi/)・政策(/policy/)・
  //   国際関係(/inter/)・意見交換会の論点(/common/)・相談室(/soudan/)が丸ごと落ちていた。
  //   RSSは公表日時を本文に持つので、URLの8桁から日付を推測して生じる1年ズレも起きない。
  //   直近15件しか載らないため、巡回の間隔が5日を超えると取りこぼす（いまは毎時なので足りる）。
  //   同じURLは byUrl で突き合わせるので parseFSA と二重には出ない。name を揃えてあるのはそのため。
  { key:'fsa-rss', name:'金融庁',            region:'japan', type:'rss',  stripCategory:true,
    url:'https://www.fsa.go.jp/fsaNewsListAll_rss2.xml' },
  { key:'boj',   name:'日本銀行',          region:'japan', type:'rss',  url:'https://www.boj.or.jp/rss/whatsnew.xml' },
  // JPXは「RSS一覧」ページ(ハブ)を指定。マーケットニュース/JPXニュース/売買停止(株式)/売買停止(先物・オプション)/注意喚起/サイト更新情報 の全子RSSを毎回自動発見して巡回する。
  { key:'jpx',   name:'日本取引所グループ', region:'japan', type:'rss-index', url:'https://www.jpx.co.jp/rss/index.html', excludeFeeds:['site-updates'] },  // サイト更新情報(ページ更新の保守通知=ノイズ)は除外
  { key:'jsda',  name:'日本証券業協会',    region:'japan', type:'html', url:'https://www.jsda.or.jp/shinchaku/index.html', fallbackFile:'jsda.html' },
  { key:'jvcea', name:'JVCEA',             region:'japan', type:'rss',  url:'https://jvcea.or.jp/feed/' },
  // ★HTMLの一覧ページ（/news/information/）は、GitHub Actions のランナーからだけ間欠的に0件になる。
  //   2026-11-29〜12-06、健全性チェックがほぼ毎回これで落ちていた（母艦からは常に取れる）。
  //   公式RSSは同じ「お知らせ」の37件を、題名・日付・リンクつきで返す（2026-12-06 実測で一致）。
  //   取得が軽く、解析も parseRSS に寄せられるので、こちらを正とする。
  // ★JICPAは GitHub Actions のランナーから HTTP 403 で弾かれる（2026-11-20ごろから強まり、
  //   11-29以降はほぼ毎回。母艦からは常に200で読める＝こちらのコードの問題ではない）。
  //   母艦が1時間ごとに cache/jicpa-sp_topics.xml を更新してコミットしており、
  //   ランナーで0件になったときだけ、その控えを読む。JICPAが解放されれば自然に生の取得が勝つ。
  { key:'jicpa', name:'日本公認会計士協会', region:'japan', type:'rss', url:'https://jicpa.or.jp/feed/sp_topics.xml',
    cacheFile:'cache/jicpa-sp_topics.xml' },
  // 警察庁 犯罪収益対策室（JAFIC）。犯収法・同施行規則の改正、犯罪収益移転危険度調査書（毎年11月）、FATF声明。
  // 作成主体が国家公安委員会でも掲載はここ。RSSは無いので新着情報のHTMLを解析する。
  { key:'npa',   name:'警察庁（JAFIC）',    region:'japan', type:'html', url:'https://www.npa.go.jp/sosikihanzai/jafic/index.htm' },
  // ---- 海外。★Watch には出さない（2026-12-01 三根さん指示「日本以外の国の情報は入れちゃダメ」）。
  // ここに残してあるのは、週次レポートの候補出し weekly-candidates.js が
  // この配列を読んで直接巡回するため。data.json・feed.xml には一切入らない。
  // 各ページの日付の書き方は実測済み。findDate が英語の月名と dmy に対応している。
  // 載せる・載せないの判断はしない。候補として集め、三根さんが選ぶ。
  { key:'kr-fsc',  name:'韓国 金融委員会（FSC）', type:'html', region:'overseas',
    url:'https://www.fsc.go.kr/eng/pr010101', listSelector:'ul.board-list', titleSelector:'dt' },   // 「Nov 26, 2026」
  { key:'hk-hkma', name:'香港金融管理局（HKMA）', type:'html', region:'overseas',
    url:'https://www.hkma.gov.hk/eng/news-and-media/press-releases/', listSelector:'.press-release-result', dateStart:2 },  // 「26 Nov 2026」
  { key:'eu-eba',  name:'欧州銀行監督機構（EBA）', type:'rss', region:'overseas', utc:true,
    url:'https://www.eba.europa.eu/rss.xml' },                     // pubDate は16:00 UTC。JSTに直すと1日ずれる
  { key:'eu-esma', name:'欧州証券市場監督機構（ESMA）', type:'html', region:'overseas', dmy:true,
    url:'https://www.esma.europa.eu/press-news/esma-news', listSelector:'article.node--type-news' },  // 「18/11/2026」＝日/月/年
  { key:'tw-fsc',  name:'台湾 金融監督管理委員会', type:'html', region:'overseas',
    url:'https://www.fsc.gov.tw/en/home.jsp?id=54&parentpath=0,2', listSelector:'div.newslist' },
  { key:'cn-pboc', name:'中国人民銀行', type:'html', region:'overseas',
    url:'http://www.pbc.gov.cn/goutongjiaoliu/113456/113469/index.html' },
  { key:'cn-csrc', name:'中国証券監督管理委員会（CSRC）', type:'html', region:'overseas',
    url:'http://www.csrc.gov.cn/csrc_en/' },
  // ★このクローラで取れないため、毎週手で当たる2つ。
  //   手順は finoject-weekly/WEEKLY_ROUTINE.md の第1段階。
  //   Geminiにも search:true で取りこぼしを探させる（2026-11-29 三根さん指示）。
  //   シンガポール金融管理局（MAS）… 新着がJavaScriptで描かれる。https://www.mas.gov.sg/news
  //   香港証券先物委員会（SFC）… ナビと本文を見分けられる入れ物が無く、ナビのリンクを拾ってしまう。
  //                              https://www.sfc.hk/en/News-and-announcements/Policy-statements-and-announcements
  // ===== 2026-12-05 追加。週次レポートの3項目（情報セキュリティ／リスク管理／金融犯罪）=====
  // weeklyOnly:true ＝ 週次レポートの候補出し専用。法令ビューアのWatch（data.json・feed.xml）には出さない。
  // render:true   ＝ 本文がJavaScriptで描かれるか素のHTTPだと遮断されるため、ブラウザに描かせてから取る。
  // すべて2026-12-05に実測し、日付・表題・URLが取れることを確認した（件数は当日の実測値）。

  // --- 情報セキュリティ（国内）---
  { key:'jc3',    name:'JC3（日本サイバー犯罪対策センター）', region:'japan', type:'html', weeklyOnly:true,
    url:'https://www.jc3.or.jp/topics/' },                                  // 12件
  { key:'fisc',   name:'FISC（金融情報システムセンター）', region:'japan', type:'html', weeklyOnly:true,
    url:'https://www.fisc.or.jp/' },                                        // 20件。安全対策基準の改訂はここ
  { key:'jpcert', name:'JPCERT/CC',  region:'japan', type:'rss', weeklyOnly:true,
    url:'https://www.jpcert.or.jp/rss/jpcert.rdf' },                        // 21件
  { key:'ipa',    name:'IPA（情報処理推進機構）', region:'japan', type:'rss', weeklyOnly:true,
    url:'https://www.ipa.go.jp/security/alert-rss.rdf' },                   // 30件

  { key:'nisc',   name:'NISC（内閣サイバーセキュリティセンター）', region:'japan', type:'html', weeklyOnly:true, render:true,
    url:'https://www.nisc.go.jp/news/index.html' },                        // 18件。素のHTTPだと0件

  // --- 金融犯罪（国内）。警察庁（JAFIC）は上の npa で既に巡回している ---
  { key:'sesc',   name:'証券取引等監視委員会', region:'japan', type:'html', weeklyOnly:true, render:true,
    url:'https://www.fsa.go.jp/sesc/index.htm' },                          // 14件。課徴金納付命令の勧告はここ
  { key:'zenginkyo', name:'全国銀行協会', region:'japan', type:'html', weeklyOnly:true,
    url:'https://www.zenginkyo.or.jp/news/' },                              // 40件

  // --- リスク管理・国際基準（海外）---
  { key:'bis-bcbs', name:'バーゼル銀行監督委員会（BCBS）', region:'overseas', type:'rss', weeklyOnly:true,
    url:'https://www.bis.org/doclist/all_pressrels.rss' },                  // BISの報道発表。直近4件中3件がBasel委員会
  { key:'fsb',      name:'金融安定理事会（FSB）', region:'overseas', type:'rss', weeklyOnly:true,
    url:'https://www.fsb.org/feed/' },                                      // 10件
  // ★IOSCO は Cloudflare に遮断され、ブラウザでも 403（2026-12-05 実測）。経路を別途用意する。

  // --- 金融犯罪・制裁（海外）---
  { key:'ofac',    name:'米国財務省 外国資産管理室（OFAC）', region:'overseas', type:'html', weeklyOnly:true,
    url:'https://ofac.treasury.gov/recent-actions' },                       // 11件
  { key:'europol', name:'Europol', region:'overseas', type:'html', weeklyOnly:true, render:true,
    url:'https://www.europol.europa.eu/media-press/newsroom' },             // 12件
  { key:'cn-nfra', name:'国家金融監督管理総局（NFRA）', region:'overseas', type:'html', weeklyOnly:true, render:true,
    url:'https://www.nfra.gov.cn/cn/view/pages/index/index.html' },        // 6件。素のHTTPだと一覧が描かれない
  { key:'nca-uk',  name:'英国 国家犯罪対策庁（NCA）', region:'overseas', type:'rss', weeklyOnly:true,
    url:'https://www.nationalcrimeagency.gov.uk/news?format=feed&type=rss' },  // 20件。ページ内に隠れていたRSS
  { key:'fatf',    name:'金融活動作業部会（FATF）', region:'overseas', type:'html', weeklyOnly:true, render:true,
    url:'https://www.fatf-gafi.org/en/publications.html' },                 // 27件。curlは403、ブラウザなら200

  // --- これまで「取れない」として手作業に回していた2つ。ブラウザ経由で取れるようになった ---
  { key:'sg-mas',  name:'シンガポール金融管理局（MAS）', region:'overseas', type:'html', weeklyOnly:true, render:true,
    url:'https://www.mas.gov.sg/news' },                                    // 15件
  { key:'hk-sfc',  name:'香港証券先物委員会（SFC）', region:'overseas', type:'html', weeklyOnly:true, render:true,
    url:'https://www.sfc.hk/en/News-and-announcements/News/All-news' },     // 24件

  // 海外。規範の制定・改正(Rule / Proposed Rule)だけを、一次情報である官報から直接取る。AIの要約は経由しない。
  { key:'fedreg', name:'米国連邦官報', type:'fedreg', region:'overseas', url:'https://www.federalregister.gov/api/v1/documents.json',
    agencies:['financial-crimes-enforcement-network','securities-and-exchange-commission','commodity-futures-trading-commission',
              'comptroller-of-the-currency','federal-deposit-insurance-corporation','federal-reserve-system'],
    docTypes:['RULE','PRORULE'], days:30 },
];

// ★Watch（data.json・feed.xml・公開ページ）が巡回するのは日本だけ。
// 「海外を除く」ではなく「japan と書いてあるものだけ採る」形にしてある。
// 除外する形だと、巡回先を足した人が region を書き落としただけで海外が Watch に出てしまう。
// 採る形なら、書き落としは「Watchに出ない」側に倒れるうえ、下の検査で即座に落ちる。
const UNTAGGED_SITES = SITES.filter(s => s.region !== 'japan' && s.region !== 'overseas');
if (UNTAGGED_SITES.length) {
  throw new Error('巡回先に region が書かれていません（japan か overseas を必ず書く）: '
    + UNTAGGED_SITES.map(s => s.key || s.name).join('、'));
}
// weeklyOnly は週次レポートの候補出し専用。法令ビューアのWatch（data.json・feed.xml）には出さない。
const WATCH_SITES = SITES.filter(s => s.region === 'japan' && !s.weeklyOnly);

// 既に data.json に溜まっている海外の項目も、毎回の巡回で取り除く（恒久クリーンアップ）。
// region が入っていない古い記録に備えて、機関名でも照合する。
// ★SITES から海外の行を消すと、その機関名の古い記録を落とせなくなる。
//   消すときは、先に data.json から該当分を取り除くこと。
const OVERSEAS_AGENCIES = new Set(SITES.filter(s => s.region === 'overseas').map(s => s.name));
function isOverseasItem(it){
  return !!it && (it.region === 'overseas' || OVERSEAS_AGENCIES.has(it.agency));
}

async function crawlSite(s){
  let subNote = '';
  try {
    let items = [];
    if (s.type === 'fedreg'){
      items = await fetchFedReg(s);
    } else if (s.type === 'rss-index'){
      // RSSハブを取得→子フィードを全発見→各フィードを巡回（毎回。フィード増減に自動追従）
      const hub = await get(s.url);
      const feeds = discoverFeeds(hub, s.url, s.excludeFeeds);
      // 子フィードの失敗を握り潰すと、全フィードが落ちても ok:true / 0件で「正常・新着なし」に見える。
      // 何本中何本落ちたかを必ず残し、全滅ならこの機関を失敗として扱う。
      let feedFail = 0;
      for (const f of feeds){
        try { const fx = await get(f); items = items.concat(parseRSS(fx, s.name, f).slice(0, 40)); }
        catch(e){ feedFail++; console.error(`  ${s.name}: 子フィード取得失敗 ${f} (${e.message||e})`); }
      }
      if (feeds.length && feedFail === feeds.length) throw new Error(`子フィード ${feeds.length} 本すべて取得失敗`);
      if (feedFail) subNote = `（子フィード ${feedFail}/${feeds.length} 本失敗）`;
    } else if (s.type === 'fsa'){
      // ハブ(index)から年度メニューを発見 → 新しい順に最大2年度分を parseFSA にかける
      const hub = await get(s.url);
      const menus = discoverFsaMenus(hub, s.url).slice(0, 2);
      if (!menus.length){
        // 将来ハブの作りが再び変わった場合に備え、従来どおり index 自体を解析する
        console.error(`  ${s.name}: 年度メニューを発見できずindexを直接解析`);
        items = parseFSA(hub, s.url);
        subNote = '（年度メニュー未検出・index直接解析）';
      } else {
        let menuFail = 0;
        for (const mu of menus){
          try { items = items.concat(parseFSA(await get(mu.url), mu.url)); }
          catch(e){ menuFail++; console.error(`  ${s.name}: 年度メニュー取得失敗 ${mu.url} (${e.message||e})`); }
        }
        // 全年度落ちたのに0件成功として扱うと「正常・新着なし」に化ける（子フィードと同じ扱いにする）
        if (menuFail === menus.length) throw new Error(`年度メニュー ${menus.length} 本すべて取得失敗`);
        if (menuFail) subNote = `（年度メニュー ${menuFail}/${menus.length} 本失敗）`;
        const seenUrl = new Set();
        items = items.filter(it => !seenUrl.has(it.url) && seenUrl.add(it.url));
      }
    } else {
      // 単一ソース（rss / html）。
      // ★0件は「新着なし」ではなく「取れていない」の典型。間隔をあけて引き直す（2026-12-01 追加）。
      //   get() は fetch が失敗しても curl にフォールバックして本文を返す＝例外にならないため、
      //   遮断ページ・空ページを掴むと parse が0件を返して「正常・新着なし」に化ける。
      //   実測（2026-11-29〜12-01）：日本公認会計士協会が GitHub Actions のランナーからだけ0件になり、
      //   同じ時間帯に母艦からは35件取れた。常時の遮断でも構造変更でもなく、
      //   連続failureの途中で35件返る回が2回あった＝JICPA側の間欠的な応答不良。
      //   よって機関を限定せず「0件なら引き直す」で扱う（0件は他機関でも異常なので限定する理由がない）。
      for (let attempt = 1; attempt <= RETRY_WAITS_MS.length + 1; attempt++){
        let body, fromFallback = false;
        try { body = s.render ? await getRendered(s.url) : await get(s.url); }
        catch(err){
          // host環境(VPN等)で取得できない場合のローカルフォールバック（クラウド実行では不要）
          if (s.fallbackFile && fs.existsSync(path.join(__dirname, s.fallbackFile))){
            body = fs.readFileSync(path.join(__dirname, s.fallbackFile), 'utf8');
            fromFallback = true;
          } else throw err;
        }
        // fsa は上の else if で処理済みなので、ここに来るのは rss / html のみ
        items = s.type==='rss' ? parseRSS(body, s.name, s.url, s)
              : parseHTML(body, s.name, s.url, s);
        // ★判定は生の件数ではなく「使える項目があるか」で行う。
        //   parseRSS は日付が読めなくても title と link があれば配列に積むため、生の件数で見ると
        //   「取れている」と誤判定し、直後の必須項目フィルタで結局0件になる（引き直す機会を逃す）。
        const usable = items.filter(it => it.date && it.url && it.title).length;
        if (usable){
          // 1回目で取れたときは何も書かない（通常運用のログを汚さない）。
          // ★件数はここに書かない。返り値は後段で slice(0,40) されるため、41件以上取れた回だと
          //   「40件（2回目の取得で45件）」のように報告行の中で数字が食い違う。
          //   件数は報告行が持っているので、ここは「何回目で取れたか」だけを残す。
          if (attempt > 1) subNote = `（${attempt}回目の取得で取れた）`;
          else if (fromFallback) subNote = '（ローカルの控えから取得）';
          break;
        }
        // ローカルの控えは引き直しても中身が変わらない。待つだけ無駄なので打ち切る。
        if (fromFallback){ subNote = '（ローカルの控えを読んだが0件）'; break; }
        const wait = RETRY_WAITS_MS[attempt - 1];
        // 打ち切り。0件のまま ok:true で返し、健全性チェック（crawl.yml ステップ11）に拾わせる
        if (wait === undefined){
          // ★引き直しても0件のときは、母艦が置いた控えを読む（2026-12-10 追加）。
          //   控えが無い・読めない・控えからも0件のときは、これまでどおり0件のまま返し、
          //   健全性チェックに拾わせる（＝母艦側も止まっているということなので、気づく必要がある）。
          const cached = s.cacheFile ? readCache(s) : null;
          if (cached && cached.items.length){
            items = cached.items;
            subNote = `（母艦の控えから取得・取得時刻 ${cached.fetchedAt || '不明'}）`;
            console.error(`  ${s.name}: ${attempt}回引いて0件。母艦の控え ${s.cacheFile} を読んだ（${cached.items.length}件 / 取得時刻 ${cached.fetchedAt || '不明'}）`);
            if (cached.staleHours !== null && cached.staleHours > CACHE_STALE_HOURS){
              warn(`${s.name} の控えが古い（${Math.round(cached.staleHours)}時間前）。母艦の取得が止まっている疑い`);
            }
            break;
          }
          subNote = `（${attempt}回引いて0件）`;
          // ★なぜ0件なのかを次の実行で分かるようにする（2026-12-06 追加）。
          //   HTTPの状態・バイト数・本文の先頭が分かれば、遮断・空ページ・構造変更を切り分けられる。
          console.error(`  ${s.name}: 0件で打ち切り。最後の取得＝${LAST_GET.via} / HTTP ${LAST_GET.status} / ${LAST_GET.len}バイト / 先頭「${LAST_GET.head}」`);
          break;
        }
        console.error(`  ${s.name}: 0件のため${wait/1000}秒待って再取得（${attempt}/${RETRY_WAITS_MS.length}回目）`);
        await sleep(wait);
      }
    }
    if (s.region) items = items.map(it => (it.region ? it : { ...it, region: s.region }));
    const before = items.length;
    items = items.filter(it => it.date && it.url && it.title);
    const dropped = before - items.length;           // 日付・URL・表題が取れずに落ちた件数（0件成功の兆候）
    items.sort((a,b)=> b.date.localeCompare(a.date));
    // rss-indexは複数フィードを束ねるため全件返す（各フィードは40件で制限済み）。単一ソースは40件に制限。
    return { ok:true, items: s.type==='rss-index' ? items : items.slice(0, 40), dropped, note: subNote };
  } catch(e){ return { ok:false, error:String(e.message||e), items:[], dropped:0, note: subNote }; }
}

// 新規分をSlackへ投稿（SLACK_WEBHOOK_URL が設定されている時のみ。新規ゼロなら送らない）
// RSS 2.0 フィードを生成（reg-monitor-site/feed.xml）。
// 目的: 利用者が各自のSlack（公式RSSアプリ /feed subscribe <url>）・Teams・Feedly等で、サーバ秘密情報なしに更新を購読できるようにする。
// pubDate=detectedAt（当方が新着検知した時刻）＝購読側で「新着」として通知される。最新検知順に最大60件。
function buildFeed(store){
  const xe = s => (s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
  const SHORT = { '日本取引所グループ':'JPX' };
  const SELF = 'https://finoject.github.io/finoject-reg-monitor/feed.xml';
  const items = store.items.slice()
    .sort((a,b)=> (b.detectedAt||'').localeCompare(a.detectedAt||'') || (b.date||'').localeCompare(a.date||''))
    .slice(0, 60);
  // new Date('不正値').toUTCString() は例外を投げず 'Invalid Date' を返すので、try/catch では防げない。
  // 妥当性を明示的に確かめてからでないと <pubDate>Invalid Date</pubDate> を配信してしまう。
  const rfc822 = iso => { const d = new Date(iso); return isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString(); };
  const entries = items.map(it=>{
    const ag = SHORT[it.agency] || it.agency || '';
    const refs = (it.lawrefs && it.lawrefs.length)
      ? '　関連法令: ' + [...new Set(it.lawrefs.map(r=>(r.label||'').replace(/\s*第.+$/,'')))].slice(0,4).join('、')
      : '';
    const desc = `[${ag}]${it.date?(' '+it.date):''}${it.updated?'（更新）':''}${refs}`;
    return `    <item>
      <title>${xe('['+ag+'] '+(it.title||''))}</title>
      <link>${xe(it.url)}</link>
      <guid isPermaLink="false">${xe(it.url)}</guid>
      <pubDate>${rfc822(it.detectedAt || it.date)}</pubDate>
      <category>${xe(ag)}</category>
      <description>${xe(desc)}</description>
    </item>`;
  }).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>finoject Financial Regulation Watch</title>
    <link>https://finoject.github.io/finoject-law-viewer/</link>
    <atom:link href="${SELF}" rel="self" type="application/rss+xml"/>
    <description>金融庁・日本銀行・JPX・日本証券業協会・日本暗号資産等取引業協会・日本公認会計士協会・警察庁（JAFIC）の新着公表物（関連法令付き）。日本国内の公表物のみ。finoject提供・非公式。</description>
    <language>ja</language>
    <lastBuildDate>${rfc822(store.generatedAt || new Date().toISOString())}</lastBuildDate>
${entries}
  </channel>
</rss>
`;
  fs.writeFileSync(FEED_OUT, xml, 'utf8');
  console.log('RSS書き出し: ' + items.length + '件 -> ' + FEED_OUT);
}

async function postSlack(addedItems){
  const hook = process.env.SLACK_WEBHOOK_URL;
  if (!hook || !addedItems.length) return;
  const esc = s => (s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const SHORT = { '日本取引所グループ':'JPX' };
  const order = WATCH_SITES.map(s=>s.name);
  const jst = new Date(Date.now()+9*3600000);
  const dateStr = `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth()+1)}-${pad(jst.getUTCDate())}`;
  const CAP = 60;                       // 安全のため1通あたり最大件数
  const capped = addedItems.slice(0, CAP);
  const byAg = {};
  for (const it of capped){ (byAg[it.agency]=byAg[it.agency]||[]).push(it); }
  let text = `:bell: *finoject Financial Regulation Watch｜本日の新着 (${dateStr})* — ${addedItems.length}件`;
  for (const ag of order){
    const list = byAg[ag]; if (!list || !list.length) continue;
    text += `\n\n*${esc(SHORT[ag]||ag)}* (${list.length})`;
    for (const it of list){ text += `\n• <${it.url}|${esc(it.title)}>${it.updated?' :arrows_counterclockwise:(更新)':''}`; }
  }
  if (addedItems.length > CAP) text += `\n\n…ほか ${addedItems.length - CAP} 件`;
  text += `\n\nfinoject Financial Regulation Deck（本日の更新・条文・規制動向を1画面で）: https://finoject.github.io/finoject-law-viewer/`;
  try {
    const r = await fetch(hook, { method:'POST', headers:{'Content-Type':'application/json; charset=utf-8'}, body: JSON.stringify({ text }) });
    console.log('Slack投稿: ' + (r.ok ? 'OK' : 'HTTP '+r.status));
  } catch(e){ console.log('Slack投稿 失敗: ' + (e.message||e)); }
}

// ---- 関連ニュース：Yahoo!ニュース検索から見出し＋直リンクを取得（法令ビューアの規制動向枠に補足表示）----
// Yahoo記事は直URL(news.yahoo.co.jp/articles/…)なので、プロキシ経由で画面内に差し込み表示できる。
// （Googleニュース検索のRSSはリダイレクトURLで実記事に解決できず埋め込み不可のため、Yahoo検索に変更）
async function yahooNews(q){
  const url = 'https://news.yahoo.co.jp/search?p=' + encodeURIComponent(q) + '&ei=utf-8';
  // 取得失敗を空配列で返すと、呼び出し側が「検索結果0件」と区別できない。
  // 区別できないと、障害の回に前回値を残すべきかどうかを判断できない（空で上書きしてしまう）。
  const html = await get(url);
  const $ = cheerio.load(html); const out=[]; const seen=new Set();
  $('.newsFeed_list li').each((i, li) => {
    const a = $(li).find('a[href*="/articles/"]').first();
    let href = a.attr('href'); if (!href) return;
    href = href.split('?')[0].split('#')[0];
    if (seen.has(href)) return; seen.add(href);
    const full = clean(a.text());
    const title = (full.split(/[……]/)[0] || full).trim();   // Yahooは「見出し…要約 媒体」。…の前が見出し
    if (!title || isNewsNoise(title)) return;
    // 日本以外の国の当局・政府の話は入れない（2026-12-01 三根さん指示）。
    // 関連ニュースは法令名でのYahoo検索なので、日本の法令で引いても他国当局の記事が混ざる。
    if (isForeignNews(title)) return;
    // 日付はYahoo検索結果から確実に取れない（古い記事を当年と誤認する）ため付けない＝記事内で確認できる
    out.push({ title, url: href, source:'Yahoo', date:'' });
  });
  return out;
}
// 各文書(law_id)分の関連ニュースを取得。クエリは重複するので一意クエリだけ叩いて結果を共有する。
async function fetchLawNews(){
  const out = {};
  const q2ids = {};
  for (const [id,q] of Object.entries(NEWS_QUERY)){ (q2ids[q]=q2ids[q]||[]).push(id); }
  let qOk = 0, qFail = 0;
  for (const [q,ids] of Object.entries(q2ids)){
    let news = [];
    // ★その法令の話になっていない記事は入れない（2026-12-01 三根さん指示）。
    // 絞ってから6件に切る。先に切ると、関係ある記事が下位にあったときに落ちる。
    try { news = dedupeNews(await yahooNews(q)).filter(n => isTopicalNews(q, n.title)).slice(0, 6); qOk++; }
    catch (e){ qFail++; console.error(`  関連ニュース取得失敗 (${q}): ${e.message||e}`); }
    for (const id of ids) out[id] = news;
  }
  console.log('関連ニュース取得(Yahoo): ' + Object.keys(out).filter(k=>out[k].length).length + '/' + Object.keys(out).length + ' 文書分');
  // 「取得は全部成功したが結果が0件」と「取得自体が落ちて0件」を呼び出し側が区別できるようにする。
  // 区別しないと、前者でも前回値を維持し続けて古い情報が永久に消えなくなる。
  return { ok: qFail === 0, data: out };
}

// ---- 国会の審議状況：衆議院 議案一覧から、対象法令に関する法律案のステータスを取得 ----
// menu.htm（最新国会回次）の各行に 件名／審議状況（例「衆議院で審議中」「成立」）／経過リンク が揃っている。
// 件名を法令名辞書(matchLaws)で当てて、対象法令(法律)に紐付ける。data.json の store.dietbills[law_id] に格納。
async function fetchDietBills(){
  const out = {};
  const MENU = 'https://www.shugiin.go.jp/internet/itdb_gian.nsf/html/gian/menu.htm';
  let html = '';
  try {
    const r = await fetch(MENU, { headers:{ 'User-Agent':UA, 'Accept-Language':'ja' }, signal: AbortSignal.timeout(25000) });
    html = new TextDecoder('shift_jis').decode(await r.arrayBuffer());      // 衆議院サイトはShift_JIS
  } catch(e) {
    try { const b = execFileSync('curl', ['-sL','--max-time','30','-A',UA, MENU], { encoding:'buffer', maxBuffer: 50*1024*1024 });
          html = new TextDecoder('shift_jis').decode(b); } catch(_) { return { ok:false, data: out }; }
  }
  if (!html) return { ok:false, data: out };
  const session = (html.match(/第(\d+)回国会/)||[])[1] || '';
  const base = 'https://www.shugiin.go.jp/internet/itdb_gian.nsf/html/gian/';
  const $ = cheerio.load(html);
  $('tr').each((i, tr) => {
    const tds = $(tr).find('td'); if (tds.length < 5) return;
    const name = clean($(tds[2]).text());
    if (!name || !/法律案/.test(name)) return;                              // 法律案の行のみ
    const status = clean($(tds[3]).text());
    const link = $(tds[4]).find('a[href*="keika"]').attr('href');
    const url = link ? abs(link, base) : MENU;
    const ids = [...new Set(matchLaws(name, true).map(r => r.id))];         // 件名を法令名で厳格マッチ→対象法令(法律)に紐付け
    for (const id of ids){ (out[id] = out[id] || []).push({ session, name, status, url }); }
  });
  const n = Object.values(out).reduce((a,b)=>a+b.length,0);
  console.log(`国会議案(第${session}回): 対象法案 ${n}件 / ${Object.keys(out).length}法令分`);
  return { ok:true, data: out };
}

// ---- 法令連携：各itemに lawrefs（参照法令＋条＋種別）を付与 ----
// 見出しだけで判る分は常に算出。worthFetchingな新規itemは本文/PDFまで読んで精度を上げる。
// 1回の巡回での本文取得数は上限を設け（クロール負荷の抑制）、未処理分は次回以降に回す。
const MAX_FETCH_PER_RUN = 40;
const ENRICH_VERSION = 3;   // 法令照合ロジックを更新したら +1。既存itemも一度だけ再enrichして修正を反映（2026-06-19: 日本語内空白の正規化）
const BODY_CACHE = new Map();   // この巡回中に取得した本文を url→text でキャッシュ（enrichとaiSummarizeで二重取得を避ける）
async function enrichItems(items){
  let fetched = 0, fromBody = 0;
  for (const it of items){
    if (it.enriched && it.enrichV === ENRICH_VERSION) continue;   // 処理済み かつ 現行ロジック版なら再処理しない
    // 海外は日本の法令照合の対象外。本文取得の枠(MAX_FETCH_PER_RUN)も食わせない。
    if (it.region === 'overseas'){ it.enriched = new Date().toISOString(); it.enrichV = ENRICH_VERSION; continue; }
    // 取得上限に達した回でも、未処理(版違い含む)は次回に回す（下のelseで continue。enrichedは更新しない）
    const titleRefs = buildLawrefs(it.title || '');
    let refs = titleRefs;
    const needFetch = worthFetching(it.title || '') && fetched < MAX_FETCH_PER_RUN;
    if (needFetch){
      fetched++;
      const body = await fetchBodyText(it.url);
      if (body) BODY_CACHE.set(it.url, body);   // aiSummarizeで本文として再利用（二重取得回避）
      if (body){
        const full = buildLawrefs((it.title||'') + '\n' + body);
        // 本文の方が情報量が多いので、条番号付き or より多くの法令を拾えたら採用
        if (full.length && (full.some(r=>r.art) || full.length >= titleRefs.length)){ refs = full; if(full.length>titleRefs.length||full.some(r=>r.art)) fromBody++; }
      }
    } else if (!worthFetching(it.title||'')){
      // 取得不要（株価・統計等）。見出し一致が無ければ法令連携なしで確定
    } else {
      // 取得上限に達した → 今回は見出しのみ。次回再処理できるよう enriched を立てない
      if (titleRefs.length) it.lawrefs = titleRefs;
      continue;
    }
    if (refs.length) it.lawrefs = refs; else delete it.lawrefs;
    it.enriched = new Date().toISOString();
    it.enrichV = ENRICH_VERSION;
  }
  console.log(`法令連携: 本文取得 ${fetched}件 / うち本文で精度向上 ${fromBody}件 / lawrefs付与 ${items.filter(i=>i.lawrefs&&i.lawrefs.length).length}件`);
}

// ---- AI要点の事前生成（巡回時にWorker /ai でClaude要約を作り data.json に保存。一覧カードに即表示用）----
// 公開本文を取得できた更新を対象に、1件ずつ生成してキャッシュ（新着・要再試行に限定）。
// APIキーはWorker側のsecretにあり、ここ(reg-monitorリポジトリ/Actions)には置かない。
const AI_BASE = process.env.AI_ENDPOINT || 'https://finoject-proxy.kimihiro-mine.workers.dev/ai';
const AI_SUM_VERSION = 3;            // 要点プロンプト/様式を変えたら +1（既存も一度だけ再生成）。v2=本文を渡して具体化(2026-06-19)／v3=URL自体がPDFでも本文抽出＋法令紐づきが無くても本文があれば要約(2026-06-22)
// ★中身が日々入れ替わる一覧ページ。恒久URLなので「見出しの件」と本文が対応しない。
//   2026-12-11 実測：この2本から拾った2件は、どちらも別銘柄の要約になっていた
//   （スバル興業(9632)の見出しにサツドラ(3544)の6月の事象／三井化学(4183)の見出しに7630）。
const ROTATING_LIST = /\/markets\/equities\/[a-z]+\/index\.html?$/i;
// ★JPXの「市場・上場・商品」配下の一覧ページ（index.html か / で終わるもの）も同じ扱い。
//   2026-12-14 実測：TOKYO PRO Market の新規上場一覧（tpm/issues/index.html）で、
//   ランドピア（716A）の見出しに PRO HOLDINGS（594A）の6月の要約が残っていた。
//   同じ形でダブル・スコープ（市場区分変更一覧）・GROWTH VERSE（新規上場一覧）・OSEの制限値幅にも旧要約が残っていた。
//   一覧は見出しの件と本文が対応しないので、個別資料を照合できるまで要約しない。
//   さらに 02.html・03.html・01.html の形の常設ページも差し替え型だった（Codexの実データ確認）：
//   国債先物の受渡適格銘柄一覧（12/4の見出しに7/3の要約）、規則改正新旧対照表（6/9の行と2/12の行の内容が混ざる）など。
//   JPXで1件ごとの資料は /news/ か /corporate/news/ の下にあるか、PDF等の文書ファイル。それ以外は常設ページ＝一覧扱い。
const JPX_HOST = /^https?:\/\/(www\.)?jpx\.co\.jp\//i;
const JPX_ITEM_PATH = /^https?:\/\/(www\.)?jpx\.co\.jp\/(corporate\/)?news\//i;
const JPX_NEWS_INDEX = /^https?:\/\/(www\.)?jpx\.co\.jp\/(corporate\/)?news(\/[^?#]*)?(\/index\.html?|\/)([?#].*)?$/i;   // news配下でも一覧そのもの
const DOC_FILE = /^[^?#]*\.(pdf|xlsx?|csv|zip|docx?|pptx?)([?#].*)?$/i;   // 拡張子はパス部だけで見る（クエリ内の .pdf に釣られない）
function isJpxStandingPage(url){
  const u = String(url || '');
  if (!JPX_HOST.test(u) || DOC_FILE.test(u)) return false;
  return !JPX_ITEM_PATH.test(u) || JPX_NEWS_INDEX.test(u);
}
function isRotatingList(url){ return ROTATING_LIST.test(url || '') || isJpxStandingPage(url); }

// ★要約は「どの見出し・日付に対して作ったか」を一緒に持つ（aiSumFor）。
//   同じURLのまま見出しや日付が変わったら、その要約は別の件のもの＝捨てる。
//   aiSumFor を持たない既存の要約は、更新（updated）を経たものだけ照合できないので捨てる。
function aiSumKey(it){ return String(it.title || '') + '|' + String(it.date || ''); }
function dropAiSummary(it){
  delete it.aiSummary;
  delete it.aiSumV;
  delete it.aiSumFor;
  delete it.aiSummarySources;
  delete it.aiSummaryReviewedAt;
}
function clearAiRetry(it){
  delete it.aiSummaryAttempts;
  delete it.aiSummaryRetryAt;
  delete it.aiSummaryPauseUntil;
  delete it.aiSummaryErrorCode;
  delete it.aiSummaryRetryExhausted;
}
function resetAiSummary(it){
  clearAiRetry(it);
  dropAiSummary(it);
  delete it.aiSumSkip;
  delete it.aiSumSkipV;
  delete it.aiSummaryStatus;
  delete it.aiSummaryReason;
  delete it.aiSummaryAttemptedAt;
  delete it.aiSummaryHttpStatus;
}
function setAiSummaryState(it, status, reason){
  if (status === 'available' || status === 'excluded') {
    clearAiRetry(it);
    delete it.aiSummaryHttpStatus;
  }
  it.aiSummaryStatus = status;
  it.aiSummaryReason = reason;
}
function aiSumStale(it){
  if (!Array.isArray(it.aiSummary)) return false;
  if (it.aiSumFor !== undefined) return it.aiSumFor !== aiSumKey(it);
  return it.updated === true;
}

// ★見出しに銘柄コードがあるのに、要約が別のコードしか挙げていない＝取り違え。
//   見出しにコードが無いもの（「制限値幅の拡大：2銘柄」等）は、要約が銘柄を挙げるのが正しいので対象外。
function aiSumCodes(text){
  const out = new Set();
  for (const m of String(text||'').match(/[（(]\d{4}[）)]/g) || []){
    const n = m.replace(/\D/g, '');
    // ★年号は銘柄コードではない。「報告書（2025）」のような題名が実在する（2026-12-11 実測）
    if (Number(n) >= 1900 && Number(n) <= 2099) continue;
    out.add(n);
  }
  return out;
}
function aiSumCodeMismatch(title, lines){
  const tc = aiSumCodes(title);
  if (!tc.size) return false;
  const sc = aiSumCodes((lines||[]).join(' '));
  if (!sc.size) return false;
  for (const c of sc) if (tc.has(c)) return false;
  return true;
}

const MAX_AI_PER_RUN = 20;           // 1巡回あたりの生成上限（コスト/レート制御＋本文取得の所要時間。未処理は次回以降に回る）
const MAX_AI_RETRIES_PER_RUN = 10;   // 新着と合わせても MAX_AI_PER_RUN を超えない
const MAX_AI_ATTEMPTS = 5;          // 同じ資料で初回 + 再試行4回。見出し・日付の変更で解除
const HOUR_MS = 3600000;
function aiAttempts(it){
  return Number.isSafeInteger(it.aiSummaryAttempts) && it.aiSummaryAttempts > 0
    ? it.aiSummaryAttempts : it.aiSummaryAttemptedAt ? 1 : 0;
}
function aiRetryTime(value, now){
  // Never copy free-form Worker text into data.json. Accept only bounded timestamps.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return 0;
  const ms = Date.parse(value);
  return ms > now && ms <= now + 32*24*HOUR_MS ? ms : 0;
}
function scheduleAiRetry(it, now, {pause = false, retryAt = 0, code} = {}){
  const attempts = aiAttempts(it);
  const deadline = retryAt || now + (2 ** Math.min(3, attempts - 1)) * HOUR_MS;
  if (code) it.aiSummaryErrorCode = code;
  // The shared pause also applies to fresh items arriving during the outage.
  // Persist it even on the last failed attempt for this document.
  if (pause) it.aiSummaryPauseUntil = new Date(deadline).toISOString();
  if (attempts >= MAX_AI_ATTEMPTS) it.aiSummaryRetryExhausted = true;
  else it.aiSummaryRetryAt = new Date(deadline).toISOString();
}
async function aiSummarize(items, testDeps = {}){
  const readBody = testDeps.fetchBodyText || fetchBodyText;
  const request = testDeps.fetch || fetch;
  const now = testDeps.now || (() => new Date());
  let made = 0, tried = 0, dropped = 0, consecutiveErrors = 0;
  const runStart = now().getTime();
  const paused = items.some(it => aiRetryTime(it.aiSummaryPauseUntil, runStart) > 0);
  // ★既存の誤要約の掃除は、生成の上限（MAX_AI_PER_RUN）より前に全件へかける。
  //   生成ループの中でやると、上限で break した後ろの項目に誤要約が残り続ける。
  for (const it of items){
    // 原資料を確認した要約は、同じ見出し・日付である限り生成モデル・様式の版更新でも保持する。
    if (it.aiSummaryReason === 'source-verified' && it.aiSumFor === aiSumKey(it) &&
        Array.isArray(it.aiSummary) && it.aiSummary.length &&
        Array.isArray(it.aiSummarySources) && it.aiSummarySources.length && it.aiSummaryReviewedAt){
      setAiSummaryState(it, 'available', 'source-verified');
      continue;
    }
    if (isRotatingList(it.url)){
      if (it.aiSummary){ dropAiSummary(it); dropped++; }
      it.aiSumSkip = 'rotating-list'; it.aiSumSkipV = AI_SUM_VERSION;
      setAiSummaryState(it, 'excluded', 'rotating-list');
      continue;
    }
    // 一覧判定を後で狭めたとき、一覧扱いの印が版縛りで残り続けないようにする
    if (it.aiSumSkip === 'rotating-list'){ delete it.aiSumSkip; delete it.aiSumSkipV; }
    // 古い要約を捨てたら、同じ版のスキップの印も解く（残すと作り直されない）
    if (aiSumStale(it)){ resetAiSummary(it); dropped++; }
    if (Array.isArray(it.aiSummary) && aiSumCodeMismatch(it.title, it.aiSummary)){
      dropAiSummary(it); dropped++;
      it.aiSumSkip = 'code-mismatch'; it.aiSumSkipV = AI_SUM_VERSION;
    }
    // 残った既存の要約に、いまの見出し・日付を結びつける。
    //   これは「以後に見出し・日付が変わったら捨てる」ための印で、要約の中身が正しいことの保証ではない
    if (Array.isArray(it.aiSummary) && it.aiSumFor === undefined) it.aiSumFor = aiSumKey(it);
    if (Array.isArray(it.aiSummary) && it.aiSummary.length && it.aiSumV === AI_SUM_VERSION){
      setAiSummaryState(it, 'available', it.aiSummaryReason === 'generated' ? 'generated' : 'summary-present');
    } else if (Array.isArray(it.aiSummary) && it.aiSummary.length){
      setAiSummaryState(it, 'pending', 'summary-version-refresh');
    } else if (it.aiSumSkip && it.aiSumSkipV === AI_SUM_VERSION){
      setAiSummaryState(it, 'excluded', it.aiSumSkip);
    } else if (isNoise(it.title)){
      setAiSummaryState(it, 'excluded', 'noise');
    } else if (it.region === 'overseas'){
      setAiSummaryState(it, 'excluded', 'overseas-policy');
    } else if (it.aiSummaryStatus === 'failed' && it.aiSummaryAttemptedAt){
      // Keep the last observed failure until this queued retry is actually attempted.
    } else if (it.aiSummaryStatus === 'pending' && it.aiSummaryReason === 'body-unavailable' && it.aiSummaryAttemptedAt){
      // Keep the last body-fetch result while deferring this item behind untried items.
    } else {
      // This invocation established that the item is in the eligible queue.
      // Items beyond the run limit remain explicitly pending for the next run.
      setAiSummaryState(it, 'pending', 'generation-queue');
    }
  }
  if (paused) {
    console.log('AI要点: 上流の再開待ち。本文取得・生成リクエストなし');
    return;
  }
  // Preserve display order in `items`. Work from a separately sorted list so fresh
  // candidates drain before previously attempted failures, which retry oldest-first.
  const queue = items.map((it, displayIndex) => ({ it, displayIndex }))
    .filter(({it}) => it.aiSummaryStatus === 'pending' || it.aiSummaryStatus === 'failed')
    .filter(({it}) => aiAttempts(it) < MAX_AI_ATTEMPTS && !it.aiSummaryRetryExhausted &&
      !aiRetryTime(it.aiSummaryRetryAt, runStart))
    .sort((a, b) => {
      const at = a.it.aiSummaryAttemptedAt ? Date.parse(a.it.aiSummaryAttemptedAt) : -Infinity;
      const bt = b.it.aiSummaryAttemptedAt ? Date.parse(b.it.aiSummaryAttemptedAt) : -Infinity;
      return at - bt || a.displayIndex - b.displayIndex;
    });
  const fresh = queue.filter(({it}) => !it.aiSummaryAttemptedAt);
  const retries = queue.filter(({it}) => !!it.aiSummaryAttemptedAt).slice(0, MAX_AI_RETRIES_PER_RUN);
  const workQueue = [];
  // Reserve one retry opportunity after every four fresh candidates while both
  // groups exist. Retry timestamps are refreshed when attempted, yielding round-robin retries.
  while (fresh.length && retries.length){
    workQueue.push(...fresh.splice(0, 4), retries.shift());
  }
  workQueue.push(...fresh, ...retries);
  for (const {it} of workQueue){                              // 表示順は変更せず、未試行優先＋定期再試行
    if (made >= MAX_AI_PER_RUN || tried >= MAX_AI_PER_RUN) break;   // 生成・試行の両方に上限（本文取得の負荷も抑制）
    if (isNoise(it.title)) { setAiSummaryState(it, 'excluded', 'noise'); continue; } // サイト保守通知等のノイズは要約しない
    // 海外はAI要約を作らない。週次レポートは一次情報(官報の原文)に当たって書く方針なので、
    // 材料にAIの要約を混ぜない。あわせて本文取得とAI生成の枠(MAX_AI_PER_RUN)を国内に残す。
    if (it.region === 'overseas') { setAiSummaryState(it, 'excluded', 'overseas-policy'); continue; }
    // ★一覧ページ由来は要約を作らない（既存の要約は上の掃除で全件から外してある）
    if (isRotatingList(it.url)) continue;
    // ★スキップは版で縛る。AI_SUM_VERSION を上げれば、取り違えで捨てたものも作り直す。
    //   こうしないと、一度の生成失敗が永久に要約なしを固定してしまう。
    if (it.aiSumSkip && it.aiSumSkipV === AI_SUM_VERSION) { setAiSummaryState(it, 'excluded', it.aiSumSkip); continue; }
    if (it.aiSumSkip){ delete it.aiSumSkip; delete it.aiSumSkipV; }
    if (Array.isArray(it.aiSummary) && it.aiSummary.length && it.aiSumV === AI_SUM_VERSION) continue;   // 生成済みは再生成しない。空配列は完了扱いにしない
    // 本文を取得（PDF含む）。法令紐づきが無い項目（日銀会見・講演・談話、当局の公表等）でも、本文が読めれば本文ベースで要約する。
    tried++;
    it.aiSummaryAttempts = aiAttempts(it) + 1;
    delete it.aiSummaryPauseUntil;
    delete it.aiSummaryRetryAt;
    delete it.aiSummaryErrorCode;
    it.aiSummaryAttemptedAt = now().toISOString();
    delete it.aiSummaryHttpStatus;
    let body = BODY_CACHE.get(it.url);
    if (body === undefined){ try { body = await readBody(it.url); } catch { body = ''; } if (body) BODY_CACHE.set(it.url, body); }
    if (!body?.trim()) {
      setAiSummaryState(it, 'pending', 'body-unavailable');
      scheduleAiRetry(it, now().getTime());
      continue;
    }
    try {
      const r = await request(AI_BASE, {
        method:'POST', headers:{ 'Content-Type':'application/json' },
        body: JSON.stringify({ task:'update', payload:{
          title: it.title||'', agency: it.agency||'', date: it.date||'',
          lawrefs: [...new Set((it.lawrefs||[]).map(x=>x.label))].slice(0,8),
          body: body.slice(0, 6000),                       // 本文抜粋（Worker側で具体的変更点を抽出）
        }}),
        signal: AbortSignal.timeout(40000),
      });
      if (!r.ok) {
        const status = Number.isInteger(r.status) && r.status >= 400 && r.status <= 599 ? r.status : 0;
        if (status) it.aiSummaryHttpStatus = status;
        setAiSummaryState(it, 'failed', 'api-http-error');
        let usageLimit = false, retryAt = 0;
        const failedAt = now().getTime();
        // Only consume the Worker contract. Never persist, print or forward error bodies.
        try {
          const err = await r.json();
          usageLimit = err?.code === 'usage_limit';
          if (usageLimit) retryAt = aiRetryTime(err.retry_at, failedAt);
        } catch {}
        const waitSeconds = Number(r.headers?.get?.('retry-after'));
        if (!retryAt && Number.isSafeInteger(waitSeconds) && waitSeconds > 0 && waitSeconds <= 32*86400)
          retryAt = failedAt + waitSeconds * 1000;
        consecutiveErrors++;
        const pause = usageLimit || !!retryAt || [401,403,429,502,504].includes(status) || consecutiveErrors >= 2;
        scheduleAiRetry(it, failedAt, { pause, retryAt, code: usageLimit ? 'usage_limit' : undefined });
        if (pause) break;
        continue;
      }
      const j = await r.json();
      const lines = Array.isArray(j?.lines)
        ? j.lines.filter(line => typeof line === 'string' && line.trim()).slice(0, 4).map(line => line.trim())
        : [];
      if (lines.length){
        consecutiveErrors = 0;
        if (aiSumCodeMismatch(it.title, lines)){     // ★取り違えは採用しない
          it.aiSumSkip = 'code-mismatch'; it.aiSumSkipV = AI_SUM_VERSION; setAiSummaryState(it, 'excluded', 'code-mismatch'); dropped++; continue;
        }
        dropAiSummary(it);
        it.aiSummary = lines;
        it.aiSumV = AI_SUM_VERSION;
        it.aiSumFor = aiSumKey(it);
        it.aiSummarySources = [it.url];
        setAiSummaryState(it, 'available', 'generated');
        made++;
      } else {
        setAiSummaryState(it, 'failed', 'empty-response');
        const pause = ++consecutiveErrors >= 2;
        scheduleAiRetry(it, now().getTime(), { pause });
        if (pause) break;
      }
    } catch(_){
      setAiSummaryState(it, 'failed', 'api-request-error');
      scheduleAiRetry(it, now().getTime(), { pause: true });
      break;
    }
  }
  console.log(`AI要点: 生成 ${made}件 / 試行 ${tried}件 / 破棄 ${dropped}件 / 保有 ${items.filter(i=>Array.isArray(i.aiSummary)).length}件`);
}

// 「巡回自体は回っているが中身が取れていない」種類の異常。ここで process.exitCode を立てると
// data.json のコミットも Pages 公開も止まってしまい（この回の正常な新着まで失う）、かえって害が大きい。
// 公開は通したうえで、健全性ファイルに残してワークフロー末尾のステップでジョブを失敗させる。
const HEALTH = path.join(__dirname, '.crawl-warnings');
const _warnings = [];
function warn(msg){
  _warnings.push(msg);
  console.log(`::warning::${msg}`);      // GitHub Actions の注釈として実行ログの先頭に出る
  console.error('健全性警告: ' + msg);
}
// 母艦が置いた控えを読む（2026-12-10 追加）
//
// ★なぜ要るか：JICPAが GitHub Actions のランナーを HTTP 403 で弾く。母艦からは200で読める。
//   母艦が1時間ごとに cache/<名前>.xml と .meta.json を更新してコミットし、
//   ランナーは生の取得が0件だったときだけ、この控えを読む。
// ★取得時刻は .meta.json に書く。gitのcheckoutはファイルの更新時刻を保たないため、
//   mtime では古さを判定できない。
const CACHE_STALE_HOURS = 6;
function readCache(site){
  try {
    const xml = path.join(__dirname, site.cacheFile);
    if (!fs.existsSync(xml)) return null;
    const body = fs.readFileSync(xml, 'utf8');
    const items = (site.type === 'rss' ? parseRSS(body, site.name, site.url, site)
                                       : parseHTML(body, site.name, site.url, site))
                  .filter(it => it.date && it.url && it.title);
    let fetchedAt = null, staleHours = null;
    const meta = xml.replace(/\.xml$/, '.meta.json');
    if (fs.existsSync(meta)) {
      try {
        const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
        fetchedAt = m.fetchedAt || null;
        if (fetchedAt) {
          const t = Date.parse(fetchedAt);
          if (!Number.isNaN(t)) staleHours = (Date.now() - t) / 3600000;
        }
      } catch(e){ /* 控えは読めているので、時刻が読めないだけでは落とさない */ }
    }
    return { items: items.slice(0, 40), fetchedAt, staleHours };
  } catch(e){
    console.error('控えの読み取りに失敗: ' + (e.message || e));
    return null;
  }
}

function writeHealth(){
  try { if (_warnings.length) fs.writeFileSync(HEALTH, _warnings.join('\n') + '\n', 'utf8');
        else if (fs.existsSync(HEALTH)) fs.unlinkSync(HEALTH); } catch(e){ console.error('健全性ファイルの書き出しに失敗: ' + (e.message||e)); }
}

async function main(){
  let store = { generatedAt:null, items:[] };
  if (fs.existsSync(OUT)) {
    // 解析できないときに黙って空から始めると、この回の数件だけで data.json を上書きし
    // 蓄積を全て失う。読めない＝異常なので落とす。前回のファイルはそのまま残る。
    let raw;
    try { raw = fs.readFileSync(OUT,'utf8'); }
    catch(e){ throw new Error(`${OUT} を読めません（蓄積を失わないため中止）: ${e.message}`); }
    try { store = JSON.parse(raw); }
    catch(e){ throw new Error(`${OUT} がJSONとして壊れています（蓄積を失わないため中止・ファイルは変更しません）: ${e.message}`); }
    if (!store || typeof store !== 'object' || !Array.isArray(store.items)) {
      throw new Error(`${OUT} の items が配列ではありません（蓄積を失わないため中止・ファイルは変更しません）`);
    }
  }
  store.items = store.items.filter(it => !isNoise(it.title));  // 既に蓄積済みのノイズ項目も毎回除去（恒久クリーンアップ）
  // ★日本以外の国の項目は Watch に置かない（2026-12-01 三根さん指示）。
  // 2026-11-27〜12-01 に溜まった海外7機関＋米国連邦官報の分も、ここで毎回取り除く。
  const droppedOverseas = store.items.length;
  store.items = store.items.filter(it => !isOverseasItem(it));
  if (droppedOverseas !== store.items.length) {
    console.log(`  海外の項目を ${droppedOverseas - store.items.length}件 取り除きました（Watchは国内のみ）`);
  }
  // 初回はbaseline取得のみ（大量投稿を防ぐ）。★ノイズと海外を落とした「後」で数える。
  // 先に数えると、中身が海外だけだった回を「初回ではない」と誤判定する。
  const firstRun = !store.items.length;
  const byUrl = new Map(store.items.map(it=>[it.url, it]));   // URL→既存レコード
  const nowIso = new Date().toISOString();
  const report=[]; const addedItems=[]; let okSites=0;
  const prevBySite = {};                              // 機関ごとの前回蓄積件数（0件成功の判定材料）
  for (const it of store.items) prevBySite[it.agency] = (prevBySite[it.agency]||0) + 1;
  const zeroSites = [];
  for (const s of WATCH_SITES){
    const res = await crawlSite(s);
    if (res.ok) okSites++;
    // 「HTTP 200 だがパース0件」は例外にならないので、ここで異常として拾う。
    // 蓄積が既にある機関が突然0件になるのは、サイト構造変更・bot対策画面・エラーページのいずれか。
    if (res.ok && res.items.length === 0 && (prevBySite[s.name]||0) > 0) zeroSites.push(s.name);
    const extra = (res.dropped ? ` / 日付等が取れず除外 ${res.dropped}件` : '') + (res.note || '');
    report.push(`${s.name}: ${res.ok?res.items.length+'件'+extra:'失敗('+res.error+')'}`);
    // 機関を増やした回に、その機関の既存分を一気にSlackへ流さない。
    // 蓄積が1件も無い機関は、この回は「baseline」として蓄積だけし、通知しない（2026-11-27 海外7機関の追加時）。
    const siteIsNew = !(prevBySite[s.name] > 0);
    if (siteIsNew && res.ok && res.items.length) console.log(`  ${s.name}: 初回のため ${res.items.length}件を蓄積のみ（通知しない）`);
    for (const it of res.items){
      if (isNoise(it.title)) continue;             // 無価値なノイズ（ページ更新通知等）は追加しない
      // ★二重の歯止め。上の恒久クリーンアップは「蓄積済み」を掃除するだけで、
      // この回に取ってきた分は通さない。巡回対象が誤って SITES に戻されても、ここで止まる。
      if (isOverseasItem(it)) continue;            // 日本以外の国は Watch に入れない
      const prev = byUrl.get(it.url);
      if (!prev){                                  // 新規URL
        const rec={ ...it, detectedAt: nowIso }; delete rec.dateSrc;   // dateSrcは判定用。data.jsonには残さない
        store.items.push(rec); byUrl.set(it.url, rec);
        if (!siteIsNew) addedItems.push(rec);
      } else if (it.date && it.dateSrc !== 'url-clamped' && (!prev.date || it.date > prev.date)){
        // 同一URLだがサイトの日付が新しい＝定例レポート等の更新。日付/タイトルを更新し「更新」として再浮上。
        // 巡回日に丸めた日付(url-clamped)は毎日前に進むので、ここで拾うと同じ項目が毎日「更新」として再浮上する。
        prev.date = it.date; if(it.title) prev.title = it.title; prev.detectedAt = nowIso; prev.updated = true;
        delete prev.enriched;                        // タイトル更新の可能性 → 法令連携を再算出
        // ★旧要約は前の件のもの。見出し・日付が変わったら捨て、要約の版縛りのスキップも解く（2026-12-14）
        resetAiSummary(prev);
        addedItems.push(prev);
      } else if (it.dateSrc === 'row' && it.date && prev.date && it.date < prev.date){
        // 一覧の行に書かれた公表日が、蓄積済みの日付より前＝以前にURLの8桁（審議会の開催日）を
        // 公表日として取り込んでいた分。取得元の権威ある日付なので黙って下方修正する。
        // 新着でも更新でもないので addedItems に積まない＝Slackへ再通知しない。
        prev.date = it.date;
        // ★日付が変わったので旧要約は照合できない。通知はせず、要約とスキップの印だけ捨てて作り直させる（2026-12-14 Codex指摘）
        resetAiSummary(prev);
      }
    }
  }
  // 全機関の取得に失敗した回は、ここで打ち切る。
  // 判定を書き出しの後に置くと、items は残っても generatedAt が失敗回の時刻へ進み、
  // lawnews は全法令が空配列、dietbills は空オブジェクトで上書きされる（補助取得も
  // 同じ障害で空を返すため）。利用側からは「最新の巡回で何も無かった」と誤読される。
  if (okSites === 0) {
    console.log('=== 巡回結果 ==='); report.forEach(r=>console.log(' - '+r));
    console.error(`巡回失敗: ${WATCH_SITES.length}機関すべての取得に失敗しました。${OUT} は一切変更していません`);
    process.exitCode = 1;
    return;
  }
  // 蓄積があるのに今回0件だった機関は、取得は成功していても中身が取れていない。
  // 保存は続けるが（他機関の新着を落とさないため）、非ゼロ終了でワークフローを失敗させて気づけるようにする。
  if (zeroSites.length) warn(`${zeroSites.join('・')} は蓄積があるのに今回0件でした（サイト構造変更・エラーページの疑い）`);
  await enrichItems(store.items);                    // 法令ビューア連携用に lawrefs を付与（本文/PDFも解析）
  // 補助データは毎回まるごと置換される。取得が落ちた回は空で返るため、そのまま代入すると
  // 前回まで溜まっていた lawnews / dietbills が空で消える（主フィードが1機関でも成功していれば
  // 全滅ガードは通ってしまう）。中身が取れた回だけ差し替え、取れなければ前回値を残す。
  // 「取得が落ちて空」だけを前回値で埋める。「取得は成功したが本当に0件」（国会閉会で議案が
  // 無い等）まで前回値で塗り替えると、古い情報が永久に消えなくなる（gemini の再レビュー指摘）。
  const keepIfFailed = (label, res, prev) => {
    const count = o => (o && typeof o === 'object') ? Object.values(o).filter(v => Array.isArray(v) ? v.length : v).length : 0;
    if (res.ok) return res.data;                         // 取得成功＝0件でもそれが事実
    const pcount = count(prev);
    if (count(res.data) === 0 && pcount > 0){ warn(`${label}: 取得に失敗したため前回値を維持しました（${pcount}件）`); return prev; }
    warn(`${label}: 取得に一部失敗しました`);
    return res.data;
  };
  store.lawnews   = keepIfFailed('lawnews',   await fetchLawNews(),   store.lawnews);     // 各法令の関連ニュース（指定ソースの見出し＋リンク）
  // ★取得に失敗した回は前回値をそのまま残すため、ここでも日本以外の国の記事を落とす。
  // 落とさないと、以前に溜まった他国当局の記事が永久に残る（2026-12-01 三根さん指示）。
  {
    let removed = 0, offtopic = 0;
    for (const id of Object.keys(store.lawnews || {})){
      const before = (store.lawnews[id] || []).length;
      store.lawnews[id] = (store.lawnews[id] || []).filter(n => !isForeignNews(n && n.title));
      removed += before - store.lawnews[id].length;
      // その法令の話になっていない記事・読み物も、前回値に残っている分を取り除く。
      const mid = store.lawnews[id].length;
      store.lawnews[id] = store.lawnews[id].filter(n =>
        n && !isNewsNoise(n.title) && isTopicalNews(NEWS_QUERY[id], n.title));
      offtopic += mid - store.lawnews[id].length;
    }
    if (removed)  console.log(`  関連ニュースから日本以外の国の記事を ${removed}件 取り除きました`);
    if (offtopic) console.log(`  関連ニュースから法令と関係のない記事を ${offtopic}件 取り除きました`);
  }
  store.dietbills = keepIfFailed('dietbills', await fetchDietBills(), store.dietbills);   // 各法令に関する国会の法律案の審議状況（衆議院議案一覧）
  store.items.sort((a,b)=> (b.date||'').localeCompare(a.date||'') || (b.detectedAt||'').localeCompare(a.detectedAt||''));
  await aiSummarize(store.items);                     // AI要点を事前生成（一次資料が必要。試行上限あり・生成済みはスキップ）
  store.generatedAt = nowIso;
  store.sources = WATCH_SITES.map(s=>({name:s.name, url:s.url}));
  // 一時ファイルへ書いてから差し替える。writeFileSync は原子的でないため、
  // 20分のタイムアウト等で書き込み中に打ち切られると data.json が壊れて残る。
  // 一時名にPIDを入れる：同名だと、手動起動が定期実行と重なったとき片方が他方の
  // 一時ファイルを rename してしまう。失敗したら必ず消す（.tmp を残さない）。
  const tmp = `${OUT}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, OUT);
  } catch(e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  // RSSの書き出し失敗でSlack通知まで落とさない。落とすと、次回は同じURLが既存扱いになって
  // addedItems が0件になり、その回の新着通知が永久に失われる（feed失敗は一過性でも通知は戻らない）。
  try {
    buildFeed(store);                                 // RSS（誰でも各自のSlack/Teams/Feedlyで購読可能に）
  } catch(e) {
    console.error('RSS生成に失敗（data.json は更新済み・Slack通知は続行）: ' + (e && e.message || e));
    process.exitCode = 1;
  }
  console.log('=== 巡回結果 ==='); report.forEach(r=>console.log(' - '+r));
  console.log(`新規追加: ${addedItems.length}件 / 総蓄積: ${store.items.length}件 -> ${OUT}`);
  // 新規分をSlackへ（初回baselineは投稿しない）
  // ★2026-11-27 三根さん指示「そもそも、もうSlackに流さなくていいよ」。
  //   通知は止めた。RSS（feed.xml）と data.json への蓄積は続ける。
  //   戻すときは次の行のコメントを外す。
  // if (!firstRun) await postSlack(addedItems);
  // else console.log('初回baselineのためSlack投稿はスキップ');
  writeHealth();
}

// require されたときは main() を走らせない。回帰テストが本物の関数を叩けるようにするため。
// これが無いと、テスト側が同じ処理を書き写して検証することになり、
// 本番を壊してもテストが通る（実際に RSS日付の3件がその状態だった）。
// Replay only the existing summary queue. Do not change discovery timestamps,
// notifications, RSS, or crawler freshness. Use the same per-run and per-item caps.
async function summaryOnly(file = OUT, deps = {}){
  const before = fs.readFileSync(file, 'utf8');
  const store = JSON.parse(before);
  if (!Array.isArray(store?.items)) throw Error('要約対象の items が不正です');
  await aiSummarize(store.items, deps);
  const after = JSON.stringify(store, null, 2);
  if (after === before) return;
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, after, {encoding:'utf8', flag:'wx'});
    if (fs.readFileSync(file, 'utf8') !== before) throw Error('巡回と重複したため要約の反映を中止しました');
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}
async function deckOnly(){
  const store = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  for(const item of store.items){
    if(item.region==='overseas')continue;
    for(const ref of buildLawrefs(item.title)){
      if(!item.lawrefs?.some(r=>r.id===ref.id)) (item.lawrefs??=[]).push(ref);
    }
  }
  const news = await fetchLawNews();
  const bills = await fetchDietBills();
  if (!news.ok && !bills.ok) throw Error('Deck取得失敗');
  for (const [id, articles] of Object.entries(news.data)){
    if (articles.length || news.ok) (store.lawnews ??= {})[id] = articles.filter(n => !isForeignNews(n.title) && !isNewsNoise(n.title));
  }
  if (bills.ok) store.dietbills = bills.data;
  const tmp = `${OUT}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, OUT);
  } catch(e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
if (require.main === module) {
  if (process.argv.includes('--summary-only')) summaryOnly().finally(closeBrowser);
  else if (process.argv.includes('--deck-only')) deckOnly().finally(closeBrowser);
  else main();
}

// RETRY_WAITS_MS はテストが待ち時間を詰めるために公開する（配列の中身を差し替えて使う）。
// 本番で書き換えないこと。
module.exports = { summaryOnly, closeBrowser, isRotatingList, aiSumStale, aiSumKey, aiSummarize, ymdJst, ymdUtc, isoFromRSSDate, isNoise, isRegulatoryContext, titleClean, findDate, abs, parseRSS, parseHTML, parseFSA, discoverFsaMenus, fetchFedReg, SITES, WATCH_SITES, isOverseasItem, crawlSite, RETRY_WAITS_MS };
