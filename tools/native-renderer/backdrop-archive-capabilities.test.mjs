import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('file:// Chromium exposes the primitives required by the phase 0 streaming archive', { timeout: 30000 }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'backdrop-archive-capabilities-'));
  const htmlPath = path.join(tempRoot, 'capabilities.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(htmlPath, '<!doctype html><meta charset="utf-8"><title>API probe</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlPath).href);
    const capabilities = await page.evaluate(() => ({
      protocol: location.protocol,
      isSecureContext,
      indexedDB: typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function',
      webCryptoDigest: typeof crypto !== 'undefined' && !!crypto.subtle && typeof crypto.subtle.digest === 'function',
      blobStream: typeof Blob !== 'undefined' && typeof Blob.prototype.stream === 'function',
      fileStream: typeof File !== 'undefined' && typeof File.prototype.stream === 'function',
      readableStream: typeof ReadableStream === 'function',
      showSaveFilePicker: typeof window.showSaveFilePicker === 'function',
      showOpenFilePicker: typeof window.showOpenFilePicker === 'function',
      writableFileStream: typeof FileSystemWritableFileStream === 'function'
    }));
    assert.equal(capabilities.protocol, 'file:');
    assert.equal(capabilities.isSecureContext, true, JSON.stringify(capabilities));
    assert.equal(capabilities.indexedDB, true, JSON.stringify(capabilities));
    assert.equal(capabilities.webCryptoDigest, true, JSON.stringify(capabilities));
    assert.equal(capabilities.blobStream, true, JSON.stringify(capabilities));
    assert.equal(capabilities.fileStream, true, JSON.stringify(capabilities));
    assert.equal(capabilities.readableStream, true, JSON.stringify(capabilities));
    assert.equal(capabilities.showSaveFilePicker, true, JSON.stringify(capabilities));
    assert.equal(capabilities.showOpenFilePicker, true, JSON.stringify(capabilities));
    assert.equal(capabilities.writableFileStream, true, JSON.stringify(capabilities));
  } finally {
    await browser.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
