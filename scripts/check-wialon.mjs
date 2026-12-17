import { loadLocalEnv } from '../src/config.js';
import { readWialonConfig } from '../src/wialon/config.js';
import { createWialonClient, WialonError } from '../src/wialon/client.js';

let client;
try {
  loadLocalEnv();
  const config = readWialonConfig(), candidate = process.argv.find(arg => arg.startsWith('--resource-id='))?.split('=')[1] || config.resourceId;
  if (candidate && !/^[1-9]\d{0,14}$/.test(candidate)) throw new Error('Некорректный ID ресурса.');
  client = createWialonClient({ ...config, readOnly: true });
  if(process.argv.includes('--availability')){
    if(!candidate)throw new WialonError('WIALON_RESOURCE_REQUIRED','Для проверки нужен WIALON_RESOURCE_ID.');
    await client.orders(candidate);
    console.log('Вход по токену и чтение заявок ресурса доступны. Данные заявок не выводятся.');
  }else{
    console.log('Сервер Remote API: '+new URL(config.apiUrl).hostname+'.');
    const resources = await client.resources();
    console.log('Токен Wialon принят: да.');
    console.log('Доступные ресурсы: '+resources.length+'.');
    for (const resource of resources) console.log(resource.id+' — '+resource.name);
    if (candidate) console.log('Ресурс '+candidate+': '+(resources.some(resource => resource.id === candidate) ? 'найден и доступен.' : 'не найден в доступных ресурсах.'));
    if(process.argv.includes('--events')){
      if(!candidate || !resources.some(resource=>resource.id===candidate))throw new WialonError('WIALON_RESOURCE_REQUIRED','Для проверки событий укажите доступный --resource-id.');
      await client.orders(candidate);
      console.log('Чтение заявок ресурса: доступно (содержимое не выводится).');
      await client.events(candidate);await client.events(candidate);
      console.log('Подписка на изменения заявок и канал avl_evts: доступны.');
      const units=await client.units();
      console.log('Чтение объектов и полей сопоставления: доступно, объектов '+units.length+'.');
      const missing=units.filter(unit=>!unit.pflds || typeof unit.pflds!=='object').length;
      console.log('Объектов без доступного раздела характеристик: '+missing+'.');
    }
  }
  console.log('Заявки и настройки объектов не изменялись.');
} catch (error) {
  console.error(error instanceof WialonError ? error.code+': '+error.message : 'Не удалось проверить Wialon. Проверьте конфигурацию подключения.');
  process.exitCode = 1;
} finally {
  if (client) await client.logout().catch(() => {});
}
