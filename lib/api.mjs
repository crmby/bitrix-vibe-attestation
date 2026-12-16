import { AppError } from './analytics.mjs';
const BASE = 'https://vibecode.bitrix24.tech';
export const isEmployeeSession = value => typeof value === 'string' && /^Bearer vibe_session_[A-Za-z0-9_-]+$/.test(value);

export function makeApi(key, session, fetcher = fetch) {
  return async (path, body) => {
    if (!isEmployeeSession(session)) throw new AppError(401, 'Требуется пользовательская сессия Битрикс24.');
    if (!key.startsWith('vibe_app_')) throw new AppError(503, 'Настройте OAuth-ключ VIBE_APP_KEY на сервере.');
    const method = body ? 'POST' : 'GET';
    const endpoint = path.split('?')[0];
    const crmV2 = endpoint === '/v1/statuses' || endpoint === '/v1/deals/search';
    let response;
    try {
      response = await fetcher(BASE + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: {
          'X-Api-Key': key,
          Authorization: session,
          ...(crmV2 ? { 'X-Crm-Api': 'v2' } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      const code = error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR';
      console.warn('VibeCode API', { method, endpoint, code });
      throw new AppError(502, 'Не удалось получить данные CRM. Повторите запрос.');
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.success) {
      const upstreamCode = result?.error?.code;
      const code = typeof upstreamCode === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(upstreamCode)
        ? upstreamCode : 'UNEXPECTED_RESPONSE';
      console.warn('VibeCode API', { method, endpoint, status: response.status, code });
      const status = [401,403,429].includes(response.status) ? response.status : 502;
      const messages = {401:'Сессия истекла. Откройте приложение заново из Битрикс24.',403:'Недостаточно прав CRM или скоупов приложения.',429:'CRM ограничила частоту запросов. Повторите чуть позже.'};
      throw new AppError(status, messages[status] || 'Не удалось получить данные CRM. Повторите запрос.');
    }
    return result;
  };
}

export async function allPages(request, path, body = {}, { maxRows = 10000, deadline = Date.now() + 90000 } = {}) {
  const rows = [], seen = new Set();
  for (let offset = 0; ; offset += 50) {
    if (Date.now() > deadline) throw new AppError(422, 'Слишком большой объём данных. Сократите период.');
    const result = await request(path, { ...body, autoWindow: false, sort: { id: 'ASC' }, limit: 50, offset, withTotal: false });
    if (!Array.isArray(result.data) || result.meta?.windowErrors || result.meta?.pageErrorSample)
      throw new AppError(502, 'CRM вернула неполную выборку. Итоги не показаны; повторите запрос.');
    for (const row of result.data) {
      if (row.id == null || seen.has(String(row.id))) throw new AppError(502, 'Выборка изменилась при загрузке. Повторите запрос.');
      seen.add(String(row.id)); rows.push(row);
    }
    if (rows.length > maxRows) throw new AppError(422, `Выборка превышает ${maxRows} записей. Сократите период.`);
    if (result.meta?.hasMore === false) return rows;
    if (result.meta?.hasMore !== true || !result.data.length) throw new AppError(502, 'CRM не подтвердила полноту выборки. Повторите запрос.');
  }
}

export async function loadDeals(api, filters, deadline) {
  const range = { $gte: new Date(filters.start).toISOString(), $lt: new Date(filters.end).toISOString() };
  const select = ['id','title','amount','currency','stageId','stageSemanticId','assignedById','categoryId','createdAt','closedAt'];
  const created = await allPages(api, '/v1/deals/search', { filter: { categoryId: Number(filters.category), createdAt: range }, select }, { deadline });
  const won = await allPages(api, '/v1/deals/search', { filter: { categoryId: Number(filters.category), stageSemanticId: 'S', closedAt: range }, select }, { deadline });
  return [...new Map([...created, ...won].map(d => [String(d.id), d])).values()];
}

export async function loadDictionaries(api, category, deadline) {
  const entityId = category === '0' ? 'DEAL_STAGE' : `DEAL_STAGE_${category}`;
  const categories = await allPages((endpoint, page) => {
    const query = new URLSearchParams({ limit: String(page.limit), offset: String(page.offset), select: 'id,name' });
    return api(`${endpoint}?${query}`);
  }, '/v1/categories/2', {}, { deadline });
  const stages = await allPages((endpoint, page) => {
    const query = new URLSearchParams({ 'filter[entityId]': entityId, limit: String(page.limit), offset: String(page.offset) });
    return api(`${endpoint}?${query}`);
  }, '/v1/statuses', {}, { deadline });
  const users = await allPages((p,b)=>api(`${p}?${new URLSearchParams({limit:String(b.limit),offset:String(b.offset),select:'id,name,lastName',sort:'id'})}`), '/v1/users', {}, { deadline });
  return { categories, stages: stages.sort((a,b)=>Number(a.sort)-Number(b.sort)), users };
}
