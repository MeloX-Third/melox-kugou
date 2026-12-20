import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
const plugin=vm.runInNewContext(readFileSync(new URL('../src/index.js',import.meta.url),'utf8')+'\nglobalThis.meloxPlugin');
function fixture(fail=false) {
  const calls=[];
  return {calls,account:{accountId:'7'},http:{async request(req){
    calls.push(req);assert.equal(req.credential,'active');
    if(req.url.includes('/v7/get_all_list')) return {status:200,body:JSON.stringify({status:1,data:{userid:7,list:[
      {global_collection_id:'33',specialid:33,name:'display only'}, {listid:'42',listname:'own',owner_id:'7'},
      {listid:'43',listname:'foreign',owner_id:'8'}]}})};
    if(fail) throw new Error('unknown outcome');
    return {status:200,body:'{"status":1}'};
  }}};
}
const item={id:'ab'.repeat(16),albumTrackId:'9007199254740993',title:'Quoted "title"'};
test('only native listid is writable; rejects display IDs and other owners',async()=>{
  const host=fixture(); const page=await plugin.writablePlaylists(1,20,host);
  assert.equal(page.items.length,1);assert.equal(page.items[0].id,'42');
  await assert.rejects(plugin.addTrackToPlaylist(item,'33',host));
  await assert.rejects(plugin.addTrackToPlaylist(item,'43',host));
  assert.ok(host.calls.every(c=>c.url.includes('/v7/get_all_list')));
});
test('append preflights once, preserves long IDs and never retries ambiguous failure',async()=>{
  const host=fixture(true);await assert.rejects(plugin.addTrackToPlaylist(item,'42',host),/unknown outcome/);
  assert.equal(host.calls.length,2);const write=host.calls[1];
  assert.match(write.url,/\/v6\/add_song\?/);assert.match(write.body,/"mixsongid":9007199254740993/);
  assert.ok(write.body.includes('{{var.tokenJson}}'));
});
