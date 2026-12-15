import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -eq 'Core') {
  Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
} else {
  Add-Type -AssemblyName System.Security
}
$inputText = [Console]::In.ReadToEnd()
$payload = [Convert]::FromBase64String($inputText.Trim())
$mode = $args[0]
if ($mode -eq 'protect') {
  $result = [System.Security.Cryptography.ProtectedData]::Protect(
    $payload, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
} elseif ($mode -eq 'unprotect') {
  $result = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $payload, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
} else {
  throw 'Unsupported DPAPI operation'
}
[Console]::Out.Write([Convert]::ToBase64String($result))
`;

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runDpapi(mode, input, options = {}) {
  const executable = options.executable || path.join(
    process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
  );
  const script = encodePowerShell(PS_SCRIPT.replace("$mode = $args[0]", "$mode = '" + mode + "'"));
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', script
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let size = 0;
    const killTimer = setTimeout(() => child.kill(), 15000);
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) child.kill();
      else stdout.push(chunk);
    });
    child.stderr.on('data', chunk => {
      if (Buffer.concat(stderr).length < 4096) stderr.push(chunk);
    });
    child.on('error', () => reject(new Error('Windows DPAPI 服务不可用')));
    child.on('close', code => {
      clearTimeout(killTimer);
      if (code !== 0) return reject(new Error('Windows DPAPI 加密操作失败'));
      const output = Buffer.concat(stdout).toString('utf8').trim();
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(output)) {
        return reject(new Error('Windows DPAPI 返回数据无效'));
      }
      resolve(Buffer.from(output, 'base64'));
    });
    child.stdin.end(Buffer.from(input).toString('base64'), 'utf8');
  });
}

export function createAiSecretStore(options = {}) {
  const filePath = options.filePath || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'DouyinCover', 'secrets', 'deepseek.dpapi.json'
  );
  const transform = options.transform || ((mode, data) => runDpapi(mode, data, options));
  // Serialize mutations so a clear requested after a save cannot be undone by a late rename.
  let mutationQueue = Promise.resolve();
  function serializeMutation(operation) {
    const result = mutationQueue.then(operation, operation);
    mutationQueue = result.catch(() => {});
    return result;
  }

  async function readRecord() {
    let record;
    try {
      record = JSON.parse(await readFile(filePath, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw new Error('本机 AI 密钥文件无法读取或格式损坏');
    }
    if (!record || record.version !== 1 || record.protection !== 'Windows-DPAPI-CurrentUser' ||
        typeof record.model !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(record.model) ||
        !Number.isInteger(record.maxOutputTokens) || record.maxOutputTokens < 1024 || record.maxOutputTokens > 131072 ||
        typeof record.ciphertext !== 'string' ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(record.ciphertext)) {
      throw new Error('本机 AI 密钥文件格式无效，未执行覆盖');
    }
    return record;
  }

  return Object.freeze({
    async status() {
      const record = await readRecord();
      return record ? {
        configured: true,
        model: record.model,
        maxOutputTokens: record.maxOutputTokens
      } : { configured: false, model: 'deepseek-flash', maxOutputTokens: 65536 };
    },
    // Read metadata and decrypt the key from one immutable file snapshot. A concurrent
    // rotation may proceed, but this request cannot mix the old model with the new key.
    async getCredentials() {
      const record = await readRecord();
      if (!record) return { configured: false, model: 'deepseek-flash', maxOutputTokens: 65536, apiKey: '' };
      try {
        const clear = await transform('unprotect', Buffer.from(record.ciphertext, 'base64'));
        const apiKey = clear.toString('utf8');
        if (!apiKey || apiKey.length > 512 || /[\r\n]/.test(apiKey)) throw new Error('invalid');
        return {
          configured: true,
          model: record.model,
          maxOutputTokens: record.maxOutputTokens,
          apiKey
        };
      } catch {
        throw new Error('无法使用当前 Windows 用户解密 AI 密钥；原文件已保留');
      }
    },
    async save(apiKey, model, maxOutputTokens) {
      return serializeMutation(async () => {
      const key = String(apiKey || '').trim();
      if (!key || key.length > 512 || /[\r\n]/.test(key)) throw new Error('API Key 格式无效');
      const cleanModel = String(model || 'deepseek-flash').trim();
      if (!/^[A-Za-z0-9._:-]{1,100}$/.test(cleanModel)) throw new Error('模型名称格式无效');
      const max = Math.max(1024, Math.min(131072, Math.floor(Number(maxOutputTokens) || 32768)));
      const ciphertext = await transform('protect', Buffer.from(key, 'utf8'));
      if (!Buffer.isBuffer(ciphertext) || ciphertext.length < 16) throw new Error('Windows DPAPI 加密结果无效');
      const record = JSON.stringify({
        version: 1,
        protection: 'Windows-DPAPI-CurrentUser',
        ciphertext: ciphertext.toString('base64'),
        model: cleanModel,
        maxOutputTokens: max
      });
      await mkdir(path.dirname(filePath), { recursive: true });
      const tempPath = filePath + '.' + randomBytes(8).toString('hex') + '.tmp';
      try {
        await writeFile(tempPath, record, { flag: 'wx', mode: 0o600 });
        await rename(tempPath, filePath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => {});
        throw new Error('本机密钥保存失败，原有配置未主动删除');
      }
      return { configured: true, model: cleanModel, maxOutputTokens: max };
      });
    },
    async updateSettings(model, maxOutputTokens) {
      return serializeMutation(async () => {
        const existing = await readRecord();
        if (!existing) throw new Error('尚未配置 API Key，无法单独更新模型设置');
        const cleanModel = String(model || existing.model).trim();
        if (!/^[A-Za-z0-9._:-]{1,100}$/.test(cleanModel)) throw new Error('模型名称格式无效');
        const max = Math.max(1024, Math.min(131072,
          Math.floor(Number(maxOutputTokens) || existing.maxOutputTokens)));
        const nextRecord = JSON.stringify({
          version: existing.version,
          protection: existing.protection,
          ciphertext: existing.ciphertext,
          model: cleanModel,
          maxOutputTokens: max
        });
        await mkdir(path.dirname(filePath), { recursive: true });
        const tempPath = filePath + '.' + randomBytes(8).toString('hex') + '.tmp';
        try {
          await writeFile(tempPath, nextRecord, { flag: 'wx', mode: 0o600 });
          await rename(tempPath, filePath);
        } catch {
          await rm(tempPath, { force: true }).catch(() => {});
          throw new Error('本机 AI 设置更新失败；原有密钥与配置已保留');
        }
        return { configured: true, model: cleanModel, maxOutputTokens: max };
      });
    },
    async getKey() {
      const record = await readRecord();
      if (!record) return '';
      try {
        const clear = await transform('unprotect', Buffer.from(record.ciphertext, 'base64'));
        const key = clear.toString('utf8');
        if (!key || key.length > 512 || /[\r\n]/.test(key)) throw new Error('invalid');
        return key;
      } catch {
        throw new Error('无法使用当前 Windows 用户解密 AI 密钥；原文件已保留');
      }
    },
    async clear() {
      return serializeMutation(async () => {
        await rm(filePath, { force: true });
        return { configured: false };
      });
    },
    filePath
  });
}
