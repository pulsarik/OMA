import { expect, test } from '@playwright/test';

const slugs = ['rules', 'starting-hands', 'omaha-vs-holdem', 'how-to-play', 'hand-replay', 'statistics', 'poker-hints'];
const origin = 'https://omahahilopoker.com';
const previewPath = '/images/omaha-hi-lo-game.jpg';

for (const javaScriptEnabled of [false, true]) {
  test(`homepage PLO8 format and Rules card work without a table image with JavaScript ${javaScriptEnabled}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({ javaScriptEnabled });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('http://localhost:4000/');
      if (javaScriptEnabled) await expect(page.getByRole('button', { name: 'Play with bots' })).toBeVisible();
      await expect(page).toHaveTitle(/PLO8.*Omaha Hi-Lo/);
      await expect(page.getByRole('heading', { level: 1 })).toContainText('PLO8');
      await expect(page.locator('.welcome-intro-card')).toContainText('Pot-Limit Omaha Hi-Lo 8-or-better');
      await expect(page.locator('.welcome-difference')).toContainText('up to three raises per street');
      for (const selector of ['meta[name="description"]', 'meta[property="og:title"]', 'meta[property="og:description"]']) {
        await expect(page.locator(selector)).toHaveAttribute('content', /PLO8/);
      }
      const schema = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent())!);
      expect(schema['@graph'].find((item: { '@type': string }) => item['@type'] === 'WebPage')).toMatchObject({
        name: expect.stringContaining('PLO8'), description: expect.stringContaining('Pot-Limit Omaha Hi-Lo 8-or-better'),
      });
      await expect(page.locator(`img[src="${previewPath}"]`)).toHaveCount(0);
      const rulesCard = page.locator('.welcome-choice-card').filter({ has: page.getByText('Hand rankings & rules', { exact: true }) });
      await expect(rulesCard).toBeVisible();
      await expect(rulesCard).toHaveAttribute('href', '/rules');
      await expect(page.locator('.welcome-choice-card')).toHaveCount(6);
      await expect(page.getByRole('heading', { name: 'Play', exact: true, level: 2 })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Learn', exact: true, level: 2 })).toBeVisible();
      await expect(page.locator('.welcome-choice-group--play .welcome-choice-card')).toHaveCount(3);
      await expect(page.locator('.welcome-choice-group--learn .welcome-choice-card')).toHaveCount(3);
      for (const [selector, content] of [
        ['meta[property="og:image"]', origin + previewPath],
        ['meta[property="og:image:width"]', '1200'],
        ['meta[property="og:image:height"]', '630'],
        ['meta[name="twitter:card"]', 'summary_large_image'],
        ['meta[name="twitter:image"]', origin + previewPath],
        ['meta[name="robots"]', 'index, follow, max-image-preview:large'],
      ]) {
        await expect(page.locator(selector)).toHaveCount(1);
        await expect(page.locator(selector)).toHaveAttribute('content', content);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`preview-${width}.png`), fullPage: true });
      await rulesCard.click();
      await expect(page).toHaveURL(/\/rules$/);
      await expect(page.locator('#build-a-hand')).toBeVisible();
    }
    expect(errors).toEqual([]);
    await context.close();
  });
}

test('game preview is served publicly to image crawlers as an optimized JPEG', async ({ request }) => {
  const response = await request.get(previewPath, { headers: { 'User-Agent': 'Googlebot-Image/1.0' }, maxRedirects: 0 });
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('image/jpeg');
  expect(response.headers()['x-robots-tag'] ?? '').not.toMatch(/noindex|noimageindex|none/i);
  const body = await response.body();
  expect(body.subarray(0, 3).toString('hex')).toBe('ffd8ff');
  expect(body.length).toBeLessThan(150_000);
  const robots = await request.get('/robots.txt');
  expect(robots.status()).toBe(200);
  const rules = await robots.text();
  expect(rules).toContain('User-agent: *');
  for (const [, disallowed] of rules.matchAll(/^Disallow:\s*(\S+)/gm)) {
    expect(previewPath.startsWith(disallowed)).toBe(false);
  }
});

for (const javaScriptEnabled of [false, true]) {
  test(`rules exercises and old translated URLs use English with JavaScript ${javaScriptEnabled}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({ javaScriptEnabled, viewport: { width: 360, height: 844 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    for (const language of ['en', 'ru']) {
      await page.goto(`http://localhost:4000${language === 'ru' ? '/ru/rules' : '/rules'}`);
      await expect(page).toHaveTitle(/Omaha Poker Hand Rankings.*PLO8/);
      await expect(page.locator('h1')).toContainText('PLO8');
      await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /PLO8.*Pot-Limit Omaha Hi-Lo 8-or-better/);
      await expect(page.locator('#rule-1')).toContainText('Pot-Limit Omaha Hi-Lo 8-or-better');
      await expect(page.locator('article')).toContainText('That cap is an additional house rule, not a standard PLO8 restriction.');
      const hand = page.locator('#build-a-hand');
      const high = hand.locator('.rules-choice-panel:visible');
      await expect(high).toContainText('High: three kings');
      await expect(high.locator('[data-source="hole"] [data-selected="true"]')).toHaveCount(2);
      await expect(high.locator('[data-source="board"] [data-selected="true"]')).toHaveCount(3);
      await hand.getByText('Low · lowest', { exact: true }).click();
      const low = hand.locator('.rules-choice-panel:visible');
      await expect(low).toContainText('Low: 8–4–3–2–A');
      await expect(low.locator('[data-source="hole"] [data-selected="true"]')).toHaveCount(2);
      await expect(low.locator('[data-source="board"] [data-selected="true"]')).toHaveCount(3);
      await hand.getByRole('radio', { name: 'Low · lowest', exact: true }).focus();
      await page.keyboard.press('ArrowLeft');
      await expect(hand.locator('.rules-choice-panel:visible')).toContainText('High: three kings');
      const pot = page.locator('#split-pot');
      await pot.getByText('Tied low', { exact: true }).click();
      await expect(pot.locator('.rules-choice-panel:visible .rules-pot-bar')).toHaveAccessibleName('Anna · high: 50; Ben · ½ low: 25; Cara · ½ low: 25');
      await pot.getByText('No low', { exact: true }).click();
      await expect(pot.locator('.rules-choice-panel:visible .rules-pot-bar')).toHaveAccessibleName('Anna · high: 100');
      await page.getByText('Pot-limit betting and our three-raise cap', { exact: true }).click();
      await expect(page.locator('#rule-7 p')).toBeVisible();
      await page.getByRole('link', { name: 'SB / BB', exact: true }).click();
      await expect(page.locator('#blinds h2')).toBeInViewport();
      await expect(page.locator('.rules-blind-table')).toHaveAccessibleName(/SB Ben posts 2, BB Cara posts 4, Dan acts first preflop/);
      await expect(page.locator('.rules-blind-levels li')).toHaveText([
        'Hands 1–82 / 4SB / BB', 'Hands 9–164 / 8SB / BB', 'Hands 17–248 / 16SB / BB', 'Hands 25–3216 / 32SB / BB',
      ]);
      await page.locator('.rules-blind-figure').screenshot({ path: testInfo.outputPath(`blinds-${language}-360.png`) });
      await page.getByRole('link', { name: 'Raise limit', exact: true }).click();
      await expect(page.locator('#raise-limit h2')).toBeInViewport();
      await expect(page.locator('.rules-raise-chain strong')).toHaveText(['4', '8', '12', '16']);
      await expect(page.locator('#raise-limit')).toContainText('not three raises per player');
      await expect(page.locator('#raise-limit')).toContainText('New street → back to 0 of 3');
      const sizing = page.locator('.rules-sizing-examples');
      await page.getByRole('link', { name: 'Bet sizing', exact: true }).click();
      await expect(sizing.locator('.rules-choice-panel:visible .rules-sizing-target')).toHaveText(['4', '25', '50', '100']);
      await sizing.getByText('Facing a bet of 20', { exact: true }).click();
      await expect(sizing.locator('.rules-choice-panel:visible .rules-sizing-target')).toHaveText(['40', '50', '80', '140']);
      await sizing.getByText('You are SB', { exact: true }).click();
      await expect(sizing.locator('.rules-choice-panel:visible .rules-sizing-target')).toHaveText(['8', '8', '8', '12']);
      await expect(sizing.locator('.rules-choice-panel:visible .rules-sizing-added')).toHaveText(['Add 6', 'Add 6', 'Add 6', 'Add 10']);
      await sizing.locator('.rules-choice-panel:visible').screenshot({ path: testInfo.outputPath(`bet-sizes-${language}-360.png`) });
      await sizing.getByText('Only 30 left', { exact: true }).click();
      await expect(sizing.locator('.rules-choice-panel:visible .rules-sizing-target')).toHaveText(['4', '25', '30', '30']);
      await expect(sizing.locator('.rules-choice-panel:visible .rules-sizing-allin')).toHaveCount(2);
      await page.locator('#build-a-hand').scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`visual-rules-${language}-360.png`) });
      await expect(page.locator('.practice-case')).toHaveCount(50);
      await expect(page.locator('.rules-ranks > li')).toHaveCount(9);
      const first = page.locator('#practice-1');
      await expect(first.locator('summary .rules-card')).toHaveCount(9);
      await expect(first.locator('.practice-body')).toBeHidden();
      await first.locator('summary').click();
      await expect(first.locator('.practice-body')).toContainText('only one heart');
      await page.locator('#practice-group-5 > summary').click();
      const odds = page.locator('#practice-42');
      await odds.locator('summary').click();
      await expect(odds.locator('.practice-body')).toContainText('100/300');
      await odds.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      if (javaScriptEnabled) await page.screenshot({ path: testInfo.outputPath(`practice-${language}-360.png`) });
      await expect(page.getByRole('link', { name: 'Practice with bots', exact: true })).toHaveAttribute('href', '/?start=bots');
    }
    if (javaScriptEnabled) {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.locator('#build-a-hand').scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath('visual-rules-desktop.png') });
      await page.locator('#qualifying-low').screenshot({ path: testInfo.outputPath('visual-low-desktop.png') });
      // All five cards in each low example must fit on one row.
      for (const example of await page.locator('.rules-low-example').all()) {
        const tops = await example.locator('.playing-card').evaluateAll(cards => cards.map(card => Math.round(card.getBoundingClientRect().top)));
        expect(new Set(tops).size).toBe(1);
      }
      await page.locator('#split-pot').screenshot({ path: testInfo.outputPath('visual-pot-desktop.png') });
      await page.locator('#hand-rankings').scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath('rules-desktop.png') });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.getByRole('link', { name: 'Practice with bots', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Play now', exact: true })).toBeVisible();
    }
    expect(errors).toEqual([]);
    await context.close();
  });
}

test('homepage explains its features in static HTML and English', async ({ browser, page }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const staticPage = await context.newPage();
  await staticPage.goto('http://localhost:4000/');
  await expect(staticPage.getByRole('heading', { level: 1 })).toHaveText('Omaha Hi-Lo (PLO8) poker online');
  await expect(staticPage.getByText('High · 50 chips', { exact: true })).toBeVisible();
  await expect(staticPage.getByRole('link', { name: /Rules, hand rankings/ })).toHaveAttribute('href', '/rules');
  await expect(staticPage.locator('.welcome-choice-card').first()).toHaveAttribute('href', '/?start=bots');
  await context.close();
  await page.setViewportSize({ width: 360, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Friends at the table/ })).toBeVisible();
  const bots = page.getByRole('button', { name: 'Play with bots' });
  await expect(bots).toBeInViewport();
  await expect(page.getByRole('button', { name: 'RU', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('public content and metadata are available without JavaScript', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 360, height: 844 } });
  const page = await context.newPage();
  const titles = new Set<string>();
  for (const path of ['/', ...slugs.map(slug => `/${slug}`)]) {
    const response = await page.goto(`http://localhost:4000${path}`);
    expect(response?.status()).toBe(200);
    await expect(page.locator('h1')).toHaveCount(1);
    await expect(page.locator('h1')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', origin + path);
    await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /.{50,}/);
    await expect(page.locator('html')).toHaveAttribute('lang', path.startsWith('/ru/') ? 'ru' : 'en');
    await expect(page.locator('meta[property="og:url"]')).toHaveAttribute('content', origin + path);
    expect(titles.has(await page.title())).toBe(false);
    titles.add(await page.title());
    const schema = await page.locator('script[type="application/ld+json"]').textContent();
    expect(JSON.parse(schema!)['@graph'].some((item: { '@type': string }) => item['@type'] === 'WebPage')).toBe(true);
    if (path !== '/') {
      await expect(page.locator('h2')).not.toHaveCount(0);
      await expect(page.locator('link[hreflang]')).toHaveCount(0);
    }
    await expect(page.locator('a[href="/rules"], a[href="/ru/rules"]')).not.toHaveCount(0);
  }
  await context.close();
});

for (const javaScriptEnabled of [false, true]) {
  test(`starting-hands guide exposes useful PLO8 examples with JavaScript ${javaScriptEnabled}`, async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled, viewport: { width: 360, height: 844 } });
    const page = await context.newPage();
    const response = await page.goto('http://localhost:4000/starting-hands');
    expect(response?.status()).toBe(200);
    await expect(page).toHaveTitle(/Best Omaha Hi-Lo Starting Hands.*PLO8/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Best Omaha Hi-Lo Starting Hands');
    await expect(page.locator('.starting-hands-checklist li')).toHaveCount(5);
    await expect(page.locator('.starting-hand-group')).toHaveCount(3);
    await expect(page.locator('.starting-hand-example')).toHaveCount(9);
    await expect(page.locator('.starting-hand-group--premium')).toContainText('A♠ A♥ 2♠ 3♥');
    await expect(page.locator('.starting-hand-group--avoid')).toContainText('Naked A-2');
    await expect(page.getByTestId('starting-hands-quiz')).toBeVisible();
    await expect(page.getByTestId('starting-hands-quiz')).toContainText('Question 1 of 5');
    if (javaScriptEnabled) {
      const quiz = page.getByTestId('starting-hands-quiz');
      await quiz.getByRole('button', { name: 'Premium two-way structure' }).click();
      await quiz.getByRole('button', { name: 'Check answer' }).click();
      await expect(quiz.getByRole('status')).toContainText('Correct.');
      await quiz.getByRole('button', { name: 'Next question' }).click();
      await expect(quiz).toContainText('Question 2 of 5 · Correct: 1');
    }
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${origin}/starting-hands`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await context.close();
  });
}

test('sitemap, robots, redirects and private/error routing use correct responses', async ({ request }) => {
  const robots = await request.get('/robots.txt');
  expect(robots.status()).toBe(200);
  expect(robots.headers()['content-type']).toContain('text/plain');
  expect(await robots.text()).toContain(`Sitemap: ${origin}/sitemap.xml`);
  const sitemap = await request.get('/sitemap.xml');
  expect(sitemap.status()).toBe(200);
  expect(sitemap.headers()['content-type']).toContain('xml');
  const xml = await sitemap.text();
  expect(xml.match(/<loc>/g)).toHaveLength(10);
  expect(xml).not.toMatch(/player|lobby|debug|admin/);
  for (const match of xml.matchAll(/<loc>(.*?)<\/loc>/g)) {
    expect((await request.get(match[1].replace(origin, ''))).status()).toBe(200);
  }
  const redirect = await request.get('/rules/?source=test', { maxRedirects: 0 });
  expect(redirect.status()).toBe(301);
  expect(redirect.headers().location).toBe('/rules?source=test');
  for (const path of ['/', ...slugs.map(slug => `/${slug}`)]) {
    const alias = `${path === '/' ? '' : path}/index.html?source=test`;
    const response = await request.get(alias, { maxRedirects: 0 });
    expect(response.status()).toBe(301);
    expect(response.headers().location).toBe(`${path}?source=test`);
  }
  const missing = await request.get('/nonexistent-seo-page');
  expect(missing.status()).toBe(404);
  for (const path of ['/player/test/player/token', '/lobby/test', '/debug/test']) {
    const response = await request.get(path);
    expect(response.status()).toBe(200);
    expect(response.headers()['x-robots-tag']).toContain('noindex');
    const html = await response.text();
    expect(html).toContain('noindex, follow');
    expect(html).not.toContain('rel="canonical"');
    expect(html).not.toContain('<h1');
  }
});

for (const width of [320, 360, 390, 400]) {
  test(`homepage and guides fit ${width}px and navigation works`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Play with bots' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Report a problem' })).toBeVisible();
    await expect(page.locator('footer')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`home-${width}.png`), fullPage: true });
    for (const path of ['/', ...slugs.map(slug => `/${slug}`), '/ru/rules']) {
      await page.goto(path);
      await expect(page.locator('h1')).toHaveCount(1);
      await expect(page.locator('h1')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      if (path === '/rules') await page.screenshot({ path: testInfo.outputPath(`rules-${width}.png`), fullPage: true });
    }
    await expect(page.getByRole('link', { name: 'EN', exact: true })).toHaveCount(0);
    await expect(page).toHaveURL(/\/rules$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.getByRole('link', { name: 'Play Omaha Hi-Lo', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Play with friends' })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('old translated statistics redirects to English and ignores saved language', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('omaha-language', 'ru'));
  await page.route('**/api/archive?*', route => route.fulfill({ json: { rows: [], page: 1, totalPages: 1 } }));
  await page.goto('/ru/statistics');
  await expect(page).toHaveURL(/\/statistics$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { name: 'Hand archive', exact: true })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Play with bots' })).toBeVisible();
});

test('static homepage entry links open existing setup and the built game still starts', async ({ page }) => {
  await page.goto('/?start=friends');
  await expect(page.getByRole('heading', { name: "Friends' tables - PIN required", exact: true })).toBeVisible();
  await page.goto('/?start=bots');
  await expect(page.getByRole('button', { name: 'Play now', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Play now', exact: true }).click();
  await expect(page).toHaveURL(/\/lobby\/[^/?]+$/);
  await expect(page.getByRole('group', { name: 'Actions', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Report a problem', exact: true })).toBeVisible();
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, follow');
  await expect(page.locator('meta[property="og:image"], meta[name="twitter:image"], meta[name="twitter:card"]')).toHaveCount(0);
  await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
});

test('index.html aliases keep the canonical content after JavaScript loads', async ({ page }) => {
  for (const path of ['/rules', '/ru/rules']) {
    await page.goto(`${path}/index.html`);
    await expect(page).toHaveURL(new RegExp(`${path.replace('/ru/', '/')}$`));
    await expect(page.locator('h1')).toContainText('Rules');
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'index, follow');
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', origin + path.replace('/ru/', '/'));
  }
});

test('statistics Back, Lobby and About leave the statistics route', async ({ page }) => {
  await page.route('**/api/archive?*', route => route.fulfill({ json: { rows: [], page: 1, totalPages: 1 } }));
  for (const target of ['back', 'lobby', 'about']) {
    await page.goto('/statistics');
    await expect(page.getByRole('heading', { name: 'Hand archive', exact: true })).toBeVisible();
    if (target === 'back') await page.getByRole('button', { name: /Back$/ }).click();
    else await page.getByRole('tab', { name: target === 'about' ? /ABOUT/ : 'LOBBY' }).click();
    await expect(page).toHaveURL(target === 'about' ? 'http://localhost:4000/?view=about' : 'http://localhost:4000/');
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${origin}/`);
    await expect(page.getByRole('heading', { name: 'Omaha Hi-Lo Statistics & Hand Archive', exact: true })).toHaveCount(0);
    if (target === 'about') await expect(page.getByRole('heading', { name: 'About', exact: true })).toBeVisible();
    else await expect(page.getByRole('button', { name: 'Play with bots' })).toBeVisible();
  }
});

test('translated statistics redirects to English at game entry', async ({ page }) => {
  await page.route('**/api/archive?*', route => route.fulfill({ json: { rows: [], page: 1, totalPages: 1 } }));
  for (const language of ['ru', 'en']) {
    await page.goto(language === 'ru' ? '/ru/statistics' : '/statistics');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.getByRole('link', { name: 'Play Omaha Hi-Lo', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Play with bots' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  }
});
