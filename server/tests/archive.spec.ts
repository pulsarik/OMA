import { buildArchiveRows, buildArchiveStackHistory } from '../src/archive';
import { DealtHand, dealHand } from '../src/game';

function showdown(id: string, partyId: string, handNumber: number, created: number, replayCode: string) {
  const hand = dealHand(3, handNumber, ['Alice', 'Bot 1', 'Bot 2'], [false, true, true], replayCode) as DealtHand;
  hand.id = id;
  hand.partyId = partyId;
  hand.handNumber = handNumber;
  hand.created = created;
  hand.stage = 'showdown';
  hand.players[0].stack = 1_000;
  hand.players[1].stack = 0;
  hand.players[2].stack = 0;
  hand.players[1].folded = true;
  hand.players[2].folded = true;
  hand.actions = [{ playerId: hand.players[0].id, move: 'check', stage: 'showdown', at: created + 30_000 }];
  return hand;
}

test('archive summarizes parties and returns newest games first', () => {
  const firstHand = showdown('hand-1', 'party-1', 1, 1_000, 'ABC123');
  const secondHand = showdown('hand-2', 'party-1', 2, 61_000, 'ABC123');
  const otherParty = showdown('hand-3', 'party-2', 1, 121_000, 'XYZ987');

  const rows = buildArchiveRows([firstHand, otherParty, secondHand]);

  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({
    partyId: 'party-2',
    date: 121_000,
    bots: 2,
    humans: 1,
    players: 3,
    hands: 1,
    finished: true,
    replayCode: 'XYZ987',
  });
  expect(rows[1]).toMatchObject({
    partyId: 'party-1',
    date: 1_000,
    hands: 2,
    completedHands: 2,
    finished: true,
    replayCode: 'ABC123',
  });
  expect(rows[1].durationMinutes).toBeCloseTo(1.5);
  expect(Object.values(rows[1].combinations).reduce((sum, count) => sum + count, 0)).toBe(6);
});

test('archive counts the best combination of folded players too', () => {
  const hand = showdown('hand-1', 'party-1', 1, 1_000, 'ABC123');
  hand.fullCommunity = ['Kc', 'Kd', '5h', '9s', '2h'];
  hand.community = [...hand.fullCommunity];
  hand.players[0].hole = ['As', 'Qd', '7c', '6d'];
  hand.players[1].hole = ['Kh', 'Ks', 'Jc', 'Tc'];
  hand.players[2].hole = ['9h', '9d', 'Qc', '8c'];

  expect(buildArchiveRows([hand])[0].combinations).toEqual({
    straightFlush: 0,
    fourOfAKind: 1,
    fullHouse: 1,
    flush: 0,
    straight: 0,
    threeOfAKind: 0,
    twoPair: 0,
    pair: 1,
    highCard: 0,
  });
});

test('archive keeps unfinished hands and marks the game as incomplete', () => {
  const hand = dealHand(2, 1, ['Alice', 'Bot'], [false, true], 'ABC123') as DealtHand;
  hand.stage = 'preflop';
  hand.created = 1_000;
  hand.actions = [{ playerId: hand.players[0].id, move: 'call', stage: 'preflop', at: 91_000 }];

  expect(buildArchiveRows([hand])[0]).toMatchObject({
    hands: 1,
    finished: false,
    lowPercent: null,
    completedHands: 0,
    handsWithLow: 0,
    durationMinutes: 1,
    replayCode: 'ABC123',
  });
});

test('archive duration pauses after one minute without activity', () => {
  const hand = dealHand(2, 1, ['Alice', 'Bot'], [false, true], 'ABC123') as DealtHand;
  hand.stage = 'preflop';
  hand.created = 1_000;
  hand.actions = [
    { playerId: hand.players[0].id, move: 'call', stage: 'preflop', at: 11_000 },
    { playerId: hand.players[1].id, move: 'check', stage: 'preflop', at: 7_211_000 },
    { playerId: hand.players[0].id, move: 'check', stage: 'preflop', at: 7_271_000 },
  ];

  expect(buildArchiveRows([hand])[0].durationMinutes).toBeCloseTo(130 / 60);
});

test('archive includes unfinished deals alongside completed ones in the same game', () => {
  const completed = showdown('hand-1', 'party-1', 1, 1_000, 'ABC123');
  const inProgress = dealHand(3, 2, ['Alice', 'Bot 1', 'Bot 2'], [false, true, true], 'ABC123') as DealtHand;
  inProgress.id = 'hand-2';
  inProgress.partyId = 'party-1';
  inProgress.handNumber = 2;
  inProgress.created = 61_000;
  inProgress.actions = [{ playerId: inProgress.players[0].id, move: 'call', stage: 'preflop', at: 91_000 }];

  expect(buildArchiveRows([completed, inProgress])[0]).toMatchObject({
    hands: 2,
    finished: false,
    durationMinutes: 1.5,
    lowPercent: expect.any(Number),
    replayCode: 'ABC123',
  });
});

test('archive stack history includes human starting and settled stacks only', () => {
  const first = dealHand(2, 1, ['Alice', 'Bot'], [false, true], 'ABC123') as DealtHand;
  first.id = 'stack-1';
  first.partyId = 'stack-party';
  first.created = 1_000;
  first.stage = 'showdown';
  first.players[0].stack = 950;
  first.players[1].stack = 950;
  first.players[1].folded = true;
  first.totalContributions = { [first.players[0].id]: 50, [first.players[1].id]: 50 };
  first.potCoins = 100;

  const second = dealHand(2, 2, ['Alice', 'Bot'], [false, true], 'ABC123') as DealtHand;
  second.id = 'stack-2';
  second.partyId = first.partyId;
  second.created = 1_000;
  second.handNumber = 2;
  second.stage = 'showdown';
  second.replayOfHandId = first.id;
  second.replayCount = 1;
  second.partyRestarted = true;
  second.players[0].stack = 950;
  second.players[0].folded = true;
  second.players[1].stack = 850;
  second.totalContributions = { [second.players[0].id]: 100, [second.players[1].id]: 100 };
  second.potCoins = 200;

  const unfinished = dealHand(2, 3, ['Alice', 'Bot'], [false, true], 'ABC123') as DealtHand;
  unfinished.id = 'stack-3';
  unfinished.partyId = first.partyId;
  unfinished.created = 1_000;
  unfinished.handNumber = 3;

  expect(buildArchiveStackHistory([unfinished, second, first])).toEqual({
    completedHands: 2,
    durationMinutes: 0,
    replays: [{ handNumber: 2, life: 1 }],
    partyBoundaries: [{ handNumber: 2 }],
    series: [{
      id: 'human-1',
      name: 'Alice',
      points: [
        { handNumber: 0, stack: 1000 },
        { handNumber: 1, stack: 1050 },
        { handNumber: 2, stack: 950 },
      ],
    }],
  });

  const multiplayer = dealHand(3, 1, ['Alice', 'Bob', 'Bot'], [false, false, true], 'XYZ789') as DealtHand;
  expect(buildArchiveStackHistory([multiplayer]).series.map(({ id, name }) => ({ id, name }))).toEqual([
    { id: 'human-1', name: undefined },
    { id: 'human-2', name: undefined },
  ]);
});

test('archive keeps linked hands together when their party IDs differ', () => {
  const firstHand = showdown('hand-1', 'party-1', 1, 1_000, 'ABC123');
  const nextHand = showdown('hand-2', 'party-2', 2, 61_000, 'ABC123');
  nextHand.previousHandId = firstHand.id;

  const rows = buildArchiveRows([firstHand, nextHand]);

  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    partyId: 'party-1',
    hands: 2,
    replayCode: 'ABC123',
  });
});

test('archive does not merge unrelated games that share a replay code', () => {
  const firstGame = showdown('hand-1', 'party-1', 1, 1_000, 'ABC123');
  const secondGame = showdown('hand-2', 'party-2', 1, 2_000, 'ABC123');

  expect(buildArchiveRows([firstGame, secondGame])).toHaveLength(2);
});

test('archive treats an approved early finish as a completed game', () => {
  const hand = showdown('hand-1', 'party-1', 1, 1_000, 'ABC123');
  hand.players[1].stack = 500;
  hand.partyFinishedEarly = true;

  expect(buildArchiveRows([hand])[0]).toMatchObject({
    finished: true,
    replayCode: 'ABC123',
  });
});

test('archive treats a game as completed when every human has been eliminated', () => {
  const elimination = showdown('hand-1', 'party-1', 1, 1_000, 'ABC123');
  elimination.players[0].stack = 0;
  elimination.players[0].folded = true;
  elimination.players[1].stack = 600;
  elimination.players[2].stack = 400;

  const botsPlaying = dealHand(3, 2, ['Alice', 'Bot 1', 'Bot 2'], [false, true, true], 'ABC123') as DealtHand;
  botsPlaying.id = 'hand-2';
  botsPlaying.partyId = elimination.partyId;
  botsPlaying.handNumber = 2;
  botsPlaying.previousHandId = elimination.id;
  botsPlaying.players[0].stack = 0;
  botsPlaying.players[0].folded = true;

  expect(buildArchiveRows([elimination, botsPlaying])[0]).toMatchObject({
    hands: 2,
    finished: true,
  });

  const restarted = dealHand(3, 3, ['Alice', 'Bot 1', 'Bot 2'], [false, true, true], 'ABC123') as DealtHand;
  restarted.id = 'hand-3';
  restarted.partyId = elimination.partyId;
  restarted.handNumber = 3;
  restarted.previousHandId = botsPlaying.id;
  restarted.partyRestarted = true;

  expect(buildArchiveRows([elimination, botsPlaying, restarted])[0]).toMatchObject({
    hands: 3,
    finished: false,
  });
});

test('archive counts low-winning hands once even when multiple players tie', () => {
  const low = dealHand(2, 1) as DealtHand;
  low.id = 'low-hand';
  low.partyId = 'low-party';
  low.stage = 'showdown';
  low.fullCommunity = ['3c', '4d', '5h', 'Ks', 'Qh'];
  low.community = [...low.fullCommunity];
  low.players[0].hole = ['As', '2s', 'Jc', 'Tc'];
  low.players[1].hole = ['Ah', '2h', 'Jd', 'Td'];
  low.totalContributions = { P1: 50, P2: 50 };
  low.potCoins = 100;

  const noLow = dealHand(2, 2) as DealtHand;
  noLow.id = 'no-low-hand';
  noLow.partyId = low.partyId;
  noLow.handNumber = 2;
  noLow.stage = 'showdown';
  noLow.fullCommunity = ['Kc', 'Qd', 'Jh', '9s', '8h'];
  noLow.community = [...noLow.fullCommunity];

  const unfinished = dealHand(2, 3) as DealtHand;
  unfinished.partyId = low.partyId;
  unfinished.handNumber = 3;

  expect(buildArchiveRows([low, noLow, unfinished])[0]).toMatchObject({
    hands: 3,
    lowWins: 1,
    lowPercent: 50,
    completedHands: 2,
    handsWithLow: 1,
  });
  expect(buildArchiveRows([noLow])[0].lowWins).toBe(0);
  expect(buildArchiveRows([unfinished])[0].lowWins).toBe(0);
});

test('archive includes folded low hands in the percentage without counting them as wins', () => {
  const hand = dealHand(3, 1) as DealtHand;
  hand.stage = 'showdown';
  hand.fullCommunity = ['3c', '4d', '5h', 'Ks', 'Qh'];
  hand.community = [...hand.fullCommunity];
  hand.players[0].hole = ['Kc', 'Kd', 'Jc', 'Tc'];
  hand.players[1].hole = ['As', '2s', 'Jh', 'Th'];
  hand.players[2].hole = ['Ah', '2h', 'Jd', 'Td'];
  hand.players[1].folded = true;
  hand.players[2].folded = true;

  expect(buildArchiveRows([hand])[0]).toMatchObject({
    lowPercent: 100,
    completedHands: 1,
    handsWithLow: 1,
    lowWins: 0,
  });
});
