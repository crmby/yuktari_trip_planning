export function readWialonConfig(env = process.env) {
  const secureUrl = (value, fallback) => {
    const url = new URL(value || fallback);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Wialon: требуется HTTPS-адрес без токена и параметров.');
    return url.href;
  };
  const resourceId = String(env.WIALON_RESOURCE_ID || '');
  if (resourceId && !/^[1-9]\d{0,14}$/.test(resourceId)) throw new Error('WIALON_RESOURCE_ID должен быть числовым ID ресурса.');
  return {
    enabled: env.WIALON_ENABLED === 'true', token: env.WIALON_TOKEN || '', resourceId,
    apiUrl: secureUrl(env.WIALON_API_URL, 'https://host.local3.wialon.host/wialon/ajax.html'),
    importUrl: secureUrl(env.WIALON_IMPORT_URL, 'https://logistics.local3.wialon.host/api/import'),
  };
}
