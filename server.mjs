import http from 'node:http';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AppError, parseFilters, summarize } from './lib/analytics.mjs';
import { makeApi, loadCrm } from './lib/api.mjs';
import { demoData } from './lib/demo.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
export function createApp({ demo = process.env.DEMO_MODE === 'true', key = process.env.VIBE_APP_KEY || '', dataDir = process.env.DATA_DIR || path.join(root,'data'), apiFactory = makeApi } = {}) {
  const active = new Set();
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
      let api, profile, portal = 'demo', userId = 'demo';
      if (!demo) {
        if (!key.startsWith('vibe_app_')) throw new AppError(503,'Настройте OAuth-ключ VIBE_APP_KEY на сервере.');
        const session = req.headers['x-vibe-authorization'];
        if (!/^Bearer vibe_session_[A-Za-z0-9_-]+$/.test(session || '') || req.headers['x-vibe-caller-kind']) throw new AppError(401,'Откройте приложение из меню Битрикс24. Требуется пользовательская сессия.');
        api = apiFactory(key, session);
        const me = await api('/v1/me');
        portal = String(me.data.portalId || '');
        if (!portal) throw new AppError(502,'Не удалось определить портал пользователя.');
        profile = (await api('/v1/users/me')).data;
        if (!profile?.id) throw new AppError(401,'Не удалось определить пользователя.');
        userId = String(profile.id);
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
      lock = `${portal}:${userId}`;
      if (active.has(lock)) { lock = undefined; throw new AppError(429,'Дождитесь завершения предыдущего запроса.'); }
      active.add(lock);
      const crm = demo ? demoData() : await loadCrm(api,filters);
      if (!filters.currency) {
        filters.currency = summarize(crm.deals,crm.stages,crm.users,filters).currency;
      }
      const readId = createHash('sha256').update([portal,filters.from,filters.to,filters.offset,filters.category,filters.currency].join('|')).digest('hex');
      let plans = {}; try { plans = JSON.parse(await readFile(path.join(dataDir,`${readId}.json`),'utf8')); } catch(e) { if(e.code!=='ENOENT') throw e; }
      const summary = summarize(crm.deals,crm.stages,crm.users,filters,plans);
      json(200,{...summary,categories:crm.categories,filters,demo,canEditPlans:demo || profile?.isAdmin===true,updatedAt:new Date().toISOString(),user:demo?'Демонстрационный режим':`${profile.name || ''} ${profile.lastName || ''}`.trim()});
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
