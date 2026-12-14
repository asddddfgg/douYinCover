import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../../js/ai-sources.js', import.meta.url), 'utf8');
const orchestrator = await readFile(new URL('../../js/ai-v2-orchestrator.js', import.meta.url), 'utf8');
const client = await readFile(new URL('../../js/native-export-client.js', import.meta.url), 'utf8');

function makeHarness(initial = {}, options = {}) {
  const values = new Map(Object.entries(initial));
  const calls = [];
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  };
  let configured = !!options.configured;
  const native = {
    isConfigured: () => true,
    request: async (pathname, options = {}) => {
      calls.push({ pathname, options });
      if (pathname === '/ai/config' && (!options.method || options.method === 'GET')) {
        return { configured, model: 'deepseek-flash', maxOutputTokens: 32768 };
      }
      if (pathname === '/ai/config' && options.method === 'PUT') {
        const body = JSON.parse(options.body);
        assert.ok(body.apiKey);
        configured = true;
        return { configured: true, model: body.model, maxOutputTokens: body.maxOutputTokens };
      }
      if (pathname === '/ai/config' && options.method === 'DELETE') {
        configured = false;
        return { configured: false };
      }
      if (pathname === '/ai/chat') return { content: 'safe response', usage: { prompt_tokens: 1 } };
      throw new Error('unexpected route');
    }
  };
  const window = { localStorage: storage, NativeExport: native };
  runInNewContext(source, { window, URL, Promise, Number, Math, Date });
  return { AiSources: window.AiSources, values, calls, native };
}

test('legacy browser key migrates only after local DPAPI service acknowledges save', async () => {
  const h = makeHarness({
    douyin_ai_api_key_v1: 'legacy-secret-value',
    douyin_ai_api_config_v1: JSON.stringify({ version: 1, model: 'deepseek-chat', maxOutputTokens: 8192 })
  });
  const result = await h.AiSources.getApiConfig();
  assert.equal(result.ok, true);
  assert.equal(result.config.configured, true);
  assert.equal(h.values.has('douyin_ai_api_key_v1'), false);
  const put = h.calls.find(x => x.pathname === '/ai/config' && x.options.method === 'PUT');
  assert.equal(JSON.parse(put.options.body).apiKey, 'legacy-secret-value');
  assert.equal(Object.prototype.hasOwnProperty.call(h.AiSources.loadApiConfig(), 'apiKey'), false);
});


test('legacy browser key is retained when DPAPI is already configured and removed only by explicit cleanup', async () => {
  const h = makeHarness({
    douyin_ai_api_key_v1: 'legacy-secret-value',
    douyin_ai_api_config_v1: JSON.stringify({ version: 1, model: 'deepseek-chat', maxOutputTokens: 8192 })
  }, { configured: true });
  const state = await h.AiSources.getApiConfig();
  assert.equal(state.ok, true);
  assert.equal(state.config.configured, true);
  assert.equal(state.legacyPending, true);
  assert.equal(h.AiSources.hasLegacyApiKey(), true);
  assert.equal(h.values.get('douyin_ai_api_key_v1'), 'legacy-secret-value');
  assert.equal(h.calls.some(x => x.options.method === 'PUT'), false);

  const cleared = h.AiSources.clearLegacyApiKey();
  assert.deepEqual(cleared, { ok: true });
  assert.equal(h.AiSources.hasLegacyApiKey(), false);
  assert.equal(h.values.has('douyin_ai_api_key_v1'), false);
  assert.equal(h.AiSources.loadApiConfig().configured, true);
  assert.equal(h.calls.some(x => x.options.method === 'DELETE'), false);
});
\ntest('new key is sent only to authenticated localhost config route and never written to browser storage', async () => {
  const h = makeHarness();
  const result = await h.AiSources.saveApiConfig('new-secret-value', 'deepseek-flash', 16384);
  assert.equal(result.ok, true);
  assert.equal(h.values.has('douyin_ai_api_key_v1'), false);
  assert.equal(JSON.stringify(h.AiSources.loadApiConfig()).includes('new-secret-value'), false);
  assert.equal(h.calls[0].pathname, '/ai/config');
  assert.equal(h.calls[0].options.method, 'PUT');
});

test('AI chat uses the localhost service; browser fetch and Authorization headers are absent', async () => {
  const h = makeHarness();
  const result = await h.AiSources.callApi({ system: 'system', user: 'selected text' });
  assert.equal(result.ok, true);
  assert.equal(result.content, 'safe response');
  assert.equal(h.calls[0].pathname, '/ai/chat');
  assert.doesNotMatch(source, /w\.fetch\(DEFAULT_API\.endpoint/);
  assert.doesNotMatch(source, /Authorization:\s*'Bearer '/);
});

test('legacy direct-fetch provider is disabled', () => {
  assert.match(orchestrator, /已禁用浏览器直连 AI Provider/);
  assert.doesNotMatch(orchestrator, /headers\.Authorization\s*=\s*'Bearer '/);
});

test('native client exposes only its authenticated local request helper', () => {
  assert.match(client, /request\s*\n\s*\};/);
  assert.match(client, /'Authorization': 'Bearer '\s*\+\s*cfg\.token/);
});
