// Fixed-data tests for summary status bookkeeping. No external requests are made.
const assert = require('assert');
const C = require('./crawler.js');

(async () => {
  const items = [];
  for (let i = 0; i < 22; i++) items.push({
    title: `金融規制に関する公表 ${i + 1}`,
    date: `2026-12-${String(25 - Math.floor(i / 10)).padStart(2, '0')}`,
    url: `https://example.invalid/item-${i + 1}.html`,
    region: 'japan',
    lawrefs: [{ label: '資金決済法' }],
  });
  const rotating = { title: 'JPX listing item', url: 'https://www.jpx.co.jp/listing/stocks/new/index.html', region: 'japan' };
  const overseas = { title: 'Overseas consultation', url: 'https://example.invalid/overseas', region: 'overseas' };
  const historicUnknown = { title: 'Old item without evidence', url: 'https://example.invalid/old', region: 'japan' };
  const codeMismatch = { title: 'Company update (1234)', url: 'https://example.invalid/code', region: 'japan', aiSummary: ['Company update (5678)'], aiSumV: 3, aiSumFor: 'Company update (1234)|2026-12-01', date: '2026-12-01' };
  items.push(rotating, overseas, historicUnknown, codeMismatch);

  let apiCalls = 0;
  await C.aiSummarize(items, {
    fetchBodyText: async () => 'fixed source text for test',
    fetch: async () => {
      apiCalls++;
      return { ok: true, json: async () => ({ lines: ['固定テスト本文に基づく要約'] }) };
    },
  });

  assert.strictEqual(apiCalls, 20, 'generation must retain the existing 20-item cap');
  assert.strictEqual(items.slice(0, 20).every(i => i.aiSummaryStatus === 'available' && i.aiSummaryReason === 'generated'), true);
  assert.strictEqual(items.slice(20, 22).every(i => i.aiSummaryStatus === 'pending' && i.aiSummaryReason === 'generation-queue'), true);
  assert.deepStrictEqual([rotating.aiSummaryStatus, rotating.aiSummaryReason, rotating.aiSumSkip], ['excluded', 'rotating-list', 'rotating-list']);
  assert.deepStrictEqual([overseas.aiSummaryStatus, overseas.aiSummaryReason], ['excluded', 'overseas-policy']);
  assert.deepStrictEqual([historicUnknown.aiSummaryStatus, historicUnknown.aiSummaryReason], ['pending', 'generation-queue']);

  const noBody = { title: 'Linked notice', date: '2026-12-27', url: 'https://example.invalid/no-body', region: 'japan', lawrefs: [{ label: '資金決済法' }] };
  let noBodyApiCalls = 0;
  await C.aiSummarize([noBody], {
    fetchBodyText: async () => ' ',
    fetch: async () => { noBodyApiCalls++; },
  });
  assert.strictEqual(noBodyApiCalls, 0, 'lawrefs must not substitute for original source text');
  assert.deepStrictEqual([noBody.aiSummaryStatus, noBody.aiSummaryReason], ['pending', 'body-unavailable']);
  assert.ok(noBody.aiSummaryAttemptedAt, 'body-unavailable results retain their latest attempt time');
  assert.deepStrictEqual([codeMismatch.aiSummaryStatus, codeMismatch.aiSummaryReason, codeMismatch.aiSumSkip], ['excluded', 'code-mismatch', 'code-mismatch']);

  const failed = { title: 'Financial regulation notice', date: '2026-12-27', url: 'https://example.invalid/fail', region: 'japan', lawrefs: [{ label: '資金決済法' }] };
  await C.aiSummarize([failed], { fetchBodyText: async () => 'fixed source', fetch: async () => ({ ok: false, status: 503 }) });
  assert.deepStrictEqual([failed.aiSummaryStatus, failed.aiSummaryReason], ['failed', 'api-http-error']);
  assert.strictEqual(failed.aiSummaryHttpStatus, 503);
  assert.ok(failed.aiSummaryAttemptedAt, 'API failures retain their latest attempt time');

  const prior = { title: 'A changed notice', date: '2026-12-27', url: 'https://example.invalid/prior', region: 'japan', aiSummary: ['old summary'], aiSumV: 3, aiSumFor: 'A changed notice|2026-12-26' };
  await C.aiSummarize([prior], { fetchBodyText: async () => 'fixed source', fetch: async () => ({ ok: true, json: async () => ({ lines: ['new summary'] }) }) });
  assert.deepStrictEqual([prior.aiSummary[0], prior.aiSummaryStatus, prior.aiSummaryReason], ['new summary', 'available', 'generated']);
  assert.deepStrictEqual(prior.aiSummarySources, [prior.url]);

  const reviewed = {
    title: 'Verified notice',
    date: '2026-12-27',
    url: 'https://example.invalid/reviewed',
    region: 'japan',
    aiSummary: ['内容を原資料で確認した要約'],
    aiSumV: 0,
    aiSumFor: 'Verified notice|2026-12-27',
    aiSummaryReason: 'source-verified',
    aiSummarySources: ['https://example.invalid/reviewed.pdf'],
    aiSummaryReviewedAt: '2026-12-27T04:30:00.000Z',
  };
  let verifiedRequests = 0;
  const body = async () => { verifiedRequests++; return ''; };
  await C.aiSummarize([reviewed], { fetchBodyText: body });
  assert.strictEqual(verifiedRequests, 0, 'a reviewed summary survives repeated crawls and version mismatches');
  assert.deepStrictEqual([reviewed.aiSummaryStatus, reviewed.aiSummaryReason], ['available', 'source-verified']);
  const updated = { ...reviewed, date: '2026-12-28' };
  await C.aiSummarize([updated], { fetchBodyText: body });
  assert.strictEqual(verifiedRequests, 1, 'a new edition at the same URL must be processed afresh');
  assert.strictEqual(updated.aiSummary, undefined);
  assert.strictEqual(updated.aiSummarySources, undefined);
  assert.strictEqual(updated.aiSummaryReviewedAt, undefined);
  assert.strictEqual(updated.aiSummaryReason, 'body-unavailable');

  const emptyResponse = { title: 'Blank summary', date: '2026-12-27', url: 'https://example.invalid/empty-response', region: 'japan' };
  await C.aiSummarize([emptyResponse], {
    fetchBodyText: async () => 'fixed source',
    fetch: async () => ({ ok: true, json: async () => ({ lines: [' ', null, {}] }) }),
  });
  assert.deepStrictEqual([emptyResponse.aiSummaryStatus, emptyResponse.aiSummaryReason], ['failed', 'empty-response']);

  const backlog = Array.from({ length: 24 }, (_, i) => ({
    title: `Backlog notice ${i}`,
    date: '2026-12-27',
    url: `https://example.invalid/backlog-${i}`,
    region: 'japan',
    lawrefs: [{ label: '資金決済法' }],
  }));
  const originalOrder = backlog.map(i => i.title);
  let retryOrder = [];
  let runNow = new Date('2026-12-27T01:00:00Z');
  let firstRunCalls = 0;
  await C.aiSummarize(backlog, {
    now: () => runNow,
    fetchBodyText: async () => 'fixed backlog source',
    fetch: async (_url, opts) => {
      firstRunCalls++;
      const p = JSON.parse(opts.body).payload;
      if (p.title === 'Backlog notice 0') return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ lines: ['fixed backlog summary'] }) };
    },
  });
  assert.strictEqual(firstRunCalls, 20, 'the existing 20-attempt cap is retained');
  assert.strictEqual(backlog[0].aiSummaryStatus, 'failed');
  assert.ok(backlog[0].aiSummaryAttemptedAt);
  assert.deepStrictEqual(backlog.map(i => i.title), originalOrder, 'display order remains unchanged');

  runNow = new Date('2026-12-28T01:00:00Z');
  await C.aiSummarize(backlog, {
    now: () => runNow,
    fetchBodyText: async () => 'fixed backlog source',
    fetch: async (_url, opts) => {
      const p = JSON.parse(opts.body).payload;
      retryOrder.push(p.title);
      return { ok: true, json: async () => ({ lines: ['fixed backlog summary'] }) };
    },
  });
  assert.deepStrictEqual(retryOrder, ['Backlog notice 20', 'Backlog notice 21', 'Backlog notice 22', 'Backlog notice 23', 'Backlog notice 0'], 'untried items precede the prior failure, which remains retryable');
  assert.deepStrictEqual(backlog.map(i => i.title), originalOrder, 'queue ordering does not alter display order');
  assert.strictEqual(backlog[0].aiSummaryStatus, 'available');
  assert.strictEqual(backlog[0].aiSummaryAttemptedAt, '2026-12-28T01:00:00.000Z');

  console.log('AI summary status fixed-data tests passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
