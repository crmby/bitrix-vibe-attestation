// Run on the user's Mac, where the platform is reachable. No credentials saved.
import https from 'node:https';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const root=fileURLToPath(new URL('..',import.meta.url));
const base='https://vibecode.bitrix24.tech';
const personal=process.env.VIBECODE_API_KEY;
const command=process.argv[2];
const statePath=new URL('../.deploy/state.json',import.meta.url);
const safe = value => String(value).replace(/vibe_(?:api|app|session)_[A-Za-z0-9_-]+/g,'[REDACTED]');
if (!personal?.startsWith('vibe_api_')) throw new Error('Введите персональный VIBECODE_API_KEY через скрытый ввод и export.');
function request(method,path,body,contentType='application/json') {
  return new Promise((resolve,reject)=>{
    const payload=body==null?null:Buffer.isBuffer(body)?body:Buffer.from(JSON.stringify(body));
    const req=https.request(base+path,{method,headers:{'X-Api-Key':personal,...(payload?{'Content-Type':contentType,'Content-Length':payload.length}:{})}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{
        let result;try{result=JSON.parse(Buffer.concat(chunks).toString());}catch{return reject(new Error(`HTTP ${res.statusCode}: ответ не JSON. Не повторяйте деплой без проверки состояния.`));}
        for(const warning of result.warnings || [])console.warn(safe(warning));
        if(res.statusCode>=400 || result.success===false)return reject(new Error(`HTTP ${res.statusCode}: ${safe(result.error?.code || 'API_ERROR')}. Проверьте состояние в кабинете; не повторяйте запись вслепую.`));
        resolve(result);
      });
    });
    req.setTimeout(720000,()=>req.destroy(new Error('Тайм-аут. Результат операции неизвестен. Проверьте сервер в кабинете перед повтором.')));
    req.on('error',reject);if(payload)req.write(payload);req.end();
  });
}
async function save(state){await mkdir(new URL('../.deploy/',import.meta.url),{recursive:true,mode:0o700});await writeFile(statePath,JSON.stringify(state,null,2),{mode:0o600});}
async function getState(){return JSON.parse(await readFile(statePath,'utf8'));}
try {
  if(command==='deploy') {
    const appKey=process.env.VIBE_APP_KEY,appId=process.env.VIBE_APP_ID;
    if(!appKey?.startsWith('vibe_app_') || !/^[a-zA-Z0-9_-]+$/.test(appId || ''))throw new Error('Нужны VIBE_APP_KEY и VIBE_APP_ID одного OAuth-приложения.');
    let previous;try{previous=await getState();}catch(e){if(e.code!=='ENOENT')throw e;}
    if(previous)throw new Error('Есть .deploy/state.json. Это не чистая первая установка; используйте status и проверьте существующий сервер. Автоматическая перезапись отключена.');
    const existing=await request('GET','/v1/infra/servers');
    if(!Array.isArray(existing.data) || existing.data.length || existing.meta?.hasMore)throw new Error('Список серверов не пуст или имеет неожиданный формат. Уточните целевой сервер перед деплоем.');
    const app=await request('GET',`/v1/apps/${appId}`);
    if(!app.data)throw new Error('OAuth-приложение не найдено.');
    execFileSync(process.execPath,['--test'],{cwd:root,stdio:'inherit'});
    execFileSync(process.execPath,['scripts/package.mjs'],{cwd:root,stdio:'inherit'});
    const archive=await readFile(new URL('../dist/sales-dashboard.tar.gz',import.meta.url));
    // Save the attempt BEFORE mutation: a lost response must not cause duplicate creation.
    await save({appId,phase:'create-requested',startedAt:new Date().toISOString()});
    const result=await request('POST','/v1/infra/servers',{
      name:'sales-dashboard',displayName:'Дашборд продаж',description:'Воронка CRM, показатели продаж, динамика и план/факт команды.',
      source:{content:archive.toString('base64')},runtime:'node20',start:'node server.mjs',port:3000,healthPath:'/',
      env:{VIBE_APP_KEY:appKey,NODE_ENV:'production',DEMO_MODE:'false',DATA_DIR:'/data'},
    });
    const server=result.data?.server || result.data;
    const state={appId,serverId:server?.id,appUrl:server?.appUrl || result.data?.appUrl,phase:'create-returned'};
    await save(state);
    if(result.reused || result.data?.reused || result.sourceIgnored || result.data?.sourceIgnored)throw new Error('Платформа вернула существующий слот. Остановлено: проверьте сервер перед дальнейшими действиями.');
    if(!state.serverId)throw new Error('Ответ не содержит ID сервера. Проверьте кабинет; повторный deploy не запускайте.');
    console.log(`Сервер: ${state.serverId}. Следующий шаг: node scripts/platform.mjs finalize`);
  } else if(command==='status') {
    const state=await getState();
    if(!state.serverId){console.log('ID неизвестен. Проверьте серверы в кабинете; не повторяйте создание.');process.exitCode=1;}
    else {const r=await request('GET',`/v1/infra/servers/${state.serverId}`);console.log(JSON.stringify({id:r.data?.id,status:r.data?.status,kind:r.data?.kind,appUrl:r.data?.appUrl},null,2));}
  } else if(command==='finalize') {
    const state=await getState();if(!state.serverId)throw new Error('Нет ID сервера. Проверьте кабинет.');
    const response=await request('GET',`/v1/infra/servers/${state.serverId}`),server=response.data;
    if(String(server.status).toLowerCase()!=='running')throw new Error('Сервер ещё не running. Проверьте status и журналы в кабинете.');
    const appUrl=server.appUrl || state.appUrl;
    if(!/^https:\/\/[a-z0-9-]+\.vibecode\.bitrix24\.tech\/?$/.test(appUrl || ''))throw new Error('Публичный appUrl не определён. Нужна проверка ответа платформы.');
    const boundary='sales-dashboard-icon',icon=await readFile(new URL('../app-icon.svg',import.meta.url));
    const multipart=Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="app-icon.svg"\r\nContent-Type: image/svg+xml\r\n\r\n`),icon,Buffer.from(`\r\n--${boundary}--\r\n`)]);
    await request('POST',`/v1/infra/servers/${state.serverId}/icon`,multipart,`multipart/form-data; boundary=${boundary}`);
    await request('PATCH',`/v1/apps/${state.appId}`,{appUrl,placementResizeEnabled:true});
    await save({...state,appUrl,phase:'configured'});
    console.log(`Адрес: ${appUrl}\nЗначок загружен, OAuth appUrl настроен. В кабинете авторизуйте это OAuth-приложение, выберите левое меню и опубликуйте. Данные CRM нужно проверить внутри портала.`);
  } else throw new Error('Команды: deploy (первая установка), status, finalize.');
} catch(e) { console.error(safe(e.message));process.exitCode=1; }
