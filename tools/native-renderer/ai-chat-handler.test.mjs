import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handleAiChat } from './ai-chat-handler.mjs';

const API_KEY = 'never-log-this-test-key';
const config = { configured: true, apiKey: API_KEY, model: 'deepseek-flash', maxOutputTokens: 32768 };

async function withHandler(fetchImpl, run, secretConfig = config, requestOverrides = {}) {
  const server = http.createServer(async (req, res) => {
    await handleAiChat(req, res, {
      aiSecrets: { getCredentials: async () => secretConfig },
      fetchImpl,
      cors: () => ({}),
      readJson: async request => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      },
      send: (res, status, value) => {
        const body = Buffer.from(JSON.stringify(value));
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length });
        res.end(body);
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    const response = await fetch('http://127.0.0.1:' + address.port + '/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'test prompt must not be returned' }],
        probe: true,
        maxTokens: 16,
        timeoutMs: 10000,
        ...requestOverrides
      })
    });
    const data = await response.json();
    await run({ response, data });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function jsonResponse(status, value) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(value) };
}

test('connectivity probe succeeds on valid HTTP 200 response even when model content is empty', async () => {
  await withHandler(async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer ' + API_KEY);
    const payload = JSON.parse(options.body);
    assert.equal(payload.max_tokens, 16);
    return jsonResponse(200, { choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 2, completion_tokens: 16, total_tokens: 18 } });
  }, ({ response, data }) => {
    assert.equal(response.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.probe, true);
    assert.equal(data.diagnostics.contentLength, 0);
    assert.equal(data.diagnostics.finishReason, 'length');
    assert.equal(JSON.stringify(data).includes(API_KEY), false);
    assert.equal(JSON.stringify(data).includes('test prompt must not be returned'), false);
  });
});

test('structured design requests disable reasoning and ask DeepSeek for valid JSON output', async () => {
  await withHandler(async (_url, options) => {
    const payload = JSON.parse(options.body);
    assert.equal(payload.model, 'deepseek-flash');
    assert.equal(payload.thinking.type, 'disabled');
    assert.deepEqual(payload.response_format, { type: 'json_object' });
    assert.equal(payload.max_tokens, 32768);
    return jsonResponse(200, {
      choices: [{ message: { content: JSON.stringify({ plans: [
        { format: 'douyin-cover-spec', version: 1, titleCandidates: ['A1', 'A2', 'A3'], pages: [{ layers: [{ type: 'text' }] }] },
        { format: 'douyin-cover-spec', version: 1, titleCandidates: ['B1', 'B2', 'B3'], pages: [{ layers: [{ type: 'text' }] }] },
        { format: 'douyin-cover-spec', version: 1, titleCandidates: ['C1', 'C2', 'C3'], pages: [{ layers: [{ type: 'text' }] }] }
      ] }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 80, total_tokens: 92 }
    });
  }, ({ response, data }) => {
    assert.equal(response.status, 200);
    assert.equal(data.truncated, false);
    assert.equal(JSON.parse(data.content).plans.length, 3);
  }, config, { probe: false, structuredOutput: true, maxTokens: 32768 });
});

test('normal generation rejects empty content and distinguishes output-budget exhaustion', async () => {
  await withHandler(async () => jsonResponse(200, {
    choices: [{ message: { content: '' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 8, completion_tokens: 16, total_tokens: 24 }
  }), ({ response, data }) => {
    assert.equal(response.status, 502);
    assert.equal(data.code, 'AI_EMPTY_RESPONSE');
    assert.match(data.reason, /输出预算耗尽/);
    assert.equal(data.diagnostics.finishReason, 'length');
    assert.equal(data.diagnostics.contentLength, 0);
  }, config, { probe: false });
});

test('upstream HTTP errors preserve the upstream status without exposing response body or key', async () => {
  await withHandler(async () => ({
    ok: false, status: 401,
    text: async () => JSON.stringify({ error: { message: 'sensitive upstream body ' + API_KEY } })
  }), ({ response, data }) => {
    assert.equal(response.status, 502);
    assert.equal(data.code, 'AI_UPSTREAM_ERROR');
    assert.equal(data.upstreamStatus, 401);
    assert.equal(data.diagnostics.upstreamStatus, 401);
    assert.match(data.reason, /HTTP 401/);
    assert.equal(JSON.stringify(data).includes(API_KEY), false);
    assert.equal(JSON.stringify(data).includes('sensitive upstream body'), false);
  });
});

test('probe rejects an unrecognizable successful upstream response with structural diagnostics', async () => {
  await withHandler(async () => jsonResponse(200, { unexpected: true }), ({ response, data }) => {
    assert.equal(response.status, 502);
    assert.equal(data.code, 'AI_INVALID_RESPONSE');
    assert.equal(data.diagnostics.choicesPresent, false);
  });
});

test('probe reports reasoning-only response metadata without returning reasoning text', async () => {
  await withHandler(async () => jsonResponse(200, {
    choices: [{ message: { content: '', reasoning_content: 'private reasoning text' }, finish_reason: 'stop' }]
  }), ({ response, data }) => {
    assert.equal(response.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.diagnostics.reasoningContentLength, 22);
    assert.equal(JSON.stringify(data).includes('private reasoning text'), false);
  });
});

test('normal generation returns usable message content and metadata', async () => {
  await withHandler(async () => jsonResponse(200, {
    choices: [{ message: { content: '{"ideas":[]}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
  }), ({ response, data }) => {
    assert.equal(response.status, 200);
    assert.equal(data.content, '{"ideas":[]}');
    assert.equal(data.finishReason, 'stop');
    assert.equal(data.diagnostics.contentLength, 12);
  }, config, { probe: false });
});

test('normal generation distinguishes reasoning-only output and never returns reasoning text', async () => {
  await withHandler(async () => jsonResponse(200, {
    choices: [{ message: { content: '', reasoning_content: 'private reasoning text' }, finish_reason: 'stop' }]
  }), ({ response, data }) => {
    assert.equal(response.status, 502);
    assert.equal(data.code, 'AI_EMPTY_RESPONSE');
    assert.match(data.reason, /只返回了推理内容/);
    assert.equal(data.diagnostics.reasoningContentLength, 22);
    assert.equal(JSON.stringify(data).includes('private reasoning text'), false);
  }, config, { probe: false });
});

test('probe rejects malformed JSON from an HTTP 200 response', async () => {
  await withHandler(async () => ({ ok: true, status: 200, text: async () => 'not-json' }), ({ response, data }) => {
    assert.equal(response.status, 502);
    assert.equal(data.code, 'AI_INVALID_RESPONSE');
    assert.equal(data.diagnostics.choicesPresent, false);
  });
});

test('upstream timeout is classified without exposing request or credential data', async () => {
  await withHandler(async () => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  }, ({ response, data }) => {
    assert.equal(response.status, 504);
    assert.equal(data.code, 'AI_TIMEOUT');
    assert.equal(JSON.stringify(data).includes(API_KEY), false);
    assert.equal(JSON.stringify(data).includes('test prompt must not be returned'), false);
  });
});

test('unconfigured secret store fails without attempting upstream request', async () => {
  await withHandler(async () => { throw new Error('upstream must not be called'); }, ({ response, data }) => {
    assert.equal(response.status, 409);
    assert.equal(data.code, 'AI_NOT_CONFIGURED');
  }, { configured: false });
});
