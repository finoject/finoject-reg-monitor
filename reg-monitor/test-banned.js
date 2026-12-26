// findBanned: 公開できる語の側だけを試す（もう1語はここにも書かない）
const assert = require('assert');
const { findBanned } = require('./chaindetective-weekly');
assert.strictEqual(findBanned('本文に相続の話が入った'), '相続');
assert.strictEqual(findBanned(''), null);
assert.strictEqual(findBanned('Chaindetective weekly: FinCEN / OFAC、トラベルルール finoject prospects'), null);
console.log('ok');
