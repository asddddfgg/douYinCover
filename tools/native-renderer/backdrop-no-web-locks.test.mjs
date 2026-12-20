import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('backdrop writes fail closed without Web Locks when a restore journal is pending', { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'backdrop-no-web-locks-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>backdrop no Web Locks</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/db.js') });
    const blocked = await page.evaluate(async () => {
      const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
      Object.defineProperty(navigator, 'locks', {configurable:true, value:undefined});
      localStorage.setItem('douyin_local_backup_center_pending_restore_v1',
        JSON.stringify({version:1,category:'backdrops',phase:'applying'}));
      const results = await Promise.allSettled([
        BackdropDB.addBackdrop('must-not-write', 'data:image/png;base64,AA=='),
        CustomBackdropStyleDB.put({id:'bcs-must-not-write',name:'must not write',css:'color:red;'})
      ]);
      if (original) Object.defineProperty(navigator, 'locks', original);
      else delete navigator.locks;
      return results.every(item => item.status === 'rejected');
    });
    assert.equal(blocked, true, 'missing Web Locks must not bypass an existing pending restore journal');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
