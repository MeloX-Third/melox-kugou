import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
const plugin = vm.runInNewContext(readFileSync(new URL('../src/index.js',import.meta.url),'utf8')+'\nglobalThis.meloxPlugin');
const host = respond => ({storage:{get:async()=> '1'.repeat(32)},http:{request:async req => ({status:200,body:JSON.stringify({data:respond(new URL(req.url),req)})})}});
const row = i => ({audio_hash:'b'.repeat(32),audio_name:'曲'+i,album_audio_id:100+i,duration:205000});
test('wire offsets include invalid rows and do not discard repeated hashes',async()=>{
  const offsets=[];
  const result=await plugin.playlistDetail('abc',2,30,host((u,r)=>{
    if(r.method==='POST') return [{global_collection_id:'abc',listname:'歌单'}];
    const start=Number(u.searchParams.get('begin_idx')); offsets.push(start);
    return {total:61,info:Array.from({length:Math.min(61-start,50)},(_,i)=>i+start===40?{}:row(i+start))};
  }));
  assert.deepEqual(offsets,[0,50]);assert.equal(result.tracks.items.length,29);
  assert.equal(result.tracks.items.at(-1).albumTrackId,'159');assert.equal(result.tracks.items[0].durationMs,205000);
  assert.equal(result.tracks.hasMore,true);
});
test('search and artist details stay on separate allowed origins',async()=>{
  const artist={author_id:7,author_name:'乐队'};
  const h=host((url,req)=>{
    if(url.hostname==='gateway.kugou.com') {
      assert.equal(url.searchParams.get('keyword'),'中 & 文');assert.equal(req.headers['x-router'],'complexsearch.kugou.com');
      return {lists:[artist,artist],total:3};
    }
    assert.equal(url.hostname,'openapi.kugou.com');assert.equal(JSON.parse(req.body).author_id,'7');
    return req.headers['kg-tid']==='36'?artist:{items:[row(1)],total:1};
  });
  assert.equal((await plugin.searchArtists('中 & 文',1,2,h)).items.length,1);
  assert.equal((await plugin.artistDetail('7',1,10,h)).tracks.items[0].title,'曲1');
});

test('album detail requires an operation-bound session, never generic HTTP', async()=>{
  const trap={http:{request(){assert.fail('unexpected HTTP');}}};
  await assert.rejects(plugin.albumDetail('7',1,2,trap),{code:'PERMISSION_DENIED'});
  let calls=0;let tracks={total:2,items:[row(0),row(0)]};
  const ctx={...trap,async catalogRead(op,args){calls++;
    if(op==='album.info') {assert.deepEqual(Object.keys(args),['id']);return {status:200,data:[{album_id:'7',album_name:'Album'}]};}
    assert.equal(op,'album.tracks');assert.deepEqual({...args},{id:'7',page:1,pageSize:2});
    return {status:200,data:tracks};}};
  const got=await plugin.albumDetail('7',1,2,ctx);assert.equal(got.summary.id,'7');
  assert.equal(got.tracks.items.length,2);assert.equal(got.tracks.hasMore,false);
  await assert.rejects(plugin.albumDetail('7',0,2,ctx),{code:'INVALID_ARGUMENT'});
  assert.equal(calls,2);tracks={total:5,items:[]};
  await assert.rejects(plugin.albumDetail('7',1,2,ctx),{code:'CONFLICT'});
  await assert.rejects(plugin.albumDetail('8',1,2,ctx),{code:'NOT_FOUND'});
});
