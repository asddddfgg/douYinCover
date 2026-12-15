import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAiSecretStore } from './ai-secret-store.mjs';

test('settings-only update preserves DPAPI ciphertext without decrypting or replacing the key', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const calls = [];
  const store = createAiSecretStore({
    filePath,
    transform: async (mode, data) => {
      calls.push(mode);
      return mode === 'protect'
        ? Buffer.concat([Buffer.from('encrypted:'), data])
        : data.subarray(Buffer.byteLength('encrypted:'));
    }
  });
  try {
    await store.save('preserve-this-key', 'deepseek-flash', 32768);
    const before = JSON.parse(await readFile(filePath, 'utf8'));
    const updated = await store.updateSettings('deepseek-flash', 65536);
    const after = JSON.parse(await readFile(filePath, 'utf8'));
    assert.equal(updated.maxOutputTokens, 65536);
    assert.equal(after.maxOutputTokens, 65536);
    assert.equal(after.ciphertext, before.ciphertext);
    assert.deepEqual(calls, ['protect']);
    assert.equal(await store.getKey(), 'preserve-this-key');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('settings-only update refuses to create a credential record when none exists', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const store = createAiSecretStore({ filePath, transform: async (_mode, data) => data });
  try {
    await assert.rejects(store.updateSettings('deepseek-flash', 65536), /尚未配置 API Key/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AI secret store encrypts before writing and never exposes the key in status', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const calls = [];
  const store = createAiSecretStore({
    filePath,
    transform: async (mode, data) => {
      calls.push(mode);
      return mode === 'protect'
        ? Buffer.concat([Buffer.from('encrypted:'), data])
        : data.subarray(Buffer.byteLength('encrypted:'))
    }
  });
  try {
    const saved = await store.save('test-secret-not-for-browser', 'deepseek-flash', 8192);
    assert.equal(saved.configured, true);
    assert.equal(await store.getKey(), 'test-secret-not-for-browser');
    const status = await store.status();
    assert.deepEqual(status, { configured: true, model: 'deepseek-flash', maxOutputTokens: 8192 });
    assert.equal(JSON.stringify(status).includes('test-secret-not-for-browser'), false);
    const disk = await readFile(filePath, 'utf8');
    assert.equal(disk.includes('test-secret-not-for-browser'), false);
    assert.deepEqual(calls, ['protect', 'unprotect']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('credential reads keep model metadata and decrypted key from the same record during rotation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const prefix = Buffer.from('encrypted:');
  let releaseDecrypt;
  let signalDecrypt;
  const decryptStarted = new Promise(resolve => { signalDecrypt = resolve; });
  const decryptGate = new Promise(resolve => { releaseDecrypt = resolve; });
  const store = createAiSecretStore({
    filePath,
    transform: async (mode, data) => {
      if (mode === 'protect') return Buffer.concat([prefix, data]);
      signalDecrypt();
      await decryptGate;
      return data.subarray(prefix.length);
    }
  });
  try {
    await store.save('old-key-value', 'deepseek-chat', 4096);
    const reading = store.getCredentials();
    await decryptStarted;
    await store.save('new-key-value', 'deepseek-flash', 8192);
    releaseDecrypt();
    const credentials = await reading;
    assert.deepEqual({
      configured: credentials.configured,
      model: credentials.model,
      maxOutputTokens: credentials.maxOutputTokens,
      apiKey: credentials.apiKey
    }, {
      configured: true,
      model: 'deepseek-chat',
      maxOutputTokens: 4096,
      apiKey: 'old-key-value'
    });
    assert.equal((await store.getCredentials()).apiKey, 'new-key-value');
  } finally {
    releaseDecrypt?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test('invalid replacement key does not overwrite the existing encrypted record', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const store = createAiSecretStore({ filePath, transform: async (mode, data) => mode === 'protect'
      ? Buffer.concat([Buffer.from('x'.repeat(20)), data])
      : data.subarray(20) });
  try {
    await store.save('preserved-secret', 'deepseek-chat', 4096);
    const before = await readFile(filePath, 'utf8');
    await assert.rejects(store.save('', 'deepseek-flash', 8192), /不能为空|格式无效/);
    assert.equal(await readFile(filePath, 'utf8'), before);
    assert.equal(await store.getKey(), 'preserved-secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('valid key rotation atomically replaces the encrypted record', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const prefix = Buffer.from('encrypted:');
  const store = createAiSecretStore({
    filePath,
    transform: async (mode, data) => mode === 'protect'
      ? Buffer.concat([prefix, data])
      : data.subarray(prefix.length)
  });
  try {
    await store.save('old-secret-value', 'deepseek-chat', 4096);
    const oldRecord = await readFile(filePath, 'utf8');
    await store.save('new-secret-value', 'deepseek-flash', 8192);
    const newRecord = await readFile(filePath, 'utf8');
    assert.notEqual(newRecord, oldRecord);
    assert.equal(newRecord.includes('old-secret-value'), false);
    assert.equal(newRecord.includes('new-secret-value'), false);
    assert.equal(await store.getKey(), 'new-secret-value');
    assert.deepEqual(await store.status(), {
      configured: true, model: 'deepseek-flash', maxOutputTokens: 8192
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed encryption preserves the previous encrypted key', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  let failProtect = false;
  const store = createAiSecretStore({
    filePath,
    transform: async (mode, data) => {
      if (mode === 'protect' && failProtect) throw new Error('simulated DPAPI failure');
      return mode === 'protect' ? Buffer.concat([Buffer.from('encrypted:'), data]) : data.subarray(10);
    }
  });
  try {
    await store.save('existing-secret-value', 'deepseek-chat', 4096);
    const before = await readFile(filePath, 'utf8');
    failProtect = true;
    await assert.rejects(store.save('replacement-secret-value', 'deepseek-flash', 8192), /simulated DPAPI failure/);
    assert.equal(await readFile(filePath, 'utf8'), before);
    assert.equal(await store.getKey(), 'existing-secret-value');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('clear removes only the dedicated key record and leaves sibling files intact', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const siblingPath = path.join(dir, 'user-data.txt');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(siblingPath, 'keep this file');
  const store = createAiSecretStore({
    filePath,
    transform: async (mode, data) => mode === 'protect'
      ? Buffer.concat([Buffer.from('encrypted:'), data])
      : data.subarray(10)
  });
  try {
    await store.save('secret-to-clear', 'deepseek-flash', 4096);
    await store.clear();
    assert.deepEqual(await store.status(), {
      configured: false, model: 'deepseek-flash', maxOutputTokens: 32768
    });
    assert.equal(await readFile(siblingPath, 'utf8'), 'keep this file');
    await assert.rejects(readFile(filePath, 'utf8'), error => error.code === 'ENOENT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('clear requested during encryption wins after the in-flight save completes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  let signalStarted;
  let releaseTransform;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const gate = new Promise(resolve => { releaseTransform = resolve; });
  const store = createAiSecretStore({
    filePath,
    transform: async (mode, data) => {
      if (mode === 'protect') {
        signalStarted();
        await gate;
        return Buffer.concat([Buffer.from('encrypted:'), data]);
      }
      return data.subarray(10);
    }
  });
  try {
    const saving = store.save('race-test-secret', 'deepseek-flash', 4096);
    await started;
    const clearing = store.clear();
    releaseTransform();
    await Promise.all([saving, clearing]);
    assert.deepEqual(await store.status(), {
      configured: false, model: 'deepseek-flash', maxOutputTokens: 32768
    });
    await assert.rejects(readFile(filePath, 'utf8'), error => error.code === 'ENOENT');
  } finally {
    releaseTransform?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test('corrupt encrypted record fails closed without silently replacing it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(filePath, '{"version":99,"ciphertext":"bad"}');
  const store = createAiSecretStore({ filePath, transform: async (_mode, data) => data });
  try {
    await assert.rejects(store.status(), /格式无效/);
    assert.equal((await readFile(filePath, 'utf8')).includes('"version":99'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tampered metadata is rejected before it can select an upstream model', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-secret-'));
  const filePath = path.join(dir, 'deepseek.dpapi.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(filePath, JSON.stringify({
    version: 1, protection: 'Windows-DPAPI-CurrentUser', ciphertext: 'YWJjZA==',
    model: 'https://attacker.invalid', maxOutputTokens: 4096
  }));
  const store = createAiSecretStore({ filePath, transform: async (_mode, data) => data });
  try {
    await assert.rejects(store.status(), /格式无效/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Windows DPAPI CurrentUser encrypt/decrypt round trip', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'douyin-ai-dpapi-live-'));
  const filePath = path.join(dir, 'temporary-secret.dpapi.json');
  const store = createAiSecretStore({ filePath });
  try {
    await store.save('temporary-dpapi-old-test-key', 'deepseek-chat', 4096);
    const oldDisk = await readFile(filePath, 'utf8');
    await store.save('temporary-dpapi-new-test-key', 'deepseek-flash', 8192);
    assert.equal((await store.status()).configured, true);
    assert.equal(await store.getKey(), 'temporary-dpapi-new-test-key');
    assert.deepEqual(await store.status(), {
      configured: true, model: 'deepseek-flash', maxOutputTokens: 8192
    });
    const disk = await readFile(filePath, 'utf8');
    assert.notEqual(disk, oldDisk);
    assert.equal(disk.includes('temporary-dpapi-old-test-key'), false);
    assert.equal(disk.includes('temporary-dpapi-new-test-key'), false);
  } finally {
    await store.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
