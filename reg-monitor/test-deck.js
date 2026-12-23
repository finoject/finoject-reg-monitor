const assert = require('node:assert/strict');
const {LAW_DICT, matchLaws, NEWS_QUERY, isTopicalNews}=require('./enrich');
const ids = ["405M50000040014", "348M50000040005", "405M50000040022", "418AC0000000108", "416M60000002107", "318AC0000000043", "355M50000040044", "410M50000040029", "505M60000440001", "503M60000002035", "413AC0000000075", "336AC0000000159"];
ids.push(...['fsa-aml', 'fsa-aml-faq', 'fsa-cyber', 'fsa-kantoku-shintaku', 'fsa-privacy', 'fsa-kantoku-kinsa']);
for(const id of ids){
  const {names}=LAW_DICT.find(v=>v.id===id);
  for(const name of names){
    assert.deepEqual(matchLaws(name+'の一部を改正する法律案',true).map(r=>r.id),[id],name);
    assert.ok(NEWS_QUERY[id] && isTopicalNews(NEWS_QUERY[id],name),name);
  }
}
