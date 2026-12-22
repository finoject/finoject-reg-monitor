// 手動予備専用。トークンはログや環境ファイルに出さず、その回のプロセス内で使う。
const endpoint = 'https://finoject-proxy.kimihiro-mine.workers.dev';
async function getToken() {
  if (process.env.GITHUB_ACTIONS !== 'true' || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    throw Error('GitHub Actions id-token: write が必要です');
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', endpoint + '/briefing');
  const r = await fetch(url, {headers:{Authorization:'Bearer '+process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}, redirect:'error', signal:AbortSignal.timeout(15000)});
  if (!r.ok) throw Error('GitHub identity: HTTP '+r.status);
  const {value} = await r.json();
  if (!value) throw Error('GitHub identity missing');
  return value;
}
async function check() {
  const r = await fetch(endpoint+'/briefing/auth', {method:'POST', headers:{'x-briefing-token':await getToken()}, redirect:'error', signal:AbortSignal.timeout(20000)});
  if (r.status!==204) throw Error('Worker auth: HTTP '+r.status);
  console.log('Worker authentication OK (no generation or Slack post)');
}
if(require.main===module) check().catch(e=>{console.error(e.message);process.exitCode=1});
module.exports={getToken,endpoint};
