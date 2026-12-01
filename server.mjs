import http from 'node:http';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AppError, parseFilters, summarize } from './lib/analytics.mjs';
import { isEmployeeSession, makeApi, loadDeals, loadDictionaries } from './lib/api.mjs';
import { demoData } from './lib/demo.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const cacheTtl = 5 * 60 * 1000;

async function cached(cache, key, refresh, load) {
  const entry = cache.get(key);
  if (!refresh && entry && Date.now() - entry.at < cacheTtl) return entry;
  const next = { data: await load(), at: Date.now() };
  cache.delete(key);
  cache.set(key, next);
  if (cache.size > 64) cache.delete(cache.keys().next().value);
  return next;
}

export function createApp({ demo = process.env.DEMO_MODE === 'true', key = process.env.VIBE_APP_KEY || '', dataDir = process.env.DATA_DIR || path.join(root,'data'), apiFactory = makeApi } = {}) {
  const active = new Set();
  const snapshots = new Map();
  const dictionaries = new Map();
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control','no-store'); res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
    const json = (code, body) => { res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(body)); };
    let lock;
    try {
      const url = new URL(req.url, 'http://localhost');
      const files = {'/':'index.html','/app.js':'app.js','/style.css':'style.css'};
      if (files[url.pathname] && ['GET','HEAD'].includes(req.method)) {
        const types = {'/':'text/html','/app.js':'text/javascript','/style.css':'text/css'};
        res.writeHead(200,{'Content-Type':`${types[url.pathname]}; charset=utf-8`});
        res.end(req.method === 'HEAD' ? undefined : await readFile(path.join(root,'public',files[url.pathname]))); return;
      }
      if (url.pathname === '/health' && req.method === 'GET') return json(200,{ok:true});
      if (!['/api/dashboard','/api/plans'].includes(url.pathname)) throw new AppError(404,'Не найдено.');
      if ((url.pathname === '/api/dashboard' && req.method !== 'GET') || (url.pathname === '/api/plans' && req.method !== 'PUT')) throw new AppError(405,'Метод не поддерживается.');
      let api, profile, session, portal = 'demo', userId = 'demo';
      if (!demo) {
        session = req.headers['x-vibe-authorization'];
        if (!isEmployeeSession(session) || req.headers['x-vibe-caller-kind']) throw new AppError(401,'Откройте приложение из меню Битрикс24. Требуется пользовательская сессия.');
        if (!key.startsWith('vibe_app_')) throw new AppError(503,'Настройте OAuth-ключ VIBE_APP_KEY на сервере.');
        api = apiFactory(key, session);
        const me = await api('/v1/me');
        portal = me.data?.portalId;
        if (typeof portal !== 'string' || !portal) throw new AppError(502,'Не удалось определить портал пользователя.');
        profile = (await api('/v1/users/me')).data;
        userId = String(profile?.id ?? '');
        if (!/^\d+$/.test(userId) || userId !== String(me.data?.currentUser?.bitrixUserId ?? '')) {
          throw new AppError(401,'Не удалось подтвердить сессию пользователя. Откройте приложение из Битрикс24 заново.');
        }
      }
      const filters = parseFilters(url.searchParams);
      const planId = createHash('sha256').update([portal,filters.from,filters.to,filters.offset,filters.category,filters.currency || 'RUB'].join('|')).digest('hex');
      const planPath = path.join(dataDir,`${planId}.json`);
      if (req.method === 'PUT') {
        if (req.headers['sec-fetch-site'] === 'cross-site' || req.headers['x-dashboard-request'] !== '1' || req.headers['content-type'] !== 'application/json') throw new AppError(403,'Запрос настроек отклонён.');
        if (!demo && profile.isAdmin !== true) throw new AppError(403,'Только администратор может редактировать планы.');
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw)>50000) throw new AppError(413,'Слишком большой запрос.'); }
        let plans; try { plans = JSON.parse(raw); } catch { throw new AppError(400,'Некорректный JSON.'); }
        if (!plans || Array.isArray(plans) || typeof plans !== 'object' || Object.keys(plans).length>1000 || Object.entries(plans).some(([id,v])=>!/^\d+$/.test(id) || typeof v!=='number' || !Number.isFinite(v) || v<0 || v>1e12)) throw new AppError(400,'Планы должны быть неотрицательными числами.');
        await mkdir(dataDir,{recursive:true,mode:0o700});
        const temp = `${planPath}.${randomUUID()}.tmp`;
        await writeFile(temp,JSON.stringify(plans),{mode:0o600}); await rename(temp,planPath);
        return json(200,{success:true});
      }
      lock = JSON.stringify([portal, userId]);
      if (active.has(lock)) { lock = undefined; throw new AppError(429,'Дождитесь завершения предыдущего запроса.'); }
      active.add(lock);
      let crm, updatedAt = Date.now();
      if (demo) {
        crm = demoData();
      } else {
        const sessionId = createHash('sha256').update(session).digest('hex');
        const scope = [portal, userId, sessionId, filters.category];
        const refresh = url.searchParams.get('refresh') === '1';
        const deadline = Date.now() + 90000;
        const snapshot = await cached(snapshots, JSON.stringify([...scope, filters.start, filters.end]), refresh, () => loadDeals(api, filters, deadline));
        const dictionary = await cached(dictionaries, JSON.stringify(scope), refresh, () => loadDictionaries(api, filters.category, deadline));
        crm = { deals: snapshot.data, ...dictionary.data };
        updatedAt = snapshot.at;
      }
      if (!filters.currency) {
        filters.currency = summarize(crm.deals,crm.stages,crm.users,filters).currency;
      }
      const readId = createHash('sha256').update([portal,filters.from,filters.to,filters.offset,filters.category,filters.currency].join('|')).digest('hex');
      let plans = {}; try { plans = JSON.parse(await readFile(path.join(dataDir,`${readId}.json`),'utf8')); } catch(e) { if(e.code!=='ENOENT') throw e; }
      const summary = summarize(crm.deals,crm.stages,crm.users,filters,plans);
      json(200,{...summary,categories:crm.categories,filters,demo,canEditPlans:demo || profile?.isAdmin===true,updatedAt:new Date(updatedAt).toISOString(),user:demo?'Демонстрационный режим':`${profile.name || ''} ${profile.lastName || ''}`.trim()});
    } catch(e) {
      json(e.status || 500,{error:e.status ? e.message : 'Ошибка сервера. Повторите запрос или обратитесь к администратору.'});
    } finally { if(lock) active.delete(lock); }
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const demo = process.env.DEMO_MODE === 'true';
  if (demo && process.env.NODE_ENV === 'production') throw new Error('DEMO_MODE is forbidden in production');
  createApp().listen(Number(process.env.PORT || 3000),demo?'127.0.0.1':'0.0.0.0',()=>console.log(`Dashboard listening on port ${process.env.PORT || 3000}${demo?' (DEMO)':''}`));
}
