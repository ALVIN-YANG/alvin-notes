import assert from 'node:assert/strict';
import test from 'node:test';
import { preview } from 'astro';
import { chromium } from 'playwright';

// Run after npm run build to exercise the CSS and HTML shipped to readers.
test('文章两侧独立开合，正文不重排，当前文章只改变字色', async (t) => {
  const site = await preview({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' });
  t.after(() => site.stop());
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await page.route(/^https:\/\//, route => route.abort());
  await page.goto(`http://127.0.0.1:${site.server.address().port}/system-design/cache/`);
  await page.evaluate(() => document.fonts.ready);

  const article = page.locator('.sl-markdown-content');
  const nav = page.locator('.article-panel-nav');
  const outline = page.locator('.article-panel-outline');
  const initial = await article.boundingBox();
  const outlineBox = await outline.boundingBox();
  assert.ok(initial.width > 900);
  assert.ok(outlineBox.x > initial.x + initial.width);
  assert.equal(await nav.evaluate(panel => panel.open), false);
  assert.equal(await outline.evaluate(panel => panel.open), true);

  await nav.locator(':scope > summary').click();
  const overlay = await nav.boundingBox();
  assert.ok(overlay.x + overlay.width > initial.x);
  assert.deepEqual(await article.boundingBox(), initial);
  const current = nav.locator('a[aria-current="page"]');
  const appearance = link => link.evaluate(element => {
    const { backgroundColor, color, fontWeight } = getComputedStyle(element);
    return { backgroundColor, color, fontWeight };
  });
  const selected = await appearance(current);
  const other = await appearance(nav.locator('a:not([aria-current])').first());
  assert.equal(selected.backgroundColor, 'rgba(0, 0, 0, 0)');
  assert.equal(selected.backgroundColor, other.backgroundColor);
  assert.equal(selected.fontWeight, other.fontWeight);
  assert.notEqual(selected.color, other.color);

  await outline.locator(':scope > summary').click();
  assert.equal(await nav.evaluate(panel => panel.open), true);
  assert.equal(await outline.evaluate(panel => panel.open), false);
  assert.deepEqual(await article.boundingBox(), initial);
});
