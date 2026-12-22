import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const plugin = context.meloxPlugin;
const row = {FileHash:'a'.repeat(32), SongName:'保留重复成员', SingerName:'测试歌手', AlbumID:'9007199254740993', album_audio_id:'9007199254740995'};
const id = '9007199254741001';

test('private playlist detail preserves repeated tracks and does not use public catalog fallback', async () => {
  const host = {nativeCatalog:{kugouPlaylist(...args) {
    assert.deepEqual(args, []);
    return {summary:{id,title:'私库'}, windows:[{offset:0,rows:Array(50).fill(row)}, {offset:50,rows:Array(10).fill(row)}],total:60};
  }},http:{request() { throw Error('unexpected public catalog request'); }}};
  const detail = await plugin.playlistDetail(id, 2, 27, host);
  assert.equal(detail.summary.id, id);
  assert.equal(detail.tracks.items.length, 27);
  assert.equal(detail.tracks.items[0].id, row.FileHash.toUpperCase());
  assert.equal(detail.tracks.items.at(-1).albumTrackId, row.album_audio_id);
  assert.equal(detail.tracks.hasMore, true);
  assert.equal(detail.tracks.total, 60);
  await assert.rejects(plugin.playlistDetail(id, 2, 27, {...host,nativeCatalog:{kugouPlaylist() {
    return {summary:{id,title:'错位'},windows:[{offset:50,rows:[row]}]};
  }}}), {code:'CONFLICT'});
});

test('private library does not advertise a local list ID as a global reference', async () => {
  const rows = [{global_collection_id:id,listid:'2',listname:'有全局 ID'}, {listid:'3',listname:'仅有本地 ID'}];
  const host = {account:{id:'active',accountId:'21'},http:{request(req){
    assert.equal(req.credential,'active');
    return {status:200,body:JSON.stringify({status:1,data:{userid:'21',list:rows,total:2}})};
  }}};
  const result = await plugin.userPlaylists(1, 50, host);
  assert.equal(result.items[0].id, id);
  assert.equal(result.items[0].privateCollectionId, id);
  assert.equal(result.items[1].id, '3');
  assert.equal(result.items[1].privateCollectionId, undefined);
});
test('private V2 keeps duplicate positions and string identities, but does not invent editable member IDs',async()=>{
 const exact={...row,AlbumName:'专辑',durationMs:500,FileSize:100,HQFileSize:70,artworkUrl:'https://img.kugou.com/a.jpg',memberId:'untrusted',token:'never-export'};
 const batch={summary:{global_collection_id:id,listname:' 私库 ',artworkUrl:'https://img.kugou.com/a.jpg?q=secret'},
   total:120,windows:[{offset:50,rows:Array(50).fill(exact)},{offset:100,rows:Array(20).fill(exact)}]};
 let calls=0;
 const h={catalogRead:async(op,args)=>{assert.equal(op,'playlist.private.detail.v1');assert.deepEqual(Object.keys(args),[]);calls++;return {status:200,data:batch};},
   nativeCatalog:{kugouPlaylist:()=>assert.fail('unexpected V1')},http:{request:()=>assert.fail('unexpected HTTP')}};
 const out=await plugin.playlistDetail(id,2,61,h);assert.equal(calls,1);
 assert.equal(out.tracks.items.length,59);assert.equal(out.tracks.items[0].id,out.tracks.items.at(-1).id);assert.equal(out.tracks.hasMore,false);
 assert.equal(out.tracks.items[0].bestQuality,'high');assert.equal(out.tracks.items[0].durationMs,500);
 assert.equal(out.tracks.items[0].albumTrackId,row.album_audio_id);assert.equal(out.tracks.items[0].album.id,row.AlbumID);
 assert.equal(out.summary.artworkUrl,undefined);assert.equal(out.memberIds,undefined);assert.doesNotMatch(JSON.stringify(out),/untrusted|never-export/);
});
test('private V2 rejects partial windows, unsigned local list IDs, wrong identity and trailing pages',async()=>{
 const fresh=()=>({summary:{global_collection_id:id,listname:'Set'},total:80,windows:[{offset:0,rows:Array(50).fill(row)},{offset:50,rows:Array(30).fill(row)}]});
 for(const mutate of [b=>b.windows.pop(),b=>b.windows[0].rows.pop(),b=>b.windows[1].offset++,
   b=>{b.summary.listid=id;delete b.summary.global_collection_id;},b=>b.windows[1].global_collection_id='wrong',
   b=>b.windows.push({offset:100,rows:[]}),b=>b.total=-1,b=>b.windows[1].rows[0]={...row,AlbumID:9007199254740992}]) {
  const b=fresh();mutate(b);const h={catalogRead:async()=>({status:200,data:b}),http:{request:()=>assert.fail('no HTTP fallback')}};
  await assert.rejects(plugin.playlistDetail(id,1,75,h),{code:'CONFLICT'});
 }
 for(const [state,code] of [[null,'PERMISSION_DENIED'],[async()=>({status:403}),'LOGIN_REQUIRED'],[async()=>{throw {code:'CANCELLED'};},'CANCELLED']]){
   await assert.rejects(plugin.playlistDetail(id,1,75,{catalogRead:state,nativeCatalog:{kugouPlaylist:()=>assert.fail('no retry')}}),{code});
 }
});
