import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
const plugin=vm.runInNewContext(readFileSync(new URL('../src/index.js',import.meta.url),'utf8')+'\nglobalThis.meloxPlugin');
test('media policy returns only the permutation of authorized keys',async()=>{
  const options=[{key:'0',tier:'standard',bitrate:128000,score:110,codec:'aac',priority:0},
    {key:'1',tier:'high',bitrate:256000,score:150,codec:'mp3',priority:0}];
  const result=await plugin.mediaOrder('high',options);
  assert.deepEqual(Array.from(result.keys),['1','0']);assert.equal(options[0].key,'0');
  await assert.rejects(plugin.mediaOrder('high',[]));
});
