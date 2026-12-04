import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { preview } from 'astro';
import { chromium } from 'playwright';

// Run after npm run build to exercise the CSS and HTML shipped to readers.
let site, browser;
before(async () => {
  site = await preview({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' });
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
});
after(async () => {
  await browser?.close();
  await site?.stop();
});

async function visit(t, path, options = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', ...options });
  t.after(() => page.close());
  await page.route(/^https:\/\//, route => route.abort());
  await page.goto(`http://127.0.0.1:${site.server.address().port}${path}`);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

test('文章两侧独立开合，正文不重排，当前文章只改变字色', async (t) => {
  const page = await visit(t, '/system-design/cache/');
  const article = page.locator('.sl-markdown-content');
  const nav = page.locator('.article-panel-nav');
  const outline = page.locator('.article-panel-outline');
  const initial = await article.boundingBox();
  const outlineBox = await outline.boundingBox();
  assert.ok(initial.width >= 1000);
  assert.ok(outlineBox.width >= 230);
  assert.ok(outlineBox.x - initial.x - initial.width >= 15);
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

test('桌面悬停临时展开目录，点击和键盘仍可独立开合', async (t) => {
  const page = await visit(t, '/middleware/');
  const nav = page.locator('.article-panel-nav');
  const summary = nav.locator(':scope > summary');
  const selected = nav.getByRole('link', { name: '中间件选型总览' });
  const article = page.locator('.sl-markdown-content');
  const original = await article.boundingBox();

  await summary.hover();
  await selected.waitFor();
  await selected.hover();
  assert.equal(await selected.evaluate(link => getComputedStyle(link).fontSize), '16px');
  assert.equal(await selected.evaluate(link => getComputedStyle(link).backgroundColor), 'rgba(0, 0, 0, 0)');
  assert.deepEqual(await article.boundingBox(), original);
  await page.mouse.move(750, 450);
  await selected.waitFor({ state: 'hidden' });

  await summary.click();
  await page.mouse.move(750, 450);
  assert.ok(await selected.isVisible());
  await summary.press('Escape');
  await selected.waitFor({ state: 'hidden' });
  await summary.press('Enter');
  await selected.waitFor();
});

test('触屏轻点双箭头可以打开和收起目录', async (t) => {
  const page = await visit(t, '/middleware/', { hasTouch: true, isMobile: true, viewport: { width: 1024, height: 768 } });
  const summary = page.locator('.article-panel-nav > summary');
  const selected = page.locator('.article-panel-nav a[aria-current="page"]');
  await summary.tap();
  await selected.waitFor();
  await summary.tap();
  await selected.waitFor({ state: 'hidden' });
});

test('自定义文章的章节目录使用相同的桌面宽度，所有目录链接可跳转', async (t) => {
  const cases = [
    ['/ai-workflow/', '.article-panel-outline'],
    ['/ai-news/2026-11-23-weekly/', '.toc-rail'],
    ['/companies/harvey/', '.co-outline'],
  ];
  for (const [path, selector] of cases) {
    const page = await visit(t, path);
    const outline = page.locator(selector);
    await outline.evaluate(element => {
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
      }
    });
    assert.equal((await outline.boundingBox()).width, 240, path);
    const anchors = outline.locator('a[href^="#"]');
    assert.ok(await anchors.count() > 1, path);
    assert.ok(await anchors.evaluateAll(links =>
      links.every(link => document.getElementById(decodeURIComponent(link.hash.slice(1))))
    ), path);
  }
});
