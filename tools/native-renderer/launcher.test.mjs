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

test('one-click launcher reuses the cached Playwright Chromium executable', async () => {
  const launcherPath = fileURLToPath(new URL('./open-designer.ps1', import.meta.url));
  const source = await readFile(launcherPath, 'utf8');

  const probe = source.indexOf("node -p \"require('playwright').chromium.executablePath()\"");
  const install = source.indexOf('$npmCommand.Source exec -- playwright install chromium');
  assert.ok(probe >= 0, 'launcher must resolve the executable from the pinned local Playwright package');
  assert.ok(install > probe, 'Chromium install must happen only after the executable probe');
  assert.match(source, /Test-Path -LiteralPath \$chromiumExecutable -PathType Leaf/);
  assert.ok(source.includes("require('playwright-core/lib/server/registry/index').registry.findExecutable('chromium-headless-shell').executablePath()"), 'headless shell path must come from the pinned Playwright registry, not a guessed sibling path');
  assert.doesNotMatch(source, /Join-Path \(Split-Path -Parent \$chromiumExecutable\) 'headless_shell\.exe'/);
  assert.match(source, /已找到当前 Playwright 版本对应的 Chromium，跳过安装/);
  assert.match(source, /Chromium 安装命令已结束，但未找到可用浏览器文件/);
});
