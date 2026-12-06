import { expect, test } from '@playwright/test';

test('archive API validates page numbers and returns pagination metadata', async ({ request }) => {
  for (const value of ['0', '-1', '1.5', 'Infinity', 'abc']) {
    const response = await request.get(`http://localhost:4100/api/archive?page=${value}`);
    expect(response.status()).toBe(400);
  }
  const response = await request.get('http://localhost:4100/api/archive');
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body.pageSize).toBe(20);
  expect(body.page).toBe(1);
  expect(body.rows.length).toBeLessThanOrEqual(20);
  expect(body.summary.games).toBe(body.total);
});

test('archive requests only the selected page and retries a failed page', async ({ page }) => {
  const requested: number[] = [];
  let failSecond = true;
  await page.route('**/api/archive?*', route => {
    const current = Number(new URL(route.request().url()).searchParams.get('page'));
    requested.push(current);
    if (current === 2 && failSecond) {
      failSecond = false;
      return route.fulfill({ status: 503, json: { error: 'Temporary failure' } });
    }
    return route.fulfill({ json: {
      page: current, total: 21, pageSize: 20, totalPages: 2,
      summary: {
        games: 21, hands: 27, completedHands: 7, handsWithLow: 2, finishedGames: 1,
        durationMinutes: 42, lowWins: 2,
        combinations: { straightFlush: 0, fourOfAKind: 0, fullHouse: 0, flush: 0,
          straight: 0, threeOfAKind: 0, twoPair: 0, pair: 4, highCard: 10 },
      },
      rows: Array.from({ length: current === 1 ? 20 : 1 }, (_, index) => ({
        partyId: `${current}-${index}`, date: 1000, players: 2, bots: 1, humans: 1,
        hands: current === 1 ? 1 : 7, completedHands: 0, handsWithLow: 0, finished: false,
        durationMinutes: 0, lowPercent: null, lowWins: 0,
        combinations: { straightFlush: 0, fourOfAKind: 0, fullHouse: 0, flush: 0,
          straight: 0, threeOfAKind: 0, twoPair: 0, pair: 0, highCard: 0 },
      })),
    } });
  });
  await page.goto('/statistics');
  const navigation = page.getByRole('navigation', { name: 'Archive pages' });
  await expect(page.locator('tbody tr')).toHaveCount(21);
  await expect(navigation).toContainText('Page 1 of 2');
  await expect(navigation.getByRole('button', { name: 'Previous' })).toBeDisabled();
  const summary = page.locator('tbody tr').first();
  const assertSummary = async () => {
    await expect(summary.getByRole('rowheader')).toHaveText('Average');
    await expect(summary.locator('td').nth(2)).toHaveText('1.3');
    await expect(summary.locator('td').nth(3)).toHaveText('4.8%');
    await expect(summary.locator('td').nth(4)).toHaveText('2.0');
    await expect(summary.locator('td').nth(5)).toHaveText('28.6%');
    await expect(summary.locator('td').nth(6)).toHaveText('0.1');
    await expect(summary.locator('td').nth(14).getByRole('button')).toHaveText('28.57%');
  };
  await assertSummary();
  expect(requested).toEqual([1]);
  await navigation.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('alert')).toContainText('Temporary failure');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(navigation).toContainText('Page 2 of 2');
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await assertSummary();
  await expect(navigation.getByRole('button', { name: 'Next' })).toBeDisabled();
  await navigation.getByRole('button', { name: 'Previous' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(21);
  await assertSummary();
  expect(requested).toEqual([1, 2, 2, 1]);
});

test('statistics opens the archive and its game replay code starts a bot replay', async ({ page }) => {
  const stackRequests: string[] = [];
  await page.route('**/api/archive/*/stacks', route => {
    stackRequests.push(route.request().url());
    return route.fulfill({ json: {
      completedHands: 3,
      durationMinutes: 30,
      replays: [{ handNumber: 2, life: 1 }],
      partyBoundaries: [{ handNumber: 2 }],
      series: [{
        id: 'human-1', name: 'Alice',
        points: [
          { handNumber: 0, stack: 1000 },
          { handNumber: 1, stack: 760 },
          { handNumber: 2, stack: 410 },
          { handNumber: 3, stack: 120 },
        ],
      }],
    } });
  });
  await page.route('**/api/archive?*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ page: 1, totalPages: 1, summary: {
      games: 2, hands: 4, completedHands: 4, handsWithLow: 1, finishedGames: 1,
      durationMinutes: 3, lowWins: 1,
      combinations: { straightFlush: 0, fourOfAKind: 0, fullHouse: 0, flush: 0,
        straight: 0, threeOfAKind: 0, twoPair: 1, pair: 2, highCard: 0 },
    }, rows: [{
      partyId: 'archive-test-party',
      partyCode: 'PA0193',
      date: Date.now(),
      bots: 1,
      humans: 1,
      players: 2,
      hands: 3,
      completedHands: 3,
      handsWithLow: 1,
      finished: true,
      durationMinutes: 2.5,
      lowPercent: 33.3,
      lowWins: 1,
      combinations: {
        straightFlush: 0,
        fourOfAKind: 0,
        fullHouse: 0,
        flush: 0,
        straight: 0,
        threeOfAKind: 0,
        twoPair: 1,
        pair: 2,
        highCard: 0,
      },
      replayCode: 'ABC123',
      playerInfo: [{ name: 'Alice', country: 'US' }],
    }, {
      partyId: 'archive-test-party-2',
      date: Date.now() - 60_000,
      bots: 1,
      humans: 2,
      players: 3,
      hands: 1,
      completedHands: 1,
      handsWithLow: 0,
      finished: false,
      durationMinutes: 0.5,
      lowPercent: 0,
      lowWins: 0,
      combinations: {
        straightFlush: 0,
        fourOfAKind: 0,
        fullHouse: 0,
        flush: 0,
        straight: 0,
        threeOfAKind: 0,
        twoPair: 0,
        pair: 0,
        highCard: 0,
      },
      replayCode: 'XYZ789',
      playerInfo: [{ name: 'Bob', country: 'DE' }, { name: 'Charlie', country: 'CA' }],
    }] }),
  }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Statistics' }).click();
  await expect(page.getByRole('heading', { name: 'Hand archive' })).toBeVisible();
  const archiveWidth = await page.locator('.welcome-main').evaluate(element => element.getBoundingClientRect().width);
  expect(archiveWidth).toBeGreaterThan(1100);
  await expect(page.getByRole('navigation', { name: 'Archive pages' })).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: 'Bots / humans' })).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: 'Game finished' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Players', exact: true })).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: 'With low', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Low wins', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Pair', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader').first()).toHaveText('Game replay code');
  await expect(page.getByRole('columnheader').first()).toHaveAttribute(
    'title',
    'This replays the whole game; it is not the current hand code shown at the table. Click to start the replay with bots.',
  );
  await expect(page.getByRole('columnheader', { name: 'Player', exact: true })).toHaveAttribute('title', 'For a solo human player, this shows their name and flag. For multiple humans, only flags are shown.');
  await expect(page.getByRole('columnheader', { name: 'Date', exact: true })).toHaveAttribute('title', 'Date and time when the game started.');
  await expect(page.getByRole('columnheader', { name: 'Hands', exact: true })).toHaveAttribute('title', 'Total number of hands in the game.');
  await expect(page.getByRole('columnheader')).toHaveCount(18);
  await expect(page.getByRole('columnheader', { name: 'Stack history' })).toHaveAttribute('title', 'Show human players’ stacks by hand.');
  const rows = page.locator('tbody tr');
  await expect(rows.first().getByRole('rowheader')).toHaveText('Average');
  const dateCell = rows.nth(1).locator('td').nth(2);
  await expect(dateCell).not.toContainText('PA0193');
  await expect(dateCell).not.toHaveText(/\d{1,2}:\d{2}:\d{2}/);
  await expect(rows.nth(1).locator('td').first()).toHaveText('ABC123');
  await expect(rows.nth(1).locator('td').nth(1)).toContainText('Alice');
  const soloFlag = rows.nth(1).locator('td').nth(1).getByRole('img', { name: 'Country: US' });
  await expect(soloFlag).toBeVisible();
  await expect(soloFlag).toHaveAttribute('src', /\/flags\/4x3\/us\.svg/);
  await expect(soloFlag).toHaveCSS('width', '13px');
  await expect.poll(() => soloFlag.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  const groupPlayerCell = rows.nth(2).locator('td').nth(1);
  await expect(groupPlayerCell.getByRole('img')).toHaveCount(2);
  await expect(groupPlayerCell.getByRole('img', { name: 'Country: DE' })).toHaveAttribute('src', /\/flags\/4x3\/de\.svg/);
  await expect(groupPlayerCell).not.toContainText('Bob');
  await expect(groupPlayerCell).not.toContainText('Charlie');
  await expect(rows.nth(1).locator('td').nth(15)).toHaveText('66.67%');
  await expect(rows.nth(2).locator('td').nth(15)).toHaveText('—');
  await expect(rows.nth(0).locator('td').nth(4)).toHaveText('1.5');
  await expect(rows.nth(1).locator('td').nth(7)).toHaveText('1');
  await expect(rows.nth(2).locator('td').nth(7)).toHaveText('0');
  await expect(rows.nth(0).locator('td').nth(6)).toHaveText('0.5');
  await expect(rows.nth(0).locator('td').nth(5)).toHaveText('25.0%');
  const pairFrequency = rows.nth(0).locator('td').nth(14).getByRole('button');
  await expect(pairFrequency).toHaveText('66.67%');
  await expect(pairFrequency).not.toHaveAttribute('aria-label');
  await expect(pairFrequency).toHaveAttribute('aria-describedby');
  await pairFrequency.focus();
  await expect(page.getByRole('tooltip')).toContainText('Pair: 2 of 3 player combinations');
  await expect(page.getByRole('tooltip')).toContainText('1,000,000 random Omaha deals');
  await pairFrequency.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  const straightFlushFrequency = rows.nth(0).locator('td').nth(7).getByRole('button');
  await expect(straightFlushFrequency).toHaveText('0.00%');
  await straightFlushFrequency.click();
  await expect(page.getByRole('tooltip')).toContainText('royal flush is included in straight flush');
  await straightFlushFrequency.press('Escape');
  await expect(rows.nth(0).locator('td').nth(5).getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'ABC123' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'XYZ789' })).toBeVisible();
  expect(stackRequests).toEqual([]);
  const firstGameRow = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'ABC123' }) });
  await firstGameRow.getByRole('button', { name: 'Stack', exact: true }).click();
  await expect(page.getByTestId('wallet-history-chart')).toBeVisible();
  await expect(page.getByTestId('wallet-series-human-1')).toBeVisible();
  await expect(page.getByTestId('wallet-history-chart')).toContainText('Player stack history');
  await expect(page.locator('.wallet-history .chart-plot')).toHaveCSS('fill', 'rgb(255, 255, 255)');
  await expect(page.getByTestId('wallet-life-spent')).toContainText('Life spent · active time');
  await expect(page.getByTestId('wallet-life-spent')).toContainText('30 min');
  await expect(page.getByTestId('replay-life-1')).toBeVisible();
  await expect(page.getByTestId('wallet-party-boundary')).toBeVisible();
  await expect(page.getByTestId('wallet-history-chart')).toContainText('Replay lives spent');
  await expect(page.getByTestId('wallet-history-chart')).not.toContainText('1/3');
  await expect(page.getByText('Stack after each completed hand (3).')).toBeVisible();
  expect(stackRequests).toHaveLength(1);
  await firstGameRow.getByRole('button', { name: 'Hide', exact: true }).click();
  await expect(page.getByTestId('wallet-history-chart')).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Game finished: No' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'STATISTICS', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'LOBBY', exact: true })).toHaveAttribute('aria-selected', 'false');
  await page.getByRole('tab', { name: 'ABOUT', exact: true }).click();
  await page.getByRole('tab', { name: 'STATISTICS', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hand archive' })).toBeVisible();
  await page.getByRole('tab', { name: 'LOBBY', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'STATISTICS', exact: true })).toHaveAttribute('aria-selected', 'false');
  await expect(page.getByRole('tab', { name: 'LOBBY', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'STATISTICS', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hand archive' })).toBeVisible();
  await page.getByRole('button', { name: 'XYZ789' }).click();

  await expect(page).toHaveURL(/\/lobby\/[^/?]+$/);
  await expect(page.getByRole('tab', { name: 'TABLE', exact: true })).toBeVisible();
});
