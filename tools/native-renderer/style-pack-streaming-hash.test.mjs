import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

async function withPage(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'style-pack-streaming-hash-'));
  const html = path.join(root, 'fixture.html');
  const browser = await chromium.launch({ headless: true });
  try {
    await writeFile(html, '<!doctype html><meta charset="utf-8"><title>streaming hash</title>');
    const page = await browser.newPage();
    await page.goto(pathToFileURL(html).href);
    await page.addScriptTag({ path: path.resolve(process.cwd(), '../../js/style-pack-streaming-hash.js') });
    await run(page);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('incremental SHA-256 matches the standard abc test vector', async () => {
  await withPage(async page => {
    const digest = await page.evaluate(() => {
      const bytes = new TextEncoder().encode('abc');
      return StylePackStreamingHash.createSha256().update(bytes).digestHex();
    });
    assert.equal(digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

test('incremental SHA-256 is stable when UTF-8 bytes are split across arbitrary chunks', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const bytes = new TextEncoder().encode('边界😀跨块字符与尾部');
      const expected = await crypto.subtle.digest('SHA-256', bytes);
      const incremental = StylePackStreamingHash.createSha256();
      for (let offset = 0; offset < bytes.length; offset += 3) {
        incremental.update(bytes.subarray(offset, Math.min(bytes.length, offset + 3)));
      }
      return {
        actual: incremental.digestHex(),
        expected: Array.from(new Uint8Array(expected), byte => byte.toString(16).padStart(2, '0')).join('')
      };
    });
    assert.equal(result.actual, result.expected);
  });
});

test('canonical record hashing sorts object keys and preserves array order', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const hash = StylePackStreamingHash.hashRecord;
      return {
        first: await hash({ z: 2, a: { y: 4, x: 3 }, list: [1, 2] }),
        reordered: await hash({ list: [1, 2], a: { x: 3, y: 4 }, z: 2 }),
        changedArray: await hash({ z: 2, a: { y: 4, x: 3 }, list: [2, 1] })
      };
    });
    assert.equal(result.first, result.reordered);
    assert.notEqual(result.first, result.changedArray);
  });
});

test('canonical string hashing preserves Unicode across chunk boundaries and escapes lone surrogates', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const value = 'x'.repeat(4095) + '😀' + '\uD800' + '结尾';
      const expectedBytes = new TextEncoder().encode(JSON.stringify(value));
      const expected = await crypto.subtle.digest('SHA-256', expectedBytes);
      return {
        actual: await StylePackStreamingHash.hashRecord(value),
        expected: Array.from(new Uint8Array(expected), byte => byte.toString(16).padStart(2, '0')).join('')
      };
    });
    assert.equal(result.actual, result.expected);
  });
});

test('large synthetic image data is hashed in bounded chunks and a one-byte change changes the digest', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const payload = 'data:image/png;base64,' + 'A'.repeat(3 * 1024 * 1024);
      const changed = payload.slice(0, -1) + 'B';
      return {
        first: await StylePackStreamingHash.hashRecord({ dataUrl: payload }),
        repeated: await StylePackStreamingHash.hashRecord({ dataUrl: payload }),
        changed: await StylePackStreamingHash.hashRecord({ dataUrl: changed })
      };
    });
    assert.equal(result.first, result.repeated);
    assert.notEqual(result.first, result.changed);
  });
});

test('unsupported values, cycles, accessors, excessive depth and byte limits fail closed', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const capture = async fn => {
        try { await fn(); return ''; }
        catch (error) { return error.message; }
      };
      const cyclic = {}; cyclic.self = cyclic;
      const accessor = {};
      Object.defineProperty(accessor, 'secret', { enumerable: true, get() { return 'x'; } });
      const arrayAccessor = [];
      Object.defineProperty(arrayAccessor, '0', { enumerable: true, get() { return 'x'; } });
      arrayAccessor.length = 1;
      return {
        undefinedValue: await capture(() => StylePackStreamingHash.hashRecord({ value: undefined })),
        cycle: await capture(() => StylePackStreamingHash.hashRecord(cyclic)),
        accessor: await capture(() => StylePackStreamingHash.hashRecord(accessor)),
        arrayAccessor: await capture(() => StylePackStreamingHash.hashRecord(arrayAccessor)),
        date: await capture(() => StylePackStreamingHash.hashRecord(new Date(0))),
        depth: await capture(() => StylePackStreamingHash.hashRecord({ a: { b: 1 } }, { maxDepth: 1 })),
        bytes: await capture(() => StylePackStreamingHash.hashRecord('123456789', { maxBytes: 4 }))
      };
    });
    assert.match(result.undefinedValue, /不支持的值类型/);
    assert.match(result.cycle, /循环引用/);
    assert.match(result.accessor, /getter\/setter/);
    assert.match(result.arrayAccessor, /getter\/setter/);
    assert.match(result.date, /普通对象/);
    assert.match(result.depth, /嵌套深度/);
    assert.match(result.bytes, /字节上限/);
  });
});


test('synchronous canonical digest matches the async API for atomic IndexedDB transaction checks', async () => {
  await withPage(async page => {
    const result = await page.evaluate(async () => {
      const record = {
        id: 'atomic-check',
        dataUrl: 'data:image/png;base64,' + 'A'.repeat(128 * 1024),
        nested: { z: 2, a: ['中文', '😀'] }
      };
      return {
        sync: StylePackStreamingHash.hashRecordSync(record),
        async: await StylePackStreamingHash.hashRecord(record)
      };
    });
    assert.equal(result.sync, result.async);
  });
});
