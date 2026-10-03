export class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function parseFilters(params) {
  const from = params.get('from'), to = params.get('to');
  const valid = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
  if (!valid(from) || !valid(to)) throw new AppError(400, 'Укажите корректные даты периода.');
  const start = Date.parse(from), end = Date.parse(to) + 86400000;
  if (end <= start || end - start > 366 * 86400000) throw new AppError(400, 'Период должен составлять от 1 до 366 дней.');
  const category = params.get('category') || '0';
  if (!/^\d{1,10}$/.test(category)) throw new AppError(400, 'Некорректная воронка.');
  const currency = params.get('currency') || '';
  if (currency && !/^[A-Z]{3}$/.test(currency)) throw new AppError(400, 'Некорректная валюта.');
  // Explicit fixed offset supports the user's calendar days, including end-exclusive boundary.
  const offset = Number(params.get('offset') || 0);
  if (!Number.isInteger(offset) || Math.abs(offset) > 840) throw new AppError(400, 'Некорректный часовой пояс.');
  return { from, to, category, currency, offset, start: start - offset * 60000, end: end - offset * 60000 };
}

export function summarize(deals, stages, users, filters, plans = {}) {
  const matches = d => String(d.categoryId ?? 0) === filters.category;
  const inside = date => { const t = Date.parse(date); return t >= filters.start && t < filters.end; };
  const relevant = deals.filter(d => matches(d) && (inside(d.createdAt) || (d.stageSemanticId === 'S' && inside(d.closedAt))));
  const currencies = [...new Set(relevant.map(d => d.currency).filter(Boolean))].sort();
  const currency = filters.currency || currencies[0] || 'RUB';
  const selected = relevant.filter(d => d.currency === currency);
  for (const d of selected) {
    if (!Number.isFinite(Number(d.amount)) || d.amount == null || d.amount === '' || !['P', 'S', 'F'].includes(d.stageSemanticId))
      throw new AppError(502, 'CRM вернула сделку без корректной суммы или семантики стадии. Расчёт остановлен.');
  }
  const created = selected.filter(d => inside(d.createdAt));
  const won = selected.filter(d => d.stageSemanticId === 'S' && inside(d.closedAt));
  const sum = rows => rows.reduce((n, d) => n + Math.round(Number(d.amount) * 100), 0) / 100;
  const names = new Map(users.map(u => [String(u.id), `${u.name || ''} ${u.lastName || ''}`.trim()]));
  const stageNames = new Map(stages.map(s => [String(s.statusId), s.name]));
  const decorate = d => ({ ...d, responsible: names.get(String(d.assignedById)) || `Сотрудник #${d.assignedById}`, stageName: stageNames.get(d.stageId) || d.stageId });
  const stageIds = [...new Set([...stages.map(s => s.statusId), ...created.map(d => d.stageId)])];
  const funnel = stageIds.map(id => {
    const rows = created.filter(d => d.stageId === id);
    return { id, name: stageNames.get(id) || id, count: rows.length, amount: sum(rows) };
  });
  const managers = [...new Set([...users.map(u => String(u.id)), ...won.map(d => String(d.assignedById))])].map(id => {
    const fact = sum(won.filter(d => String(d.assignedById) === id));
    const plan = Number(plans[id]) || 0;
    return { id, name: names.get(id) || `Сотрудник #${id}`, fact, plan, percent: plan > 0 ? fact / plan * 100 : null };
  }).sort((a, b) => (b.percent ?? -1) - (a.percent ?? -1) || b.fact - a.fact);
  const daily = [];
  for (let t = filters.start; t < filters.end; t += 86400000) {
    daily.push({ date: new Date(t + filters.offset * 60000).toISOString().slice(0, 10), amount: sum(won.filter(d => Date.parse(d.closedAt) >= t && Date.parse(d.closedAt) < t + 86400000)) });
  }
  return {
    currency, currencies, funnel, managers, daily,
    kpi: { open: sum(created.filter(d => d.stageSemanticId === 'P')), won: won.length, revenue: sum(won), average: won.length ? sum(won) / won.length : 0, conversion: created.length ? created.filter(d => d.stageSemanticId === 'S').length / created.length * 100 : 0 },
    created: created.map(decorate), wonDeals: won.map(decorate),
    recent: [...created].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || Number(b.id) - Number(a.id)).slice(0, 20).map(decorate),
    omittedCurrency: relevant.filter(d => !d.currency).length,
  };
}
