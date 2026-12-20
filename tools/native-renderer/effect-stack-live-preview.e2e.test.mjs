import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('Chromium removes stale effect declarations while preserving unrelated inline edits', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const editorPath = fileURLToPath(new URL('../../index.html', import.meta.url));
    await page.goto(pathToFileURL(editorPath).href, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.EffectStack && window.Utils && window.Utils.dom, null, { timeout: 30000 });

    const result = await page.evaluate(() => {
      const originalRender = window.renderEffectCss;
      const originalIsBox = window.isEffectBgBox;
      const element = document.createElement('div');
      element.style.setProperty('color', 'blue', 'important');
      element.style.backgroundColor = 'transparent';
      element.style.padding = '0px';
      element.style.borderRadius = '0px';
      element.style.display = 'inline';
      element.style.textAlign = 'left';
      document.body.appendChild(element);

      try {
        window.renderEffectCss = id => ({
          'box-old': 'background: red; padding: 12px; border-radius: 8px; color: white;',
          glow: 'text-shadow: 0 0 6px cyan;'
        }[id] || '');
        window.isEffectBgBox = id => id === 'box-old';

        window.EffectStack.applyToElement(element, { effectClasses: ['box-old'], align: 'center' });
        const first = {
          backgroundColor: element.style.getPropertyValue('background-color'),
          padding: element.style.getPropertyValue('padding'),
          radius: element.style.getPropertyValue('border-radius'),
          color: element.style.getPropertyValue('color'),
          display: element.style.display,
          align: element.style.textAlign
        };

        window.EffectStack.applyToElement(element, { effectClasses: ['glow'], align: 'right' });
        const second = {
          background: element.style.getPropertyValue('background'),
          backgroundColor: element.style.getPropertyValue('background-color'),
          padding: element.style.getPropertyValue('padding'),
          radius: element.style.getPropertyValue('border-radius'),
          color: element.style.getPropertyValue('color'),
          colorPriority: element.style.getPropertyPriority('color'),
          display: element.style.display,
          align: element.style.textAlign,
          textShadow: element.style.getPropertyValue('text-shadow')
        };

        element.style.setProperty('color', 'purple');
        window.EffectStack.applyToElement(element, { effectClasses: [], align: 'left' });
        const third = {
          color: element.style.getPropertyValue('color'),
          textShadow: element.style.getPropertyValue('text-shadow')
        };
        return { first, second, third };
      } finally {
        window.renderEffectCss = originalRender;
        window.isEffectBgBox = originalIsBox;
        element.remove();
      }
    });

    assert.equal(result.first.backgroundColor, 'red');
    assert.equal(result.first.padding, '12px');
    assert.equal(result.first.radius, '8px');
    assert.equal(result.first.color, 'white');
    assert.equal(result.first.display, 'block');
    assert.equal(result.first.align, 'center');

    assert.equal(result.second.background, '');
    assert.equal(result.second.backgroundColor, 'transparent');
    assert.equal(result.second.padding, '0px');
    assert.equal(result.second.radius, '0px');
    assert.equal(result.second.color, 'blue');
    assert.equal(result.second.colorPriority, 'important');
    assert.equal(result.second.display, 'inline');
    assert.equal(result.second.align, 'left');
    assert.ok(result.second.textShadow.includes('cyan'));

    assert.equal(result.third.color, 'purple', 'an external inline edit must not be overwritten');
    assert.equal(result.third.textShadow, '', 'removing the final effect must clear its old CSS');
    await page.close();
  } finally {
    await browser.close();
  }
});
