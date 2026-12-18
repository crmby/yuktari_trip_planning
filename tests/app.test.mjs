import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { version } from '../src/build.js';

test('порт и домен проверяются до запуска', () => {
  assert.throws(() => readConfig({ PORT: '0' }));
  assert.throws(() => readConfig({ B24_DOMAIN: 'example.com; https://other.com' }));
  assert.equal(readConfig({}).host, '127.0.0.1');
});

test('сервис отдаёт только каркас и health; конфиги, шаблоны и данные недоступны', async t => {
  const server = createServer(createApp({ portal: 'example.bitrix24.by' }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Планирование выездов/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self' https:\/\/vibecode.bitrix24.tech https:\/\/example.bitrix24.by/);
  assert.equal(page.headers.has('x-frame-options'), false);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('x-app-version'), version);
  for (const path of ['/.env', '/.git/config', '/templates/b24-advanced-php/www/template.html', '/src/config.js', '/data/state.json', '/%2e%2e/.env']) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
  assert.equal((await fetch(base + '/api/trips')).status, 503);
  assert.equal((await fetch(base, { method: 'POST' })).status, 405);
  assert.equal((await fetch(base, { method: 'HEAD' })).status, 200);
  for(const name of ['grid','places','rural','named']){
    const response=await fetch(base+'/addresses/'+name+'.json');
    assert.equal(response.status,200);
    await response.arrayBuffer();
  }
  const directory=await fetch(base+'/addresses/cities.json');
  assert.equal(directory.headers.get('content-encoding'),'gzip');
  assert.equal((await directory.json())[0][0],'Минск');
  assert.equal((await fetch(base+'/addresses/../package.json')).status,404);
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200); assert.equal((await health.json()).version, version);
  assert.equal((await (await fetch(base + '/api/runtime')).json()).version,version);
  for (const path of ['/css/b24-tokens.css', '/css/app.css', '/js/app.js', '/js/planner.js']) assert.equal((await fetch(base + path)).status, 200);
});
