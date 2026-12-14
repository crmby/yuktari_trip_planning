import { loadLocalEnv, readConfig } from '../src/config.js';
import { deploymentArguments, selectDeploymentKey, confirmPortal, confirmServer } from './deploy-options.mjs';

const base = 'https://vibecode.bitrix24.tech/v1';

async function get(path, key, label) {
  let response;
  try {
    response = await fetch(base + path, {
      headers: { 'X-Api-Key': key }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const code = error.cause?.code;
    const dns = ['ENOTFOUND', 'EAI_AGAIN'].includes(code);
    throw new Error(dns
      ? `${label}: DNS не определил адрес VibeCode. Ключ не проверен.`
      : `${label}: HTTPS-соединение с VibeCode не установлено. Проверьте сеть, VPN и доступ Node.js. Ключ не проверен.`);
  }
  let body;
  try { body = await response.json(); } catch { throw new Error(`${label}: HTTP ${response.status}, неожиданный формат ответа.`); }
  if (!response.ok || body.success !== true) {
    // Remote bodies and messages can contain sensitive data: expose only the status.
    throw new Error(`${label}: VibeCode отклонил запрос, HTTP ${response.status}. Подробности проверьте в кабинете VibeCode.`);
  }
  console.log(`${label}: HTTP ${response.status}, успешно.`);
  return body.data;
}

try {
  const { keySource, dryRun } = deploymentArguments(process.argv.slice(2));
  if (dryRun) throw new Error('Допустимые параметры проверки: --key-source=app или --key-source=api.');
  loadLocalEnv();
  const { key, variable } = selectDeploymentKey(process.env, keySource);
  const { SERVER_ID: serverId } = process.env;
  const { portal, appUrl } = readConfig();
  if (!serverId || !portal || !appUrl) throw new Error('Заполните SERVER_ID, B24_DOMAIN и APP_URL в локальном .env.');
  console.log(`Источник ключа доставки: ${variable}.`);
  const me = await get('/me', key, 'Проверка ключа');
  confirmPortal(me, portal);
  console.log('Домен портала совпадает с настройками.');
  const server = await get(`/infra/servers/${encodeURIComponent(serverId)}`, key, 'Доступ к серверу');
  confirmServer(server, serverId, appUrl);
  console.log('SERVER_ID, APP_URL и режим BLACKHOLE подтверждены.');
  console.log('Проверка завершена. Деплой и удалённые команды не выполнялись.');
} catch (error) {
  // Print only locally composed messages, never exceptions from the .env loader.
  const safe = /^(Проверка ключа:|Доступ к серверу:|Заполните |VibeCode:|Для этого проекта|Допустим|APP_URL |B24_DOMAIN )/.test(error.message || '');
  console.error(safe ? error.message : 'Не удалось проверить подключение. Проверьте локальную конфигурацию; значения не выводятся.');
  process.exitCode = 1;
}
