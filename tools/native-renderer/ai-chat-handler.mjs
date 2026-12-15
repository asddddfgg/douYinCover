export async function handleAiChat(req, res, dependencies) {
  const { aiSecrets, send, cors, readJson, fetchImpl = fetch } = dependencies;
  let timer;
  let apiKey = '';
  let diagnostics = null;
  try {
    const body = await readJson(req, 2 * 1024 * 1024);
    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 4 ||
        body.messages.some(message => !message || !['system', 'user'].includes(message.role) ||
          typeof message.content !== 'string' || message.content.length > 300000)) {
      throw Object.assign(new Error('AI 请求内容格式无效或超出限制'), { status: 400 });
    }
    const config = await aiSecrets.getCredentials();
    if (!config.configured) throw Object.assign(new Error('尚未配置 DeepSeek API Key'), { status: 409 });
    apiKey = config.apiKey;
    const maxTokens = Math.max(1, Math.min(config.maxOutputTokens,
      Math.floor(Number(body.maxTokens) || config.maxOutputTokens)));
    const temperature = Number.isFinite(Number(body.temperature))
      ? Math.max(0, Math.min(2, Number(body.temperature))) : 0.35;
    const controller = new AbortController();
    const timeoutMs = Math.max(10000, Math.min(300000, Number(body.timeoutMs) || 300000));
    timer = setTimeout(() => controller.abort(), timeoutMs);
    const upstreamPayload = {
      model: config.model,
      messages: body.messages,
      temperature,
      max_tokens: maxTokens,
      stream: false
    };
    if (body.structuredOutput === true && body.probe !== true) {
      upstreamPayload.thinking = { type: 'disabled' };
      upstreamPayload.response_format = { type: 'json_object' };
    }
    const upstream = await fetchImpl('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      },
      body: JSON.stringify(upstreamPayload)
    });
    const raw = await upstream.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch {}
    if (!upstream.ok) {
      const reason = upstream.status === 401 ? 'DeepSeek 拒绝了 API Key（HTTP 401）' :
        upstream.status === 402 ? 'DeepSeek 账户余额不足或账户受限（HTTP 402）' :
        upstream.status === 403 ? 'DeepSeek 拒绝访问该模型或服务（HTTP 403）' :
        upstream.status === 404 ? 'DeepSeek 模型或接口不存在（HTTP 404）' :
        upstream.status === 429 ? 'DeepSeek 请求频率或额度受限（HTTP 429）' :
        'DeepSeek 上游请求失败（HTTP ' + upstream.status + '）';
      send(res, 502, {
        code: 'AI_UPSTREAM_ERROR',
        upstreamStatus: upstream.status,
        diagnostics: { upstreamStatus: upstream.status, model: config.model, requestedMaxTokens: maxTokens, responseJson: !!data },
        reason
      }, cors(req));
      return;
    }
    const choices = data && Array.isArray(data.choices) ? data.choices : null;
    const choice = choices && choices[0] || {};
    const message = choice.message && typeof choice.message === 'object' ? choice.message : null;
    let content = message && message.content != null ? message.content : '';
    if (Array.isArray(content)) {
      content = content.map(part => part && typeof part.text === 'string' ? part.text : '').join('');
    }
    content = typeof content === 'string' ? content : '';
    const reasoningContent = message && typeof message.reasoning_content === 'string'
      ? message.reasoning_content : '';
    diagnostics = {
      upstreamStatus: upstream.status,
      model: config.model,
      requestedMaxTokens: maxTokens,
      finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : '',
      choicesPresent: !!(choices && choices.length),
      messagePresent: !!message,
      contentLength: content.length,
      reasoningContentLength: reasoningContent.length,
      usage: data && data.usage && {
        promptTokens: Number(data.usage.prompt_tokens) || 0,
        completionTokens: Number(data.usage.completion_tokens) || 0,
        totalTokens: Number(data.usage.total_tokens) || 0
      }
    };
    if (body.probe === true) {
      if (!data || typeof data !== 'object' || !choices || !choices.length || !message) {
        send(res, 502, {
          code: 'AI_INVALID_RESPONSE',
          reason: 'DeepSeek 已响应，但返回的数据结构无法识别',
          diagnostics
        }, cors(req));
        return;
      }
      send(res, 200, {
        ok: true,
        probe: true,
        model: config.model,
        finishReason: diagnostics.finishReason,
        usage: diagnostics.usage,
        diagnostics
      }, cors(req));
      return;
    }
    if (!content) {
      send(res, 502, {
        code: 'AI_EMPTY_RESPONSE',
        reason: reasoningContent
          ? 'DeepSeek 只返回了推理内容，没有返回可用于生成的正文'
          : (diagnostics.finishReason === 'length'
            ? 'DeepSeek 输出预算耗尽，未返回正文'
            : 'DeepSeek 请求成功，但没有返回可用正文'),
        diagnostics
      }, cors(req));
      return;
    }
    send(res, 200, {
      content,
      usage: diagnostics.usage,
      model: config.model,
      finishReason: diagnostics.finishReason,
      truncated: diagnostics.finishReason === 'length',
      diagnostics
    }, cors(req));
  } catch (error) {
    const timeout = error && error.name === 'AbortError';
    send(res, error.status || (timeout ? 504 : 502), {
      code: timeout ? 'AI_TIMEOUT' : (error.status === 409 ? 'AI_NOT_CONFIGURED' : (error.status ? 'AI_REQUEST_INVALID' : 'AI_REQUEST_FAILED')),
      reason: timeout ? 'DeepSeek 请求超时，请稍后重试' : (apiKey
        ? String(error.message || 'AI 请求失败').split(apiKey).join('[redacted]')
        : String(error.message || 'AI 请求失败')),
      ...(diagnostics ? { diagnostics } : {})
    }, cors(req));
  } finally {
    if (timer) clearTimeout(timer);
  }
}
