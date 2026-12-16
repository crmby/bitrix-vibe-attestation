import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseFilters, summarize } from '../lib/analytics.mjs';
import { allPages, makeApi, loadDeals, loadDictionaries } from '../lib/api.mjs';
import { createApp } from '../server.mjs';

const filters = () => parseFilters(new URLSearchParams({from:'2026-10-01',to:'2026-10-31',category:'0',currency:'RUB',offset:'180'}));
const deal = (extra={})=>({id:1,title:'Test',amount:100,currency:'RUB',categoryId:0,assignedById:1,stageId:'NEW',stageSemanticId:'P',createdAt:'2026-10-01T00:00:00+03:00',closedAt:'2026-10-05T00:00:00+03:00',...extra});
test('KPI: created cohort vs won closure, currencies, pipeline, plan/fact and daily totals',()=>{
  const deals=[deal(),deal({id:2,stageId:'CUSTOM_SUCCESS',stageSemanticId:'S',amount:200}),deal({id:3,createdAt:'2026-09-01',stageSemanticId:'S',amount:300}),deal({id:4,currency:'USD',amount:999}),deal({id:5,categoryId:1,amount:999}),deal({id:6,stageSemanticId:'F',amount:50})];
  const r=summarize(deals,[{statusId:'CUSTOM_SUCCESS',name:'Победа'}],[{id:1,name:'Иван'}],filters(),{'1':1000});
  assert.deepEqual({...r.kpi,conversion:0},{open:100,won:2,revenue:500,average:250,conversion:0});
  assert.ok(Math.abs(r.kpi.conversion-100/3)<1e-10);
  assert.equal(r.managers[0].fact,500);assert.equal(r.managers[0].percent,50);
  assert.equal(r.daily.reduce((n,d)=>n+d.amount,0),500);assert.equal(r.created.length,3);
  assert.equal(r.funnel.find(s=>s.id==='CUSTOM_SUCCESS').count,1);assert.equal(r.wonDeals.length,2);
});
test('empty data has finite zeros and zero-filled dates',()=>{const r=summarize([],[],[],filters());assert.deepEqual(r.kpi,{open:0,won:0,revenue:0,average:0,conversion:0});assert.equal(r.daily.length,31);});
test('period includes first and last second, excludes following midnight (UTC+3)',()=>{
  const dates=['2026-09-30T20:59:59Z','2026-09-30T21:00:00Z','2026-10-31T20:59:59Z','2026-10-31T21:00:00Z'];
  const r=summarize(dates.map((createdAt,i)=>deal({id:i,createdAt})),[],[],filters());assert.equal(r.created.length,2);assert.equal(r.kpi.open,200);
});
test('invalid dates, ids, ranges, and offsets rejected',()=>{for(const [key,value] of [['from','2026-02-30'],['to','2026-09-01'],['category','../x'],['offset','9999'],['currency','<x>']]){const p=new URLSearchParams({from:'2026-10-01',to:'2026-10-31'});p.set(key,value);assert.throws(()=>parseFilters(p));}});
test('bad amount or semantic field never silently treated as zero/open',()=>{assert.throws(()=>summarize([deal({amount:'oops'})],[],[],filters()));assert.throws(()=>summarize([deal({stageSemanticId:undefined})],[],[],filters()));});
test('money sum avoids basic floating-point accumulation error',()=>{assert.equal(summarize([deal({amount:0.1}),deal({id:2,amount:0.2})],[],[],filters()).kpi.open,.3);});
test('last deals sorted and limited to twenty',()=>{const r=summarize(Array.from({length:24},(_,i)=>deal({id:i,createdAt:`2026-10-${String(i+1).padStart(2,'0')}T12:00:00Z`})),[],[],filters());assert.equal(r.recent.length,20);assert.equal(r.recent[0].id,23);});
test('pagination reads an exact multiple through empty final page, no total required',async()=>{const offsets=[];const rows=await allPages(async(p,b)=>{offsets.push(b.offset);assert.equal(b.autoWindow,false);return {data:b.offset<100?Array.from({length:50},(_,i)=>({id:b.offset+i})):[],meta:{hasMore:b.offset<100}};},'/x');assert.equal(rows.length,100);assert.deepEqual(offsets,[0,50,100]);});
test('partial, duplicate, missing metadata, and oversized results rejected',async()=>{
  for(const result of [{data:[{id:1}],meta:{hasMore:true,pageErrorSample:['failed']}},{data:[{id:1}]},{data:[{id:1},{id:1}],meta:{hasMore:false}}])await assert.rejects(()=>allPages(async()=>result,'/x'));
  await assert.rejects(()=>allPages(async()=>({data:[{id:1},{id:2}],meta:{hasMore:false}}),'/x',{}, {maxRows:1}));
});
test('API forwards OAuth app key and this request session only',async()=>{const calls=[];const fetcher=async(url,options)=>{calls.push(options);return {ok:true,json:async()=>({success:true,data:[]})};};const api=makeApi('vibe_app_test','Bearer vibe_session_a',fetcher);await api('/v1/deals');assert.equal(calls[0].headers.Authorization,'Bearer vibe_session_a');assert.equal(calls[0].headers['X-Api-Key'],'vibe_app_test');assert.equal(calls[0].redirect,'error');await assert.rejects(makeApi('vibe_app_test',undefined,fetcher)('/v1/deals'),{status:401});assert.equal(calls.length,1);});
test('CRM adapter uses the deal category endpoint, category-specific statuses and GET users', async () => {
  const calls = [];
  const api = async (endpoint, body) => {
    calls.push([endpoint, body]);
    return { success: true, data: [], meta: { hasMore: false } };
  };
  await loadDeals(api, { ...filters(), category: '3' });
  await loadDictionaries(api, '3');
  assert.deepEqual(calls[2], ['/v1/categories/2?limit=50&offset=0&select=id%2Cname', undefined]);
  assert.deepEqual(calls[3], ['/v1/statuses?filter%5BentityId%5D=DEAL_STAGE_3&limit=50&offset=0', undefined]);
  assert.ok(calls.some(([endpoint]) => endpoint.startsWith('/v1/users?')));
  assert.equal(calls[1][1].filter.stageSemanticId, 'S');
});

test('deal and stage requests use CRM v2 and keep employee authorization', async () => {
  const session = 'Bearer vibe_session_a';
  const api = makeApi('vibe_app_test', session, async (url, options) => {
    assert.equal(options.headers.Authorization, session);
    assert.equal(options.headers['X-Crm-Api'], 'v2');
    return { ok: true, json: async () => ({ success: true }) };
  });
  await api('/v1/statuses?filter%5BentityId%5D=DEAL_STAGE');
  await api('/v1/deals/search', { filter: {categoryId: 0} });
});

async function serve(t,options){const server=createApp(options);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));return `http://127.0.0.1:${server.address().port}`;}
const q='?from=2026-10-01&to=2026-10-31&category=0&currency=RUB&offset=180';
test('production has no demo fallback and refuses personal keys or missing sessions',async t=>{const url=await serve(t,{demo:false,key:'vibe_app_test'});assert.equal((await fetch(url+'/api/dashboard'+q)).status,401);assert.equal((await fetch(url+'/')).status,200);assert.equal((await fetch(url+'/.env')).status,404);assert.equal((await fetch(url+'/api/dashboard'+q,{headers:{'X-Vibe-Authorization':'Bearer vibe_session_abc','X-Vibe-Caller-Kind':'external-api'}})).status,401);});
test('demo endpoint and plans persist for exact filter without CRM credentials',async t=>{const dataDir=await mkdtemp(path.join(os.tmpdir(),'sales-test-'));const url=await serve(t,{demo:true,dataDir});let r=await fetch(url+'/api/dashboard'+q);assert.equal(r.status,200);assert.equal((await r.json()).demo,true);r=await fetch(url+'/api/plans'+q,{method:'PUT',headers:{'Content-Type':'application/json','X-Dashboard-Request':'1'},body:'{"1":12345}'});assert.equal(r.status,200);const result=await (await fetch(url+'/api/dashboard'+q)).json();assert.equal(result.managers.find(m=>m.id==='1').plan,12345);const denied=await fetch(url+'/api/plans'+q,{method:'PUT',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(denied.status,403);});
test('plan writes require verified isAdmin, not spoofable role header',async t=>{const apiFactory=()=>async p=>({data:p==='/v1/me'?{portalId:'portal-a',currentUser:{bitrixUserId:'1'}}:{id:1,isAdmin:false}});const url=await serve(t,{demo:false,key:'vibe_app_test',apiFactory});const r=await fetch(url+'/api/plans'+q,{method:'PUT',headers:{'Content-Type':'application/json','X-Dashboard-Request':'1','X-Vibe-Authorization':'Bearer vibe_session_test','X-Vibe-User-Role':'ADMIN'},body:'{}'});assert.equal(r.status,403);});

test('dashboard verifies the session before reading caches and isolates deals and dictionaries', async t => {
  const calls = [];
  let valid = true;
  const apiFactory = (_, session) => async (endpoint, body) => {
    calls.push([session, endpoint.split('?')[0]]);
    const id = session.endsWith('_b') ? 2 : 1;
    if (endpoint === '/v1/me') return { data: { portalId: 'portal-a', currentUser: valid ? { bitrixUserId: String(id) } : null } };
    if (endpoint === '/v1/users/me') return { data: { id, name: `Сотрудник ${id}` } };
    let rows = [];
    if (endpoint === '/v1/deals/search' && body.filter.createdAt) rows = [deal({ id, assignedById: id })];
    if (endpoint.startsWith('/v1/categories/2?')) rows = [{ id: 0, name: `Воронка ${id}` }];
    return { data: rows, meta: { hasMore: false } };
  };
  const url = await serve(t, { demo: false, key: 'vibe_app_test', apiFactory });
  const request = (session, extra = '') => fetch(url + '/api/dashboard' + q + extra, {
    headers: { 'X-Vibe-Authorization': `Bearer vibe_session_${session}`, 'X-Vibe-User-Name': 'Forged name' }
  });
  for (const [session, id] of [['a', 1], ['b', 2], ['a', 1]]) {
    const response = await request(session);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.recent[0].id, id);
    assert.equal(data.categories[0].name, `Воронка ${id}`);
    assert.equal(data.user, `Сотрудник ${id}`);
  }
  const count = endpoint => calls.filter(([session, path]) => session.endsWith('_a') && path === endpoint).length;
  assert.equal(count('/v1/users/me'), 2);
  assert.equal(count('/v1/deals/search'), 2);
  assert.equal(count('/v1/categories/2'), 1);
  assert.equal((await request('a', '&refresh=1')).status, 200);
  assert.equal(count('/v1/deals/search'), 4);
  assert.equal(count('/v1/categories/2'), 2);
  valid = false;
  assert.equal((await request('a')).status, 401);
  assert.equal(count('/v1/deals/search'), 4);
});
