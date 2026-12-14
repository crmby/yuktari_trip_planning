import test from 'node:test';
import assert from 'node:assert/strict';
import { needsCatalogChoice, catalogSummary, deploymentArguments, selectDeploymentKey, confirmPortal, confirmServer } from '../scripts/deploy-options.mjs';
test('управляющий ключ выбирается явно, отказ не переключает источник',()=>{
  const env={VIBE_API_KEY:'personal-test',VIBE_APP_KEY:'vibe_app_test'};
  assert.equal(selectDeploymentKey(env).key,env.VIBE_APP_KEY);
  assert.equal(deploymentArguments([]).keySource,'app');
  assert.equal(selectDeploymentKey(env,deploymentArguments(['--key-source=api']).keySource).key,env.VIBE_API_KEY);
  assert.equal(selectDeploymentKey(env,deploymentArguments(['--key-source=app']).keySource).key,env.VIBE_APP_KEY);
  assert.throws(()=>selectDeploymentKey({VIBE_API_KEY:'personal-test'},'app'));
  assert.throws(()=>deploymentArguments(['--key-source=api','--key-source=app']));
  assert.throws(()=>deploymentArguments(['--key-source=unknown']));
});
test('доставка распознаёт домен /me и блокирует чужой портал или неполный ответ',()=>{
  const expected='example.bitrix24.by';
  for(const portal of [expected,'https://EXAMPLE.bitrix24.by/',{domain:expected}])confirmPortal({portal},expected);
  for(const portal of [null,{},'https://example.bitrix24.by/path'])assert.throws(()=>confirmPortal({portal},expected),/распознаваемый домен/);
  assert.throws(()=>confirmPortal({portal:expected+'.invalid'},expected),/отличается от B24_DOMAIN/);
});
test('проверка доставки требует совпадения сервера, адреса и режима',()=>{
  const server={id:'test',appUrl:'https://test.invalid',mode:'BLACKHOLE'};
  confirmServer(server,'test',server.appUrl+'/');
  assert.throws(()=>confirmServer(server,'wrong',server.appUrl),/SERVER_ID/);
  assert.throws(()=>confirmServer(server,'test','https://other.invalid'),/APP_URL/);
  assert.throws(()=>confirmServer({...server,mode:'OPEN'},'test',server.appUrl),/BLACKHOLE/);
});
test('вопрос о каталоге нужен только без выбора и без существующей карточки',()=>{
  assert.equal(needsCatalogChoice({showInBitrix24:'NOT_CHOSEN',b24CatalogSync:{itemId:null}}),true);
  for (const showInBitrix24 of ['YES','NO']) assert.equal(needsCatalogChoice({showInBitrix24,b24CatalogSync:{itemId:null}}),false);
  assert.equal(needsCatalogChoice({showInBitrix24:'NOT_CHOSEN',b24CatalogSync:{itemId:45}}),false);
  assert.equal(needsCatalogChoice({showInBitrix24:'NOT_CHOSEN'}),false);
});
test('статус каталога отличает показ, скрытие, очередь и неизвестное состояние',()=>{
  assert.match(catalogSummary({showInBitrix24:'YES',b24CatalogSync:{itemId:45,status:'SYNCED'}}),/показывается/);
  assert.match(catalogSummary({showInBitrix24:'NO',b24CatalogSync:{itemId:null,status:'SYNCED'}}),/скрыто/);
  assert.match(catalogSummary({showInBitrix24:'NO',b24CatalogSync:{itemId:45,pendingOp:'DELETE'}}),/в очереди/);
  assert.match(catalogSummary({showInBitrix24:'YES',b24CatalogSync:{itemId:null,status:'FAILED'}}),/требует проверки/);
  assert.match(catalogSummary({}),/недоступно/);
});
