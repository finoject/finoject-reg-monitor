// test-*.js を全部走らせる（通信はすべて差し替え）。1つでも落ちたら終了コード1。
// test-mock-fetch.js と test-netstub.js は、ほかの試験が読み込む部品なので除く。
const fs = require('fs'), { spawnSync } = require('child_process');
const PARTS = ['test-mock-fetch.js', 'test-netstub.js'];
const files = fs.readdirSync(__dirname).filter(f => /^test-.*\.js$/.test(f) && !PARTS.includes(f)).sort();
if (files.length < 4) { console.error('試験のファイルが足りません: ' + files.join(', ')); process.exit(1); }
const ng = [];
// GitHub上の本物の認証に進まないよう、試験には渡さない
const env = { ...process.env };
for (const k of Object.keys(env)) if (/^(GITHUB_ACTIONS|ACTIONS_ID_TOKEN_REQUEST_.*)$/.test(k)) delete env[k];
for (const f of files) {
  const r = spawnSync(process.execPath, [f], { cwd: __dirname, env, encoding: 'utf8', timeout: 600000 });
  const ok = !r.error && r.signal === null && r.status === 0;   // 時間切れは終了コード0でも失敗
  console.log((ok ? 'ok   ' : 'FAIL ') + f);
  if (!ok) { ng.push(f); console.log(`${r.stdout || ''}${r.stderr || ''}${r.error || ''}`.slice(-4000)); }
}
console.log(`${files.length - ng.length} / ${files.length} files passed`);
process.exit(ng.length ? 1 : 0);
