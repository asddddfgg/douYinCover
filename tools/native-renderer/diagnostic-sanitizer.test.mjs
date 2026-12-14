import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeDiagnostic } from './diagnostic-sanitizer.mjs';

test('diagnostic sanitizer redacts a known API key wherever it appears', () => {
  const key = 'sk-test-secret-value-123';
  const result = sanitizeDiagnostic(`request failed: ${key}; Authorization: Bearer ${key}`, [key]);
  assert.equal(result.includes(key), false);
  assert.equal(result.includes('[redacted]'), true);
});

test('diagnostic sanitizer retains safe context and redacts data and blob URLs', () => {
  const result = sanitizeDiagnostic('加载失败 data:image/png;base64,AAAA blob:https://local/id');
  assert.match(result, /加载失败/);
  assert.doesNotMatch(result, /AAAA|https:\/\/local\/id/);
});

test('diagnostic sanitizer tolerates missing secrets and bounds output', () => {
  assert.equal(sanitizeDiagnostic('safe message'), 'safe message');
  assert.equal(sanitizeDiagnostic('x'.repeat(2500)).length, 2000);
});
