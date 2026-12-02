import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {deflateSync} from 'node:zlib';
import test from 'node:test';
import vm from 'node:vm';

const context = vm.createContext({});
for (const file of ['../vendor/fflate.js', '../src/index.js']) {
  vm.runInContext(readFileSync(new URL(file, import.meta.url), 'utf8'), context);
}

test('KRC preserves authored word timings', async () => {
  const key = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
  const compressed = deflateSync('[1000,500]<0,200,0>你<200,300,0>好');
  const content = Buffer.concat([Buffer.from('krc1'), Buffer.from(compressed.map((byte, i) => byte ^ key[i % key.length]))]).toString('base64');
  const result = await context.meloxPlugin.lyrics({id: 'abcdef0123456789'.repeat(2)}, {http: {request({url}) {
    const parsed = new URL(url);
    if (parsed.pathname === '/search') return {status: 200, body: JSON.stringify({status: 200, candidates: [{id: '1', accesskey: 'test'}]})};
    assert.equal(parsed.searchParams.get('fmt'), 'krc');
    return {status: 200, body: JSON.stringify({status: 200, content})};
  }}});
  assert.deepEqual(JSON.parse(JSON.stringify(result.lines[0].syllables)), [
    {text: '你', startTimeMs: 1000, endTimeMs: 1200}, {text: '好', startTimeMs: 1200, endTimeMs: 1500},
  ]);
});
