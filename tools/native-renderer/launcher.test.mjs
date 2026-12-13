import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

test('Windows launcher passes the file URL fragment directly to Chromium', async () => {
  const launcherPath = fileURLToPath(new URL('./open-designer.ps1', import.meta.url));
  const source = await readFile(launcherPath, 'utf8');

  assert.match(source, /Google\\Chrome\\Application\\chrome\.exe/);
  assert.match(source, /Microsoft\\Edge\\Application\\msedge\.exe/);
  assert.match(source, /\$browserStart\.FileName\s*=\s*\$browserPath/);
  assert.match(source, /\$browserStart\.Arguments\s*=\s*'--new-window "\s*'\s*\+\s*\$launchUrl\s*\+\s*'"/);
  assert.match(source, /\[System\.Diagnostics\.Process\]::Start\(\$browserStart\)/);
  assert.doesNotMatch(source, /Start-Process\s+-FilePath\s+\$launchUrl/);
  assert.match(source, /\$launchUrl\s*=\s*\$fileUrl\s*\+\s*'#'\s*\+\s*\$ready\.clientQuery\.TrimStart\('\?'\)/);
});
