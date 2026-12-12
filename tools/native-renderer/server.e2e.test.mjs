import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

test('end-to-end: Chromium renders the real editor canvas to PNG', { timeout: 180000 }, async () => {
  const serverPath = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const child = spawn(process.execPath, [serverPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const config = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('renderer startup timeout')), 30000);
    lines.once('line', line => {
      clearTimeout(timer);
      try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error('renderer exited before ready: ' + code)));
  });
  try {
    const headers = { Authorization: 'Bearer ' + config.token };
    const auth = await fetch('http://127.0.0.1:' + config.port + '/auth-check', { headers });
    assert.equal(auth.status, 200);
    const response = await fetch('http://127.0.0.1:' + config.port + '/export', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scale: 2,
        bundle: {
          version: 1,
          background: { type: 'gradient', color1: '#102030', color2: '#405060', angle: 135 },
          pages: [{
            id: 'e2e-page-1',
            title: 'Renderer test',
            layers: [{
              id: 'e2e-text-1', type: 'text', content: 'Chromium render test',
              fontSize: '32px', fontFamily: 'Arial', color: '#ffffff',
              bgColor: 'transparent', bold: true, align: 'center',
              x: 30, y: 160, width: 300, height: 90, opacity: 1
            }]
          }],
          fonts: [], assets: [], backdrops: [], backgroundImages: [], effects: [],
          missing: [], warnings: []
        }
      })
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.pages.length, 1);
    assert.equal(result.pages[0].pageId, 'e2e-page-1');
    const png = Buffer.from(result.pages[0].data, 'base64');
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.ok(png.length > 1000, 'PNG output should contain rendered content');
  } finally {
    child.kill('SIGTERM');
    lines.close();
  }
});
