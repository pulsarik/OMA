import HandStore from '../src/handStore';
import { dealHand } from '../src/game';

test('analytics keeps the latest known country and source for a browser, including older clients', async () => {
  const store = new HandStore(':memory:');
  const visit = { partyId: 'party', handId: 'hand', playerId: 'player', clientCookie: 'browser' };
  await store.recordAnalyticsVisit({ ...visit, country: 'US', source: 'referral:www.google.com' }, 1000);
  await store.recordAnalyticsVisit({ ...visit, country: 'DE', source: 'campaign:newsletter' }, 2000);
  await store.recordAnalyticsVisit(visit, 3000);
  const stats = await store.getAnalyticsStats();
  expect(stats.accesses).toHaveLength(1);
  expect(stats.accesses[0]).toMatchObject({ country: 'DE', source: 'campaign:newsletter', visitDays: 1 });
});

test('concurrent first reads wait for the database schema to finish initializing', async () => {
  const store = new HandStore(':memory:');

  await expect(Promise.all([
    store.listAllHands(),
    store.deleteExpiredParties(0),
    store.getAnalyticsStats(),
  ])).resolves.toBeDefined();
});

test('active hand lookup returns only unfinished hand IDs without loading hand data', async () => {
  const store = new HandStore(':memory:');
  await store.saveHand({ ...dealHand(2), id: 'playing', created: 1 });
  await store.saveHand({ ...dealHand(2), id: 'legacy-playing', created: 2, stage: undefined });
  const finished = { ...dealHand(2), id: 'finished', created: 3 };
  finished.stage = 'showdown';
  finished.community = [...finished.fullCommunity];
  await store.saveHand(finished);

  await expect(store.listActiveHandIds()).resolves.toEqual(['playing', 'legacy-playing']);
});

test('public codes are allocated without loading the full hand archive', async () => {
  const store = new HandStore(':memory:');
  const listAllHands = jest.spyOn(store, 'listAllHands').mockRejectedValue(
    new Error('Public code allocation must not load the full archive'),
  );

  const first = { ...dealHand(2), id: 'first', partyId: 'party-1', created: 1_000 };
  await store.saveHand(first);
  const continuation = { ...dealHand(2), id: 'second', partyId: 'party-1', created: 2_000 };
  await store.saveHand(continuation);
  await store.deleteExpiredParties(3_000);
  const nextParty = { ...dealHand(2), id: 'third', partyId: 'party-2', created: 4_000 };
  await store.saveHand(nextParty);

  expect(listAllHands).not.toHaveBeenCalled();
  expect(first).toMatchObject({ handCode: 'HA0001', partyCode: 'PA0001' });
  expect(continuation).toMatchObject({ handCode: 'HA0002', partyCode: 'PA0001' });
  expect(nextParty).toMatchObject({ handCode: 'HA0003', partyCode: 'PA0002' });
});

test('public hand lookup parses only the matching hand', async () => {
  const store = new HandStore(':memory:');
  await store.saveHand({
    ...dealHand(2), id: 'older-id', handCode: 'HA0042', dealCode: 'OLD-CODE',
    handNumber: 7, created: 1_000,
  });
  await store.saveHand({
    ...dealHand(2), id: 'newer-id', handCode: 'HA0043', dealCode: 'NEW-CODE',
    handNumber: 7, created: 2_000,
  });
  const listAllHands = jest.spyOn(store, 'listAllHands').mockRejectedValue(
    new Error('Public hand lookup must not load the full archive'),
  );

  await expect(store.findHandByPublicQuery('ha0042')).resolves.toMatchObject({ id: 'older-id' });
  await expect(store.findHandByPublicQuery('new-code')).resolves.toMatchObject({ id: 'newer-id' });
  await expect(store.findHandByPublicQuery('7')).resolves.toMatchObject({ id: 'newer-id' });
  await expect(store.findHandByPublicQuery('missing')).resolves.toBeNull();
  expect(listAllHands).not.toHaveBeenCalled();
});

test('problem IDs start at 1000 and saved reports can be read back', async () => {
  const store = new HandStore(':memory:');

  const first = await store.saveProblem('Wrong pot calculation', {
    context: { page: 'player', handId: 'hand-1' },
    hand: { actions: [{ playerId: 'P1', move: 'call' }] },
  });
  const second = await store.saveProblem('Wrong stack', {
    context: { page: 'player', handId: 'hand-2' },
  });

  expect(first.id).toBe(1000);
  expect(second.id).toBe(1001);
  await expect(store.getProblem(1000)).resolves.toMatchObject({
    id: 1000,
    description: 'Wrong pot calculation',
    context: { page: 'player', handId: 'hand-1' },
    hand: { actions: [{ playerId: 'P1', move: 'call' }] },
  });
});

test('analytics pauses after 30 seconds and resumes on later activity', async () => {
  const store = new HandStore(':memory:');
  await store.saveHand({
    id: 'hand-1',
    partyId: 'party-1',
    partyCode: 'PA0001',
    created: 1_000,
  });

  await store.recordAnalyticsActivity('party-1', 1_000);
  await store.recordAnalyticsActivity('party-1', 11_000);
  await store.recordAnalyticsActivity('party-1', 101_000);
  await store.recordAnalyticsVisit({
    partyId: 'party-1',
    handId: 'hand-1',
    playerId: 'player-1',
    ip: '203.0.113.10',
    deviceType: 'Mobile',
    platform: 'Android',
    screenWidth: 412,
    screenHeight: 915,
  }, 2_000);

  const stats = await store.getAnalyticsStats(106_000);
  expect(stats.totals).toMatchObject({
    deals: 1,
    parties: 1,
    activeMs: 45_000,
    visitDays: 1,
    uniqueIps: 1,
  });
  expect(stats.totals.averagePartyActiveMs).toBe(45_000);
  expect(stats.accesses[0]).toMatchObject({
    ip: '203.0.113.10',
    deviceType: 'Mobile',
    screenWidth: 412,
    screenHeight: 915,
  });
});

test('analytics stats revision advances when its source data changes', async () => {
  const store = new HandStore(':memory:');
  const visit = { partyId: 'party', handId: 'hand', playerId: 'player' };
  const initialRevision = store.getAnalyticsStatsRevision();

  await store.recordAnalyticsVisit(visit, 1_000);
  expect(store.getAnalyticsStatsRevision()).toBe(initialRevision + 1);
  await store.recordAnalyticsActivity('party', 1_000);
  expect(store.getAnalyticsStatsRevision()).toBe(initialRevision + 1);

  const hand = { ...dealHand(2), id: 'hand', partyId: 'party', created: 1_000 };
  await store.saveHand(hand);
  expect(store.getAnalyticsStatsRevision()).toBe(initialRevision + 2);
  await store.updateHand({ ...hand, stage: 'showdown' });
  expect(store.getAnalyticsStatsRevision()).toBe(initialRevision + 3);
});

test('analytics aggregates the hand archive without parsing every hand in Node', async () => {
  const store = new HandStore(':memory:');
  await store.saveHand({
    id: 'hand-1', partyId: 'party-1', created: 1_000, handNumber: 1,
    players: [{ id: 'player-1', stack: 100 }, { id: 'player-2', stack: 100 }],
  });
  await store.recordAnalyticsVisit({
    partyId: 'party-1', handId: 'hand-1', playerId: 'player-1', clientCookie: 'browser-1',
  }, 2_000);
  const parse = jest.spyOn(JSON, 'parse').mockImplementation(() => {
    throw new Error('analytics must leave stored hand JSON in SQLite');
  });

  try {
    await expect(store.getAnalyticsStats(3_000)).resolves.toMatchObject({
      totals: { deals: 1, parties: 1 },
      accesses: [{ dealsPlayed: 1 }],
    });
  } finally {
    parse.mockRestore();
  }
});

test('analytics reports completed parties and cookie client win rate', async () => {
  const store = new HandStore(':memory:');
  await store.saveHand({
    id: 'won-party', partyId: 'won-party', handNumber: 1, stage: 'showdown',
    players: [{ id: 'player-1', stack: 200 }, { id: 'player-2', stack: 0 }],
  });
  await store.saveHand({
    id: 'lost-party', partyId: 'lost-party', handNumber: 1, stage: 'showdown',
    players: [{ id: 'player-1', stack: 0 }, { id: 'player-2', stack: 200 }],
  });
  await store.recordAnalyticsVisit({ partyId: 'won-party', handId: 'won-party', playerId: 'player-1', clientCookie: 'Alice', ip: '1.1.1.1' }, 1_000);
  await store.recordAnalyticsVisit({ partyId: 'lost-party', handId: 'lost-party', playerId: 'player-1', clientCookie: 'Alice', ip: '1.1.1.1' }, 2_000);

  const access = (await store.getAnalyticsStats()).accesses[0];
  expect(access).toMatchObject({
    clientCookie: 'Alice',
    gamesPlayed: 2,
    partiesPlayed: 2,
    partiesWon: 1,
    dealsPlayed: 2,
    winPercent: 50,
  });
});

test('analytics separates names within the same stable player cookie', async () => {
  const store = new HandStore(':memory:');
  for (const [partyId, playerName, stack, at] of [
    ['party-a', 'You', 200, 1_000],
    ['party-b', 'yes table', 0, 2_000],
  ] as const) {
    await store.saveHand({
      id: partyId, partyId, handNumber: 1, stage: 'showdown',
      players: [{ id: 'player-1', stack }, { id: 'player-2', stack: stack ? 0 : 200 }],
    });
    await store.recordAnalyticsVisit({
      partyId, handId: partyId, playerId: 'player-1',
      clientCookie: 'stable-player-id', playerName, ip: '1.1.1.1',
    }, at);
  }

  const accesses = (await store.getAnalyticsStats()).accesses;
  expect(accesses).toHaveLength(2);
  expect(accesses).toEqual(expect.arrayContaining([
    expect.objectContaining({
      clientCookie: 'stable-player-id', playerName: 'You', dealsPlayed: 1,
      gamesPlayed: 1, winPercent: 100,
    }),
    expect.objectContaining({
      clientCookie: 'stable-player-id', playerName: 'yes table', dealsPlayed: 1,
      gamesPlayed: 1, winPercent: 0,
    }),
  ]));
});

test('analytics separates names while retaining latest screen data per name', async () => {
  const store = new HandStore(':memory:');
  const baseVisit = {
    partyId: 'party-1', handId: 'hand-1', playerId: 'player-1',
    clientCookie: 'stable-player-id', ip: '1.1.1.1',
    userAgent: 'Mozilla/5.0', deviceType: 'Desktop', platform: 'Win32',
  };
  await store.recordAnalyticsVisit({
    ...baseVisit, playerName: 'Bob', screenWidth: 2048, screenHeight: 1153,
    viewportWidth: 1287, viewportHeight: 719,
  }, 1_000);
  await store.recordAnalyticsVisit({
    ...baseVisit, playerName: 'Robert', screenWidth: 1536, screenHeight: 960,
    viewportWidth: 1287, viewportHeight: 719,
  }, 2_000);

  const accesses = (await store.getAnalyticsStats()).accesses;
  expect(accesses).toHaveLength(2);
  expect(accesses).toEqual(expect.arrayContaining([
    expect.objectContaining({
      clientCookie: 'stable-player-id',
      playerName: 'Bob',
      screenWidth: 2048,
      screenHeight: 1153,
    }),
    expect.objectContaining({
      clientCookie: 'stable-player-id',
      playerName: 'Robert',
      screenWidth: 1536,
      screenHeight: 960,
    }),
  ]));
});

test('analytics normalizes case and whitespace in player names', async () => {
  const store = new HandStore(':memory:');
  const visit = {
    partyId: 'party-1', handId: 'hand-1', playerId: 'player-1',
    clientCookie: 'stable-player-id',
  };
  await store.recordAnalyticsVisit({ ...visit, playerName: '  Yes   Table ' }, 1_000);
  await store.recordAnalyticsVisit({ ...visit, playerName: 'yes table' }, 2_000);

  const accesses = (await store.getAnalyticsStats()).accesses;
  expect(accesses).toHaveLength(1);
  expect(accesses[0]).toMatchObject({ playerName: 'yes table', visitDays: 1 });
});

test('analytics keeps one access row when cookie metadata changes', async () => {
  const store = new HandStore(':memory:');
  const baseVisit = {
    partyId: 'party-1', handId: 'hand-1', playerId: 'player-1',
    clientCookie: 'stable-player-id',
  };
  await store.recordAnalyticsVisit({
    ...baseVisit, ip: '176.77.153.250', userAgent: 'Mozilla/5.0',
    deviceType: 'Desktop', platform: 'Linux armv81', screenWidth: 1280,
  }, 1_000);
  await store.recordAnalyticsVisit({
    ...baseVisit, ip: '176.77.153.250', userAgent: 'Mozilla/5.0',
    deviceType: 'Desktop', platform: undefined,
  }, 2_000);

  const accesses = (await store.getAnalyticsStats()).accesses;
  expect(accesses).toHaveLength(1);
  expect(accesses[0]).toMatchObject({
    clientCookie: 'stable-player-id',
    platform: 'Linux armv81',
    screenWidth: 1280,
  });
});

test('analytics counts one visit per active calendar day for a browser', async () => {
  const store = new HandStore(':memory:');
  const visit = {
    partyId: 'party-1',
    handId: 'hand-1',
    playerId: 'player-1',
    clientCookie: 'stable-player-id',
  };
  await store.recordAnalyticsVisit(visit, Date.parse('2026-10-30T10:00:00.000Z'));
  await store.recordAnalyticsVisit(visit, Date.parse('2026-10-30T18:00:00.000Z'));
  await store.recordAnalyticsVisit(visit, Date.parse('2026-10-31T00:05:00.000Z'));

  const accesses = (await store.getAnalyticsStats()).accesses;
  expect(accesses).toHaveLength(1);
  expect(accesses[0]).toMatchObject({ visitDays: 2 });
  expect((await store.getAnalyticsStats()).totals.visitDays).toBe(2);
});

test('expired parties and their started lobbies are forgotten while active parties remain', async () => {
  const store = new HandStore(':memory:');
  await store.saveHand({
    id: 'expired-hand-1',
    partyId: 'expired-party',
    created: 1_000,
  });
  await store.saveHand({
    id: 'expired-hand-2',
    partyId: 'expired-party',
    created: 2_000,
  });
  await store.saveHand({
    id: 'active-hand',
    partyId: 'active-party',
    created: 1_000,
  });
  await store.recordGameActivity('active-party', 10_000);
  await store.saveLobby({
    id: 'expired-lobby',
    status: 'started',
    handId: 'expired-hand-1',
    created: 1_000,
  });

  await expect(store.deleteExpiredParties(5_000)).resolves.toEqual({
    partyIds: ['expired-party'],
    handIds: ['expired-hand-1', 'expired-hand-2'],
  });
  await expect(store.getHand('expired-hand-1')).resolves.toBeNull();
  await expect(store.getHand('expired-hand-2')).resolves.toBeNull();
  await expect(store.getLobby('expired-lobby')).resolves.toBeNull();
  await expect(store.getHand('active-hand')).resolves.toMatchObject({ id: 'active-hand' });
  await expect(store.getPartyLastActivity('active-party')).resolves.toBe(10_000);
});

test('session cleanup preserves historical analytics alongside active parties without double counting', async () => {
  const store = new HandStore(':memory:');
  for (const hand of [
    { id: 'old-1', partyId: 'old', created: 1_000, handNumber: 1, stage: 'preflop' },
    { id: 'old-2', partyId: 'old', created: 2_000, handNumber: 2, stage: 'showdown', partyFinishedEarly: true },
    { id: 'recent', partyId: 'recent', created: 100_000, handNumber: 1, stage: 'preflop' },
  ]) {
    await store.saveHand({
      ...hand,
      players: [{ id: 'p1', stack: 150 }, { id: 'p2', stack: 50 }],
      actions: [{ move: 'call' }],
    });
  }
  for (const [partyId, at] of [['old', 2_000], ['recent', 100_000]] as const) {
    await store.recordAnalyticsActivity(partyId, at);
    await store.recordAnalyticsActivity(partyId, at + 10_000);
    await store.recordAnalyticsVisit({
      partyId, handId: partyId === 'old' ? 'old-2' : 'recent', playerId: 'p1',
      clientCookie: 'browser-1', ip: '203.0.113.10', deviceType: 'Desktop',
    }, at);
  }
  const before = await store.getAnalyticsStats(150_000);
  expect(before.totals).toMatchObject({ deals: 3, parties: 2, visitDays: 1, activeMs: 80_000 });
  expect(before.accesses[0]).toMatchObject({ dealsPlayed: 3, partiesPlayed: 1, partiesWon: 1 });

  await store.deleteExpiredParties(50_000);
  expect(await store.getAnalyticsStats(150_000)).toEqual(before);
  expect(await store.listAllHands()).toHaveLength(1);
  expect(await store.getPartyLastActivity('old')).toBeUndefined();
  expect(await store.getHand('old-2')).toBeNull();

  await expect(store.deleteExpiredParties(50_000)).resolves.toEqual({ partyIds: [], handIds: [] });
  await store.deleteExpiredParties(120_000);
  expect(await store.listAllHands()).toEqual([]);
  expect(await store.getAnalyticsStats(150_000)).toEqual(before);
});

test('waiting lobbies are forgotten after their inactivity cutoff', async () => {
  const store = new HandStore(':memory:');
  await store.saveLobby({
    id: 'old-lobby',
    status: 'waiting',
    created: 1_000,
    lastActivity: 1_000,
  });
  await store.saveLobby({
    id: 'recent-lobby',
    status: 'waiting',
    created: 1_000,
    lastActivity: 10_000,
  });

  await expect(store.deleteExpiredWaitingLobbies(5_000)).resolves.toEqual(['old-lobby']);
  await expect(store.getLobby('old-lobby')).resolves.toBeNull();
  await expect(store.getLobby('recent-lobby')).resolves.toMatchObject({ id: 'recent-lobby' });
});
