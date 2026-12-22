/* SPDX-License-Identifier: GPL-3.0-only */
(() => {
  const rows = value => Array.isArray(value) ? value : [];
  const validHash = value => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value);

  async function request(host, endpoint, params) {
    const query = Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
    const response = await host.http.request({ url: `${endpoint}?${query}`, headers: { Accept: 'application/json' } });
    if (response.status === 429) throw { code: 'RATE_LIMITED' };
    if (response.status < 200 || response.status >= 300) throw { code: 'NETWORK_REQUEST_FAILED' };
    const payload = JSON.parse(response.body);
    if (![1, 200].includes(Number(payload.status ?? 1)) || Number(payload.error_code ?? 0) !== 0) {
      throw { code: 'NETWORK_REQUEST_FAILED' };
    }
    return payload;
  }

  const qualityHints = [
    ['hiResolution', 1411200, ['ResFileSize', 'res_filesize', 'SuperFileSize', 'viper_atmos_filesize']],
    ['lossless', 1000000, ['SQFileSize', 'sq_filesize', 'FlacFileSize']],
    ['high', 320000, ['HQFileSize', 'hq_filesize']],
    ['standard', 128000, ['FileSize', 'filesize']],
  ];
  function searchQuality(row) {
    for (const [bestQuality, bestBitrate, fields] of qualityHints) {
      if (fields.some(field => Number.isSafeInteger(Number(row[field])) && Number(row[field]) > 0)) {
        return { bestQuality, bestBitrate };
      }
    }
    return {};
  }

  function track(row) {
    const hash = row?.FileHash ?? row?.Hash;
    if (!validHash(hash)) return null;
    const title = String(row.SongName ?? row.FileName ?? '').trim().slice(0, 1024);
    if (!title) return null;
    const artists = String(row.SingerName ?? '').split(/\s*[、/&,;；]\s*/).filter(Boolean).slice(0, 32);
    const durationMs = Math.round(Number(row.Duration) * (Number(row.Duration) > 10000 ? 1 : 1000));
    const album = String(row.AlbumName ?? '').trim().slice(0, 1024);
    const albumId = [row.AlbumID, row.album_id, row.albumid, row.album_info?.album_id]
      .map(value => String(value ?? '').trim()).find(value => /^[1-9][0-9]{0,18}$/.test(value));
    const albumTrackId = [row.album_audio_id, row.MixSongID, row.mixsongid, row.AlbumAudioID,
      row.Audioid, row.audio_id, row.audio_info?.audio_id]
      .map(value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value).trim() : '')
      .find(value => /^[1-9][0-9]{0,18}$/.test(value));
    return {
      id: hash.toUpperCase(), title,
      artists: (artists.length ? artists : ['未知歌手']).map(name => ({ name: name.slice(0, 512) })),
      ...(album ? { album: { name: album, ...(albumId ? { id: albumId } : {}) } } : {}),
      ...(albumTrackId ? { albumTrackId } : {}),
      ...searchQuality(row),
      ...(durationMs > 0 && durationMs <= 86400000 ? { durationMs } : {}),
    };
  }

  // Kugou's PC LRC endpoint returns base64-encoded UTF-8.
  function decodeBase64(value) {
    if (typeof value !== 'string' || !value || value.length > 160000) return [];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const encoded = value.replace(/\s/g, '').replace(/=+$/, '');
    if (!/^[A-Za-z0-9+/]*$/.test(encoded) || encoded.length % 4 === 1) return [];
    let pending = 0;
    let bits = 0;
    const bytes = [];
    for (const char of encoded) {
      pending = (pending << 6) | alphabet.indexOf(char);
      bits += 6;
      if (bits < 8) continue;
      bits -= 8;
      bytes.push((pending >>> bits) & 255);
    }
    return bytes;
  }

  function decodeUtf8(bytes) {
    try {
      return decodeURIComponent(Array.from(bytes, byte => '%' + byte.toString(16).padStart(2, '0')).join(''));
    } catch (_) { return ''; }
  }

  function parseKrc(value) {
    const bytes = decodeBase64(value);
    if (bytes.length < 10 || bytes.slice(0, 4).join(',') !== '107,114,99,49') return [];
    const key = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
    const compressed = Uint8Array.from(bytes.slice(4), (byte, index) => byte ^ key[index % key.length]);
    const limit = 128 * 1024;
    let raw;
    try {
      const decoded = globalThis.fflate.unzlibSync(compressed, { out: new Uint8Array(limit) });
      if (decoded.length >= limit) return [];
      raw = decodeUtf8(decoded);
    } catch (_) { return []; }

    const lines = [];
    let wordCount = 0;
    for (const row of raw.split(/\r?\n/)) {
      const line = /^\[(\d+),(\d+)\](.*)$/.exec(row.trim());
      if (!line) continue;
      const timeMs = Number(line[1]);
      let durationMs = Number(line[2]);
      if (timeMs > 86400000 || durationMs > 86400000 - timeMs) continue;
      const content = line[3];
      const markers = [...content.matchAll(/<(\d+),(\d+),\d+>/g)];
      const syllables = [];
      let previousStart = timeMs;
      for (const [index, marker] of markers.entries()) {
        const text = content.slice(marker.index + marker[0].length, markers[index + 1]?.index);
        const startTimeMs = timeMs + Number(marker[1]);
        const endTimeMs = startTimeMs + Math.max(1, Number(marker[2]));
        if (!text || startTimeMs < previousStart || endTimeMs > 86400000) continue;
        previousStart = startTimeMs;
        durationMs = Math.max(durationMs, endTimeMs - timeMs);
        syllables.push({ text, startTimeMs, endTimeMs });
      }
      const text = content.replace(/<\d+,\d+,\d+>/g, '').trim().slice(0, 4096);
      if (!text) continue;
      const includeTiming = syllables.length > 0 && syllables.length <= 512 && wordCount + syllables.length <= 8000;
      if (includeTiming) wordCount += syllables.length;
      lines.push({ timeMs, durationMs, text, ...(includeTiming ? { syllables } : {}) });
    }
    lines.sort((left, right) => left.timeMs - right.timeMs);
    const result = lines.slice(0, 2000);
    // Reserve IPC space for UTF-8 and metadata. Keep all lines if timing is too large.
    if (encodeURIComponent(JSON.stringify(result)).replace(/%[0-9A-F]{2}/g, 'x').length > 120 * 1024) {
      return result.map(({ syllables, ...line }) => line);
    }
    return result;
  }

  function parseLrc(raw) {
    const offset = Number(/^\[offset:([+-]?\d+)\]/im.exec(raw)?.[1] ?? 0);
    const lines = [];
    for (const row of raw.split(/\r?\n/)) {
      const prefix = /^(?:\[\d{1,4}:\d{2}(?:\.\d{1,3})?\])+/.exec(row)?.[0];
      if (!prefix) continue;
      const text = row.slice(prefix.length).trim().slice(0, 4096);
      if (!text) continue;
      for (const stamp of prefix.matchAll(/\[(\d+):(\d{2})(?:\.(\d{1,3}))?\]/g)) {
        const timeMs = Math.max(0, (+stamp[1] * 60 + +stamp[2]) * 1000 + Number((stamp[3] ?? '').padEnd(3, '0')) + offset);
        if (timeMs <= 86400000) lines.push({ timeMs, text });
      }
    }
    return lines.sort((a, b) => a.timeMs - b.timeMs).slice(0, 2000);
  }

  const shifts = [[7,12,17,22], [5,9,14,20], [4,11,16,23], [6,10,15,21]];
  const constants = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
  function md5Ascii(input) {
    const length = input.length;
    const words = new Uint32Array(Math.ceil((length + 9) / 64) * 16);
    for (let i = 0; i < length; i++) words[i >>> 2] |= input.charCodeAt(i) << ((i % 4) * 8);
    words[length >>> 2] |= 128 << ((length % 4) * 8);
    words[words.length - 2] = length * 8;
    let state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    for (let offset = 0; offset < words.length; offset += 16) {
      let [a, b, c, d] = state;
      for (let i = 0; i < 64; i++) {
        const round = i >>> 4;
        let value, index;
        switch (round) {
          case 0: value = (b & c) | (~b & d); index = i; break;
          case 1: value = (d & b) | (~d & c); index = (5 * i + 1) % 16; break;
          case 2: value = b ^ c ^ d; index = (3 * i + 5) % 16; break;
          default: value = c ^ (b | ~d); index = (7 * i) % 16;
        }
        const sum = (a + value + constants[i] + words[offset + index]) | 0;
        const shift = shifts[round][i % 4];
        [a, b, c, d] = [d, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0, b, c];
      }
      state = state.map((value, i) => (value + [a, b, c, d][i]) | 0);
    }
    return state.map(value => [0, 8, 16, 24].map(shift => ((value >>> shift) & 255).toString(16).padStart(2, '0')).join('')).join('');
  }
  const playbackHosts = /^(?:https?):\/\/(fsandroid\.tx\.kugou\.com|fsmobile\.kugou\.com)(\/[^\s\\\x00-\x1f]+)$/i;

  async function guestPlayback(item, quality, host) {
    const hash = typeof item.id === 'string' ? item.id.toLowerCase() : '';
    if (!/^[0-9a-f]{32}$/.test(hash)) return { type: 'unavailable' };
    if (item.availability === 'unavailable' || item.availability === 'previewOnly') return {type:'unavailable'};
    if (host.account) return {type:'nativeAccountMedia',id:item.id};
    const tiers = quality === 'standard' ? ['128'] : quality === 'high' ? ['hq', '128'] : ['sq', 'hq', '128'];
    const key = md5Ascii(hash + 'kgcloudv2');
    for (const br of tiers) {
      const response = await host.http.request({
        url: `https://trackercdn.kugou.com/i/v2/?key=${key}&hash=${hash}&br=${br}&appid=1005&pid=2&cmd=25&behavior=play`,
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      if (response.status === 429) throw { code: 'RATE_LIMITED' };
      if (response.status !== 200) throw { code: 'NETWORK_REQUEST_FAILED' };
      const result = JSON.parse(response.body);
      if (Number(result.status) !== 1 || Number(result.is_trial) === 1 || Number(result.is_preview) === 1) continue;
      if (typeof result.hash === 'string' && result.hash.toLowerCase() !== hash) continue;
      const rawBitrate = Number(result.bitRate);
      const bitrate = rawBitrate > 0 && rawBitrate < 10000 ? rawBitrate * 1000 : rawBitrate;
      const size = Number(result.fileSize);
      const reportedDuration = Number(result.timeLength) * 1000;
      if (item.durationMs > 0 && (
        (reportedDuration > 0 && reportedDuration < item.durationMs * 0.8) ||
        (size > 0 && size * 8000 / (bitrate > 0 ? bitrate : 128000) < item.durationMs * 0.8)
      )) continue;
      const candidates = Array.isArray(result.url) ? result.url : [result.url];
      const destination = candidates.map(value => typeof value === 'string' && playbackHosts.exec(value)).find(Boolean);
      if (!destination) continue;
      const format = String(result.extName ?? '').toLowerCase();
      if (!['mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav'].includes(format)) continue;
      return { type: 'playable', url: `https://${destination[1].toLowerCase()}${destination[2]}`, format,
        actualQuality: format === 'flac' ? 'lossless' : bitrate >= 256000 ? 'high' : 'standard',
        ...(Number.isSafeInteger(bitrate) && bitrate > 0 && bitrate <= 2147483647 ? { bitrate } : {}) };
    }
    return { type: 'unavailable' };
  }

  const client = {"appid": 1005, "clientver": 20489, "salt": "OIlwieks28dk2k092lksi2UIkp", "agent": "Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi"};
  async function catalog(host, path, query = {}, payload, router, tid) {
    let mid = await host.storage.get('device-mid');
    if (!/^[a-f0-9]{32}$/.test(mid ?? '')) {
      mid = Array.from({length: 32}, () => Math.floor(Math.random() * 16).toString(16)).join('');
      await host.storage.set('device-mid', mid);
    }
    const {appid, clientver, salt, agent} = client;
    const clienttime = String(Math.floor(Date.now() / 1000));
    const params = {dfid: '-', mid, uuid: '-', appid, clientver, clienttime, ...query};
    const body = typeof payload === 'function' ? JSON.stringify(payload({appid, clientver, mid, clienttime,
      key: md5Ascii(appid + salt + clientver + clienttime)})) : JSON.stringify(payload);
    const raw = salt + Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('') + (body ?? '') + salt;
    params.signature = md5Ascii(encodeURIComponent(raw).replace(/%([0-9A-F]{2})/g, (_, b) => String.fromCharCode(parseInt(b, 16))));
    const qs = Object.entries(params).map(([k,v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    const domain = router === 'openapi.kugou.com' ? router : 'gateway.kugou.com';
    const res = await host.http.request({url: `https://${domain}${path}?${qs}`, ...(body ? {method: 'POST', body} : {}),
      headers: {'User-Agent': agent, Accept: 'application/json', mid, dfid: '-', clienttime,
        ...(router ? {'x-router': router} : {}), ...(tid ? {'kg-tid': String(tid)} : {})}});
    if (res.status === 429) throw {code: 'RATE_LIMITED'};
    if ([401,403].includes(res.status)) throw {code: 'LOGIN_REQUIRED'};
    if (res.status !== 200) throw {code: 'NETWORK_REQUEST_FAILED'};
    const root = JSON.parse(res.body);
    if (Number(root.status ?? 1) === 0 || Number(root.error_code ?? 0)) throw {code: 'PLUGIN_ERROR'};
    return root.data ?? root;
  }
  function collect(root, decode, depth = 0) {
    if (!root || typeof root !== 'object' || depth > 9) return [];
    const item = !Array.isArray(root) && decode(root);
    if (item) return [item];
    return Object.values(root).flatMap(v => collect(v, decode, depth + 1));
  }
  const distinct = items => [...new Map(items.map(it => [it.id, it])).values()];
  function summary(row, kind, generic = false) {
    const fields = {
      special: ['global_collection_id global_specialid specialid special_id specialId playlist_id listid list_id', 'specialname special_name listname list_name playlist_name'],
      author: ['author_id authorid singer_id singerid', 'author_name singername singer_name'],
      album: ['album_id albumid albumId', 'album_name albumname'],
      rank: ['rankid rank_id', 'rankname rank_name'],
    }[kind];
    const get = keys => keys.split(' ').map(k => row[k]).find(v => (typeof v === 'string' && v.trim()) || Number.isSafeInteger(v));
    const id = String(get(fields[0] + (generic ? ' id' : '')) ?? '').trim();
    const title = String(get(fields[1] + ' title name') ?? '').trim().slice(0, 512);
    if (!/^[\w-]{1,128}$/.test(id) || !title || id === '0') return null;
    const image = String(get('sizable_cover imgurl img_url cover cover_url image') ?? '').replace('{size}', '400').replace(/^http:/, 'https:');
    const art = /^https:\/\/(?:imge|imgess|img)\.kugou\.com\/[^\s#\\]{1,2000}$/.test(image) ? {artworkUrl: image} : {};
    const count = Number(get('songcount song_count audio_count music_count'));
    const known = Number.isInteger(count) && count >= 0 && count <= 2147483647;
    if (kind === 'author') return {id, name: title, ...art, ...(known ? {songCount: count} : {})};
    const artist = get('author_name singername singer_name artist_name');
    return {id, title, ...art, ...(known ? {trackCount: count} : {}),
      ...(kind === 'album' ? {artists: artist ? [{name: String(artist).slice(0,512)}] : []} : {})};
  }
  function catalogPage(data, items, page, pageSize, wireSize = pageSize, raw = items.length) {
    const total = Number(data.total ?? data.total_count ?? data.totalnum ?? data.total_num ?? data.count);
    const known = Number.isSafeInteger(total) && total >= 0;
    return {items: items.slice(0,pageSize), page, pageSize, ...(known ? {total} : {}),
      hasMore: raw > 0 && (known ? page * wireSize < total : raw >= wireSize)};
  }
  function trackPage(data,page,size) {
    const rows=[data.info,data.list,data.items,data.songs,data.audio_list,data].find(Array.isArray);
    const items=collect(data,catalogTrack);
    return catalogPage(data,items,page,size,size,rows?.length??items.length);
  }
  function catalogTrack(row) {
    return track({...row, FileHash: row.FileHash || row.Hash || row.hash || row.filehash || row.audio_hash || row.audio_info?.hash,
      SongName: row.SongName || row.audio_name || row.AudioName || row.songname || row.name || row.FileName || row.filename || row.audio_info?.name,
      SingerName: row.SingerName || row.author_name || row.singername || row.singer_name || row.AuthorName,
      AlbumName: row.AlbumName || row.album_name || row.albumname || row.album_info?.album_name,
      Duration: row.Duration ?? row.duration ?? row.time_length ?? row.timelen ?? row.audio_info?.timelength,
      audio_id: row.audio_id ?? row.audioid});
  }
  async function findCatalog(kind, query, page, pageSize, host) {
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(pageSize) ||
        pageSize < 1 || pageSize > 100 || page > Math.floor(2147483647/pageSize)) throw {code:'INVALID_ARGUMENT'};
    if (!query.trim()) return {items:[], page,pageSize,total:0,hasMore:false};
    const width = Math.min(50,pageSize), start=(page-1)*pageSize, end=start+pageSize;
    const selected=[]; let total, more=false;
    for(let offset=start-start%width;offset<end;offset+=width) {
      const data = await catalog(host, '/v1/search/' + kind, {albumhide:0,iscorrection:1,keyword:query.trim(),
        nocollect:0,page:1+offset/width,pagesize:width,platform:'AndroidFilter'},undefined,'complexsearch.kugou.com');
      const rawCount = data.total ?? data.total_count ?? data.totalnum ?? data.total_num ?? data.count;
      if (rawCount != null) {
        const count=typeof rawCount==='number' || (typeof rawCount==='string' && /^\d+$/.test(rawCount)) ? Number(rawCount) : NaN;
        if (!Number.isSafeInteger(count) || count<0 || (total!==undefined && count!==total)) throw {code:'CONFLICT'};
        total=count;
      }
      const rows=[data.lists,data.list,data.info,data.items,data.data,data].find(Array.isArray)
        ?? (total!==undefined && total<=offset ? [] : null);
      if (!rows || rows.length>width ||
          (total!==undefined && rows.length!==Math.max(0,Math.min(width,total-offset)))) throw {code:'CONFLICT'};
      // Slice upstream positions before omitting malformed rows or collapsing duplicate resources.
      const chunk=rows.slice(Math.max(0,start-offset),end-offset);
      selected.push(...chunk.map(r=>r && summary(r,kind,true)).filter(Boolean));
      more=total!==undefined ? end<total : offset+rows.length>end || rows.length===width;
      if (rows.length<width || (total!==undefined && offset+width>=total)) break;
    }
    return {items:distinct(selected),page,pageSize,...(total!==undefined?{total}:{}),hasMore:more};
  }
  async function details(kind, id, page, pageSize, host) {
    if (!/^[\w-]{1,128}$/.test(id)) throw {code: 'NOT_FOUND'};
    if (kind === 'album') {
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(pageSize) ||
          pageSize < 1 || pageSize > 100 || page > Math.floor(2147483647 / pageSize)) throw {code:'INVALID_ARGUMENT'};
      // Deliberately no HTTP fallback: both POSTs belong to the operation's bound session.
      if (typeof host.catalogRead !== 'function') throw {code:'PERMISSION_DENIED'};
      const read = async (op,args) => {
        const response = await host.catalogRead(op,args);
        if (response?.status === 401 || response?.status === 403) throw {code:'LOGIN_REQUIRED'};
        if (response?.status === 429) throw {code:'RATE_LIMITED'};
        if (response?.status !== 200) throw {code:'NETWORK_REQUEST_FAILED'};
        const result=response.data;
        if (!result || typeof result !== 'object') throw {code:'CONFLICT'};
        return result;
      };
      const matches = collect(await read('album.info',{id}), r => summary(r, 'album', true)).filter(it => it.id === id);
      if (!matches.length) throw {code:'NOT_FOUND'};
      if (matches.length !== 1) throw {code:'CONFLICT'};
      const data = await read('album.tracks',{id,page,pageSize});
      const rows = [data?.info,data?.list,data?.items,data?.songs,data?.audio_list,data].find(Array.isArray);
      if (!rows || rows.length > pageSize) throw {code:'CONFLICT'};
      const count = data.total ?? data.total_count ?? data.totalnum ?? data.total_num ?? data.count;
      const total = typeof count === 'number' || (typeof count === 'string' && /^\d+$/.test(count)) ? Number(count) : undefined;
      if (count != null && (!Number.isSafeInteger(total) || total < 0 ||
          rows.length !== Math.max(0,Math.min(pageSize,total-(page-1)*pageSize)))) throw {code:'CONFLICT'};
      const items = rows.map(r => r && typeof r === 'object' ? catalogTrack(r) : null);
      if (items.some(r => !r)) throw {code:'CONFLICT'};
      return {summary:matches[0],tracks:{items,page,pageSize,...(total !== undefined ? {total} : {}),
        hasMore:total !== undefined ? page*pageSize < total : rows.length === pageSize}};
    }
    const api = 'openapi.kugou.com';
    const info = kind === 'author' ? await catalog(host, '/kmr/v3/author', {}, {author_id:id}, api, 36)
      : await catalog(host, '/v3/get_list_info', {}, {data:[{global_collection_id:id}], userid:0, token:''}, 'pubsongs.kugou.com');
    const match = collect(info, r => summary(r, kind, true)).find(it => it.id === id);
    if (!match) throw {code: 'NOT_FOUND'};
    if (kind === 'special') {
      const start = (page - 1) * pageSize, end = start + pageSize;
      const items = [];
      let total, more = false;
      for (let i = start - start % 50; i < end; i += 50) {
        const data = await catalog(host, '/pubsongs/v2/get_other_list_file_nofilt', {area_code:1, begin_idx:i, plat:1, type:1,
          mode:1, personal_switch:1, extend_fields:'abtags,hot_cmt,popularization', pagesize:50, global_collection_id:id});
        const rows = [data.info,data.list,data.files,data.items,data.data,data].find(Array.isArray) ?? collect(data, catalogTrack);
        const n = Number(data.total ?? data.total_count ?? data.count);
        if (Number.isSafeInteger(n) && n >= 0) total = n;
        items.push(...rows.slice(Math.max(0,start-i), end-i).map(r => r && (r.artists && r.id ? r : catalogTrack(r))).filter(Boolean));
        more = total != null ? total > end : rows.length === 50 || i + rows.length > end;
        if (rows.length < 50 || i+50 >= total) break;
      }
      return {summary:match, tracks:{items,page,pageSize,...(total == null ? {} : {total}),hasMore:more}};
    }
    const data = await catalog(host, '/kmr/v1/audio_group/author', {}, defaults => ({...defaults,author_id:id,pagesize:pageSize,page,sort:1,area_code:'all'}), api, 220);
    return {summary:match, tracks:trackPage(data,page,pageSize)};
  }
  async function scopedPrivateDetail(id,page,pageSize,host) {
    const bad=()=>{throw {code:'CONFLICT'};};
    if (typeof id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !Number.isInteger(page) ||
        page<1 || !Number.isInteger(pageSize) || pageSize<1 || pageSize>100 || page*pageSize>2147483647)
      throw {code:'INVALID_ARGUMENT'};
    if(typeof host.catalogRead!=='function') throw {code:'PERMISSION_DENIED'};
    const reply=await host.catalogRead('playlist.private.detail.v1',{});
    if(reply?.status===401||reply?.status===403) throw {code:'LOGIN_REQUIRED'};
    if(reply?.status===429) throw {code:'RATE_LIMITED'};
    if(reply?.status!==200) throw {code:'NETWORK_REQUEST_FAILED'};
    const data=reply.data, s=data?.summary;
    if(!s || s.global_collection_id!==id || typeof s.listname!=='string' || !s.listname.trim() ||
        s.listname.length>1024 || !Array.isArray(data.windows) || !data.windows.length || data.windows.length>3) bad();
    const cover=v=>typeof v==='string' && v.length<=2048 && /^https:\/\/(?:img|imge|imgess)\.kugou\.com\/[A-Za-z0-9_./%-]+$/.test(v) &&
      !/(?:^|\/)\.{1,2}(?:\/|$)|%(?:2e|2f|5c)/i.test(v) ? v : undefined;
    const art=cover(s.artworkUrl);
    const summary={id,title:s.listname.trim(),...(art?{artworkUrl:art}:{})};
    const {total}=data;
    if(total!==undefined && (!Number.isSafeInteger(total)||total<0)) bad();
    const start=(page-1)*pageSize,end=start+pageSize;
    const items=[];let cursor=start-start%50, hasMore=false;
    for(let i=0;i<data.windows.length;i++,cursor+=50) {
      const w=data.windows[i];
      if(!w || w.offset!==cursor || !Array.isArray(w.rows) || w.rows.length>50 || cursor>=end ||
          (total!==undefined && w.rows.length!==Math.max(0,Math.min(50,total-cursor)))) bad();
      if(w.global_collection_id!==undefined && w.global_collection_id!==id) bad();
      for(let z=0;z<w.rows.length;z++) {
        const r=w.rows[z];
        if(!r || typeof r.FileHash!=='string' || typeof r.SongName!=='string' || !r.SongName.trim() ||
          r.SongName.length>1024 || (r.SingerName!==undefined && typeof r.SingerName!=='string') ||
          (r.AlbumName!==undefined && typeof r.AlbumName!=='string')) bad();
        for(const k of ['AlbumID','album_audio_id']) if(r[k]!==undefined && (typeof r[k]!=='string'||!/^[1-9][0-9]{0,18}$/.test(r[k]))) bad();
        if(r.durationMs!==undefined && (!Number.isInteger(r.durationMs)||r.durationMs<=0||r.durationMs>86400000)) bad();
        const song=track({FileHash:r.FileHash,SongName:r.SongName,SingerName:r.SingerName,AlbumName:r.AlbumName,AlbumID:r.AlbumID,album_audio_id:r.album_audio_id});
        if(!song) bad();
        if(cursor+z<start || cursor+z>=end) continue;
        const quality={};
        for(const k of ['ResFileSize','SQFileSize','HQFileSize','FileSize']) {
          if(r[k]!==undefined) {if(!Number.isSafeInteger(r[k])||r[k]<0) bad(); quality[k]=r[k];}
        }
        const artwork=cover(r.artworkUrl);
        items.push({...song,...searchQuality(quality),...(r.durationMs?{durationMs:r.durationMs}:{}),...(artwork?{artworkUrl:artwork}:{})});
      }
      const nextWindow=cursor+50<end && w.rows.length===50 && (total===undefined || cursor+50<total);
      if(nextWindow !== (i+1<data.windows.length)) bad();
      hasMore=total!==undefined ? end<total : cursor+w.rows.length>end || w.rows.length===50;
    }
    // No evidence of an immutable editable membership ID in the native projection.
    // A file hash or album_audio_id is track identity; never invent a memberIds array.
    return {summary,tracks:{items,page,pageSize,...(total!==undefined?{total}:{}),hasMore}};
  }
  async function privatePlaylistDetail(id, page, pageSize, host) {
    if (!host.nativeCatalog?.kugouPlaylist) throw {code:'PERMISSION_DENIED'};
    const {summary, windows, total} = await host.nativeCatalog.kugouPlaylist();
    if (summary?.id !== id || !Array.isArray(windows) || !windows.length || windows.length > 3 ||
        total != null && (!Number.isSafeInteger(total) || total < 0)) throw {code:'CONFLICT'};
    const start = (page - 1) * pageSize, end = start + pageSize;
    let expected = start - start % 50;
    let more = false;
    const items = [];
    for (let i = 0; i < windows.length; i++) {
      const {offset, rows} = windows[i];
      if (offset !== expected || !Array.isArray(rows) || rows.length > 50 ||
          i + 1 < windows.length && rows.length !== 50) throw {code:'CONFLICT'};
      for (let n = Math.max(0, start - offset); n < Math.min(rows.length, end - offset); n++) {
        const song = track(rows[n]);
        if (!song) throw {code:'CONFLICT'};
        items.push({...song, ...(rows[n].artworkUrl ? {artworkUrl:rows[n].artworkUrl} : {})});
      }
      more = total != null ? total > end : rows.length === 50 || offset + rows.length > end;
      expected += 50;
    }
    if (more && items.length !== pageSize) throw {code:'CONFLICT'};
    return {summary, tracks:{items, page, pageSize, ...(total == null ? {} : {total}), hasMore:more}};
  }
  async function recommended(page, pageSize, host) {
    const pagesize = Math.min(30,pageSize);
    const data = await catalog(host, '/v2/special_recommend', {}, defaults => ({...defaults,platform:'android',userid:0,module_id:1,page,pagesize,
      special_recommend:{withtag:1,withsong:1,sort:1,ugc:1,is_selected:0,withrecommend:1,area_code:1,categoryid:0},
      req_multi:1,retrun_min:5,return_special_falg:1}), 'specialrec.service.kugou.com');
    return catalogPage(data,distinct(collect(data,r => summary(r,'special'))).slice(0,pagesize),page,pageSize,pagesize);
  }
  async function ranks(page,pageSize,host) {
    const data = await catalog(host,'/mobileservice/api/v5/rank/rec_rank_list');
    const all = distinct(collect(data,r => summary(r,'rank')));
    return {page,pageSize,items:all.slice((page-1)*pageSize,page*pageSize),total:all.length,hasMore:page*pageSize<all.length};
  }

  async function privateGateway(host, path, options, body) {
    if (!host.account) throw {code:'LOGIN_REQUIRED'};
    const {appid,clientver,salt,agent} = client;
    const clienttime=String(Math.floor(Date.now()/1000));
    const params={dfid:'{{auth.dfid}}',mid:'{{auth.mid}}',uuid:'-',appid,clientver,clienttime,
      token:'{{auth.token}}',userid:'{{auth.userid}}',...options};
    const raw=salt+Object.keys(params).sort().map(k=>`${k}=${params[k]}`).join('')+body+salt;
    const bindings=[{op:'json_escape',name:'tokenJson',input:'{{auth.token}}'},
      {op:'md5_hex',name:'sig',input:raw}, {op:'url_encode',name:'tokenUrl',input:'{{auth.token}}'},
      {op:'url_encode',name:'dfidUrl',input:'{{auth.dfid}}'},{op:'url_encode',name:'midUrl',input:'{{auth.mid}}'}];
    const query=Object.entries({...params,token:'{{var.tokenUrl}}',dfid:'{{var.dfidUrl}}',mid:'{{var.midUrl}}',signature:'{{var.sig}}'})
      .map(([k,v])=>`${k}=${v}`).join('&');
    const response=await host.http.request({url:'https://gateway.kugou.com'+path+'?'+query,method:'POST',body,
      credential:'active',bindings,headers:{'User-Agent':agent,...(path==='/v7/get_all_list'?{'x-router':'cloudlist.service.kugou.com'}:{}),Accept:'application/json',
      mid:params.mid,dfid:params.dfid,clienttime}});
    if ([401,403].includes(response.status)) throw {code:'LOGIN_REQUIRED'};
    if (response.status===429) throw {code:'RATE_LIMITED'};
    if (response.status!==200) throw {code:'NETWORK_REQUEST_FAILED'};
    const root=JSON.parse(response.body);
    if (Number(root.status)!==1 || Number(root.error_code??0)!==0) throw {code:'LOGIN_REQUIRED'};
    return root;
  }
  async function privateCatalog(host, page, pagesize, writable=false) {
    const body=`{"userid":{{auth.userid}},"token":"{{var.tokenJson}}","total_ver":979,"type":2,"page":${page},"pagesize":${pagesize}}`;
    const root=await privateGateway(host,'/v7/get_all_list',{plat:1},body);
    const data=root.data??root;
    const rows=[data.list,data.info,data.items,data].find(Array.isArray);
    const writer=row=>{
      if (!row || row.hash || row.FileHash || row.filehash || row.Hash || row.is_editable===false || Number(row.is_collect)===1) return null;
      const list=row.listid??row.list_id;
      if (!['string','number'].includes(typeof list) || (typeof list==='number'&&!Number.isSafeInteger(list)) || !/^[1-9]\d{0,18}$/.test(String(list))) return null;
      const owner=row.create_userid??row.owner_id??row.creator_id;
      if (owner!=null && String(owner)!==String(host.account.accountId??data.userid??root.userid)) return null;
      const item=summary({...row,specialid:String(list),specialname:row.listname??row.list_name??row.specialname??row.name??row.title},'special',true);
      return item ? {...item,id:String(list),isEditable:true} : null;
    };
    const privateRow = row => {
      if (!row || row.hash || row.FileHash || row.Hash || row.filehash) return null;
      const item = summary(row, 'special', true);
      if (!item) return null;
      const global = [row.global_collection_id, row.global_specialid]
        .some(id => (typeof id === 'string' || Number.isSafeInteger(id)) && String(id) === item.id);
      return global ? {...item,privateCollectionId:item.id} : item;
    };
    const items = writable ? distinct((rows ?? []).map(writer).filter(Boolean))
      : distinct(rows ? rows.map(privateRow).filter(Boolean) : collect(data, privateRow));
    const result=catalogPage(data,items,page,pagesize,pagesize,rows?.length??items.length);
    const userId=String(data.userid??root.userid??host.account.accountId??'');
    if (host.account.accountId && userId!==host.account.accountId) throw {code:'LOGIN_REQUIRED'};
    return {result,userId};
  }
  async function profile(host) {
    if (!host.account) return null;
    const {userId}=await privateCatalog(host,1,1);
    if (!/^[1-9]\d{0,18}$/.test(userId)) throw {code:'LOGIN_REQUIRED'};
    return {id:userId,displayName:(client.appid===3116?'酷狗概念版用户 ':'酷狗用户 ')+userId};
  }
  globalThis.meloxPlugin = {
    async uiPage(req) { if(req.entry!=='login') throw {code:'INVALID_ARGUMENT'}; return {title:'酷狗音乐登录',template:'connection',controls:[{"id":"kugouQr","type":"nativeSignIn","label":"用酷狗扫码","value":"kugouQr"}]}; },
    async uiAction() { throw {code:'UNSUPPORTED_OPERATION'}; },
    async mediaOrder(requested,options) {
      if(!Array.isArray(options)||!options.length||options.length>128) throw {code:'INVALID_ARGUMENT'};
      const rank = t => ['standard','high','lossless','hiResolution','immersive','master'].indexOf(t);
      const preference = row => rank(row.tier)<=rank(requested)?rank(row.tier):-rank(row.tier)-1;
      const compare = (a,b) => a.priority-b.priority || preference(b)-preference(a) || b.bitrate-a.bitrate;
      return {keys:options.slice().sort(compare).map(o=>o.key)};
    },
    accountSummary:profile,
    async authenticationStatus(host) {
      if (!host.account) return {type:'signedOut'};
      try { return {type:'signedIn',account:await profile(host)}; }
      catch (error) {
        if (error?.code==='LOGIN_REQUIRED') return {type:'expired',accountId:host.account.id};
        throw error;
      }
    },
    async writablePlaylists(page,pageSize,host) {
      if (!Number.isInteger(page)||page<1||!Number.isInteger(pageSize)||pageSize<1||pageSize>100) throw {code:'INVALID_ARGUMENT'};
      const start=(page-1)*pageSize, end=start+pageSize, all=new Map();
      for(let i=1;i<=15;i++) {
        const {result}=await privateCatalog(host,i,50,true);
        for(const item of result.items) all.set(item.id,item);
        if(!result.hasMore || all.size>end) return {items:[...all.values()].slice(start,end),page,pageSize,
          hasMore:all.size>end,...(!result.hasMore?{total:all.size}:{})};
      }
      throw {code:'PLUGIN_ERROR'};
    },
    async addTrackToPlaylist(track,listId,host) {
      if (!/^[a-f0-9]{32}$/i.test(track.id) || typeof listId!=='string' || !/^[1-9]\d{0,18}$/.test(listId)) throw {code:'INVALID_ARGUMENT'};
      let allowed=false;
      for(let i=1;i<=15;i++) {
        const {result}=await privateCatalog(host,i,50,true);
        if(result.items.some(p=>p.id===listId)) {allowed=true;break;}
        if(!result.hasMore) break;
      }
      if(!allowed) throw {code:'PERMISSION_DENIED'};
      const numeric=v=>typeof v==='string'&&/^[1-9]\d{0,18}$/.test(v)?v:'0';
      const label=(track.artists??[]).map(a=>a.name).join(' / ')+' - '+track.title;
      if(label.includes('{{')||label.includes('}}')||label.length>2048) throw {code:'INVALID_ARGUMENT'};
      const duration=Number.isSafeInteger(track.durationMs)&&track.durationMs>0?track.durationMs:0;
      const resource=`{"number":1,"name":${JSON.stringify(label)},"hash":"${track.id.toUpperCase()}","size":0,"sort":0,"timelen":${duration},"bitrate":0,"album_id":${numeric(track.album?.id)},"mixsongid":${numeric(track.albumTrackId)}}`;
      const body=`{"userid":{{auth.userid}},"token":"{{var.tokenJson}}","listid":${listId},"list_ver":0,"type":0,"slow_upload":1,"scene":"false;null","data":[${resource}]}`;
      await privateGateway(host,'/cloudlist.service/v6/add_song',{last_time:String(Math.floor(Date.now()/1000)),last_area:'gztx'},body);
      return null;
    },
    async userPlaylists(page,pageSize,host) {
      const {result}=await privateCatalog(host,page,Math.min(pageSize,50));
      return {...result,pageSize};
    },
    async savedAlbums() { throw {code:'UNSUPPORTED_OPERATION'}; },
    async followedArtists() { throw {code:'UNSUPPORTED_OPERATION'}; },
    playlists: recommended,
    searchPlaylists: (...args) => findCatalog('special', ...args),
    searchAlbums: (...args) => findCatalog('album', ...args),
    searchArtists: (...args) => findCatalog('author', ...args),
    playlistDetail: (id,page,pageSize,host) => host.catalogRead !== undefined ? scopedPrivateDetail(id,page,pageSize,host) : host.nativeCatalog?.kugouPlaylist
      ? privatePlaylistDetail(id,page,pageSize,host) : details('special',id,page,pageSize,host),
    albumDetail: (...args) => details('album', ...args),
    artistDetail: (...args) => details('author', ...args),
    rankings: ranks,
    async rankingTracks(id,page,pageSize,host) {
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw {code:'NOT_FOUND'};
      const data = await catalog(host,'/openapi/kmr/v2/rank/audio',{}, {show_portrait_mv:1,show_type_total:1,filter_original_remarks:1,
        area_code:1,pagesize:pageSize,rank_cid:0,type:1,page,rank_id:Number(id)},undefined,369);
      return trackPage(data,page,pageSize);
    },
    async homeFeed(p,n,r,host) {
      const recommendedPlaylists = p ? (await recommended(1,p,host)).items : [];
      const data = n ? await catalog(host,'/musicadservice/container/v1/newsong_publish',{},
        {rank_id:21608,userid:0,page:1,pagesize:Math.min(n,30),tags:[]}) : [];
      return {recommendedPlaylists,newSongs:distinct(collect(data,catalogTrack)).slice(0,n),rankings:r ? (await ranks(1,r,host)).items : []};
    },
    async resolveDownload(item, quality, host) {
      if (item?.availability === 'previewOnly' || item?.availability === 'unavailable') return { type: 'unavailable' };
      const result = await globalThis.meloxPlugin.resolvePlayback(item, quality, host);
      if (result.type === 'preview') return { type: 'unavailable', reason: '试听片段不能作为完整曲目保存' };
      return result;
    },
    resolvePlayback: guestPlayback,
    async search(query, page, pageSize, host) {
      const empty = { items: [], page, pageSize, hasMore: false };
      const keyword = query.trim();
      if (!keyword) return empty;
      // Keep upstream and host page boundaries aligned when the host asks for more.
      const payload = await request(host, 'https://songsearch.kugou.com/song_search_v2', {
        keyword, page, pagesize: pageSize, userid: 0, clientver: '', platform: 'WebFilter',
        filter: 2, iscorrection: 1, privilege_filter: 0, area_code: 1,
      });
      const data = payload.data ?? payload;
      const results = rows(data.lists ?? data.list ?? data.info);
      const unique = new Map();
      for (const row of results) {
        for (const variant of [row, ...rows(row?.Grp ?? row?.grp)]) {
          const item = track(variant);
          if (item && !unique.has(item.id)) unique.set(item.id, item);
        }
      }
      if (unique.size > pageSize) throw { code: 'UNSUPPORTED_OPERATION' };
      const items = [...unique.values()];
      const total = Number(data.total ?? data.total_count ?? data.totalnum);
      const known = Number.isSafeInteger(total) && total >= 0;
      return { ...empty, items, ...(known ? { total } : {}),
        hasMore: results.length > 0 && (known ? page * pageSize < total : results.length >= pageSize) };
    },
    async lyrics(item, host) {
      if (!validHash(item.id)) return { lines: [] };
      const found = await request(host, 'https://lyrics.kugou.com/search', {
        ver: 1, client: 'pc', man: 'no', hash: item.id,
      });
      const candidate = rows(found.candidates ?? found.data?.candidates).find(entry =>
        /^\d+$/.test(String(entry?.id)) && typeof entry.accesskey === 'string' && entry.accesskey.length > 0);
      if (!candidate) return { lines: [] };
      const params = { ver: 1, client: 'pc', id: candidate.id, accesskey: candidate.accesskey, charset: 'utf8' };
      try {
        const precise = await request(host, 'https://lyrics.kugou.com/download', { ...params, fmt: 'krc' });
        const lines = parseKrc(precise.content ?? precise.data?.content);
        if (lines.length) return { lines };
      } catch (error) {
        if (error?.code === 'RATE_LIMITED') throw error;
      }
      const downloaded = await request(host, 'https://lyrics.kugou.com/download', { ...params, fmt: 'lrc' });
      return { lines: parseLrc(decodeUtf8(decodeBase64(downloaded.content ?? downloaded.data?.content))) };
    },
  };
})();
