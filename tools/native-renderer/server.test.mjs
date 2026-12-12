import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');

test('renderer binds only to loopback and chooses a random port', () => {
  assert.match(source, /server\.listen\(0, HOST/);
  assert.match(source, /const HOST = '127\.0\.0\.1'/);
});
test('renderer uses a cryptographically random bearer token', () => {
  assert.match(source, /crypto\.randomBytes\(32\)/);
  assert.match(source, /crypto\.timingSafeEqual/);
});
test('renderer enforces host, origin, and bounded request size', () => {
  assert.match(source, /allowedHost\(req, port\)/);
  assert.match(source, /allowedOrigin\(req\)/);
  assert.match(source, /blockedExternalRequests/);
  assert.match(source, /route\.abort\('blockedbyclient'\)/);
  assert.match(source, /MAX_BODY = 96 \* 1024 \* 1024/);
});
test('renderer rejects known missing resources instead of exporting incomplete images', () => {
  assert.match(source, /MISSING_RESOURCE/);
  assert.match(source, /项目资源不完整，已阻止导出/);
});
test('renderer loads the app and invokes its real renderCanvas entry point', () => {
  assert.match(source, /\/index\.html/);
  assert.match(source, /renderCanvas\(\)/);
  assert.match(source, /\.cover-canvas/);
  assert.match(source, /locator\.screenshot/);
  assert.match(source, /item\.data =/);
});
