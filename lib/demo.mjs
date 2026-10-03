export function demoData() {
  const users = [{id:1,name:'Анна',lastName:'Волкова'},{id:2,name:'Михаил',lastName:'Орлов'},{id:3,name:'Елена',lastName:'Соколова'}];
  const stages = ['Новая сделка','Переговоры','Предложение','Договор','Успешно','Отказ'].map((name,i)=>({statusId:['NEW','PREPARATION','PREPAYMENT_INVOICE','EXECUTING','WON','LOSE'][i],name,sort:i}));
  const now = new Date(), y = now.getUTCFullYear(), m = now.getUTCMonth();
  const deals = Array.from({length:48}, (_,i)=> {
    const stage = i % 6;
    return {id:i+1,title:['Поставка оборудования','Годовое сопровождение','Внедрение CRM','Расширение лицензии'][i%4] + ` · ${['Альфа','Вектор','Север','Горизонт'][Math.floor(i/4)%4]} #${i+1}`,amount:35000+i*7500,currency:'RUB',stageId:stages[stage].statusId,stageSemanticId:stage===4?'S':stage===5?'F':'P',assignedById:i%3+1,categoryId:0,createdAt:new Date(Date.UTC(y,m,i%28+1,10)).toISOString(),closedAt:new Date(Date.UTC(y,m,Math.min(i%28+3,28),14)).toISOString()};
  });
  return { deals, stages, users, categories:[{id:0,name:'Основная воронка'},{id:1,name:'Повторные продажи'}] };
}
