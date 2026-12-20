import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
const plugin=vm.runInNewContext(readFileSync(new URL('../src/index.js',import.meta.url),'utf8')+'\nglobalThis.meloxPlugin');
test('login only declares reviewed native transports; JS cannot accept credentials or submit sign-in',async()=>{
  const result=await plugin.uiPage({entry:'login'});
  assert.equal(result.template,'connection');
  assert.deepEqual(Array.from(result.controls,c=>c.value),["kugouQr"]);
  assert.ok(result.controls.every(c=>c.type==='nativeSignIn'));
  assert.equal(result.pollControl,undefined);
  await assert.rejects(plugin.uiAction({entry:'login',control:'commit',value:'no'}));
});
