import { expect, test, type Page } from '@playwright/test';

async function openStatistics(page: Page, seats = 2) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Play with friends' }).click();
  await page.getByRole('button', { name: 'Create your own table' }).click();
  await page.getByLabel('Your name').fill('Dima');
  await expect(page.getByLabel('Seats at the table')).toHaveCount(0);
  await page.getByRole('button', { name: 'Create table' }).click();
  for (let count = 1; count < seats; count += 1) {
    await page.getByRole('button', { name: 'Add bot' }).click();
    await expect(page.getByTestId('lobby-host-member')).toHaveCount(count + 1);
  }
  await page.getByRole('button', { name: /Start game/ }).click();
  await page.getByRole('button', { name: 'Fold', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'STATISTICS' })).toBeEnabled({ timeout: 20_000 });
  await page.getByRole('tab', { name: 'STATISTICS' }).click();
  await expect(page.getByTestId('statistics-player-detail')).toBeVisible();
}

test('statistics start loading after showdown before the tab is opened', async ({ page }) => {
  let scoreRequests = 0;
  await page.route('**/api/player/*/*/*/score', async route => {
    scoreRequests += 1;
    await route.continue();
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Play with friends' }).click();
  await page.getByRole('button', { name: 'Create your own table' }).click();
  await page.getByLabel('Your name').fill('Dima');
  await page.getByRole('button', { name: 'Create table' }).click();
  await page.getByRole('button', { name: 'Add bot' }).click();
  await page.getByRole('button', { name: /Start game/ }).click();
  await page.getByRole('button', { name: 'Fold', exact: true }).click();

  await expect(page.getByRole('tab', { name: 'STATISTICS' })).toBeEnabled({ timeout: 20_000 });
  await expect.poll(() => scoreRequests).toBe(1);
  await page.getByRole('tab', { name: 'STATISTICS' }).click();
  await expect(page.getByTestId('party-statistics')).toBeVisible();
  expect(scoreRequests).toBe(1);
});

test('player statistics select players and remain the only presentation', async ({ page }) => {
  await openStatistics(page);
  await expect(page.getByTestId('statistics-player-detail')).toHaveAttribute('data-player-id', 'P1');
  await expect(page.getByTestId('statistics-select-P1')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('bot-style-P2')).toHaveCount(0);
  await expect(page.getByTestId('statistics-life-spent')).toContainText('Life spent · active time');
  await expect(page.getByTestId('statistics-life-spent')).toContainText('1 hand lived through');

  const readValues = () => page.getByTestId('party-statistics').locator('[data-testid]').evaluateAll(elements => (
    Object.fromEntries(elements.filter(element => /^party-(realization|missed-high|hands|aggression|fold|win|loss|max-win|max-loss|stack|combination)-/.test(element.getAttribute('data-testid') ?? ''))
      .map(element => [element.getAttribute('data-testid')!, element.textContent!.replace(/^\+/, '')]))
  ));
  const firstPlayer = await readValues();
  expect(Object.keys(firstPlayer)).toHaveLength(17);
  const playCard = page.getByRole('heading', { name: 'Play', exact: true }).locator('..');
  await expect(playCard.getByTestId('party-realization-P1')).toBeVisible();
  await expect(playCard.getByTestId('party-missed-high-P1')).toBeVisible();
  await page.getByTestId('statistics-select-P2').click();
  await expect(page.getByTestId('statistics-player-detail')).toHaveAttribute('data-player-id', 'P2');
  await expect(page.getByTestId('wallet-series-P2')).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('wallet-series-P1')).toHaveAttribute('data-selected', 'false');
  const secondPlayer = await readValues();
  expect(Object.keys(secondPlayer)).toHaveLength(17);

  const explore = page.getByRole('slider', { name: 'Explore hands' });
  await explore.focus();
  await explore.press('Home');
  await expect(explore).toHaveValue('0');
  await expect(page.getByTestId('statistics-chart-readout')).toContainText('Hand 0');
  await expect(page.getByTestId('statistics-chart-readout')).toContainText('Alex');
  await explore.press('End');
  await expect(page.getByTestId('statistics-chart-readout')).toContainText('Hand 1');
  await page.getByRole('group', { name: 'Chart players' }).getByRole('button', { name: 'Dima' }).click();
  await expect(page.getByTestId('statistics-player-detail')).toHaveAttribute('data-player-id', 'P1');
  await page.getByLabel('Realization', { exact: true }).click();
  await expect(page.getByText('Percentage of advantaged hands that produced a positive net result.', { exact: true })).toBeVisible();

  await expect(page.getByRole('button', { name: 'Player view', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Classic view', exact: true })).toHaveCount(0);
  await page.reload();
  await page.getByRole('tab', { name: 'STATISTICS' }).click();
  await expect(page.getByTestId('statistics-player-detail')).toBeVisible();
});

test('Q bots are marked with an underscore on the table and in statistics', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Play with friends' }).click();
  await page.getByRole('button', { name: 'Create your own table' }).click();
  await page.getByLabel('Your name').fill('Dima');
  await page.getByRole('button', { name: 'Create table' }).click();
  await page.getByRole('button', { name: 'Add bot' }).click();
  await expect(page.getByTestId('lobby-host-member')).toHaveCount(2);
  await page.getByRole('button', { name: 'Add bot' }).click();
  await expect(page.getByTestId('lobby-host-member')).toHaveCount(3);
  await expect(page.getByTestId('lobby-host-member').nth(2)).toContainText(/_BOT/);
  await page.getByRole('button', { name: /Start game/ }).click();

  await expect(page.getByTestId('game-tile')).toBeVisible();
  await expect(page.getByTestId('player-name-P3')).toBeVisible();
  const qBotSeat = page.locator('[data-testid^="player-name-"]').filter({ hasText: /_$/ });
  await expect(qBotSeat).toHaveCount(1);
  const qBotId = (await qBotSeat.getAttribute('data-testid'))?.replace('player-name-', '');
  expect(qBotId).toBeTruthy();
  await page.getByRole('button', { name: 'Fold', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'STATISTICS' })).toBeEnabled({ timeout: 20_000 });
  await page.getByRole('tab', { name: 'STATISTICS' }).click();
  await expect(page.getByTestId(`statistics-select-${qBotId}`).locator('.statistics-player-name')).toContainText('_');
});

test('player statistics fit desktop and mobile with every player and metric available', async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 1100 });
  await openStatistics(page, 4);
  for (const width of [1440, 1024, 768, 390, 360]) {
    await page.setViewportSize({ width, height: 1100 });
    await expect(page.getByTestId('statistics-select-P4')).toBeVisible();
    await page.getByTestId('statistics-select-P4').click();
    await expect(page.getByTestId('statistics-player-detail')).toHaveAttribute('data-player-id', 'P4');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const chart = await page.getByTestId('wallet-history-chart').boundingBox();
    expect(chart!.x).toBeGreaterThanOrEqual(0);
    expect(chart!.x + chart!.width).toBeLessThanOrEqual(width);
    await expect(page.getByTestId('party-combination-twoPair-P4')).toBeVisible();
    if (width === 1440 || width === 390) {
      await page.screenshot({ path: testInfo.outputPath(`statistics-${width}.png`), fullPage: true });
    }
  }
});

test('empty history still shows player statistics', async ({ page }) => {
  await page.route('**/api/player/*/*/*/score', async route => {
    const response = await route.fetch();
    const score = await response.json();
    await route.fulfill({ json: { ...score, hands: [] } });
  });
  await openStatistics(page);
  await expect(page.getByText('Wallet history will appear after the first completed hand.', { exact: true })).toBeVisible();
  await expect(page.getByTestId('party-realization-P1')).toHaveText('0%');
  await expect(page.getByTestId('statistics-player-detail')).toBeVisible();
});

test('an uncontested winner has no missed high in player statistics', async ({ page }) => {
  await page.route('**/api/player/*/*/*/score', async route => {
    const response = await route.fetch();
    const score = await response.json();
    const hand = score.hands[0];
    hand.players = hand.players.map(player => ({
      ...player, participated: true, folded: player.id !== 'P2', highRank: 'straight',
    }));
    hand.points = [
      { id: 'P1', high: 0, low: 0, total: 0 },
      { id: 'P2', high: 0, low: 0, uncontested: 160, total: 160 },
    ];
    hand.net = [{ id: 'P1', total: -96 }, { id: 'P2', total: 96 }];
    await route.fulfill({ json: score });
  });
  await openStatistics(page);
  await expect(page.getByTestId('party-missed-high-P1')).toHaveText('1');
  await page.getByTestId('statistics-select-P2').click();
  await expect(page.getByTestId('party-missed-high-P2')).toHaveText('0');
  await expect(page.getByTestId('party-win-P2')).toHaveText('100%');
});
