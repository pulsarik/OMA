import { expect, test } from '@jest/globals';
import {
  aggressiveHandPercent,
  botStyle,
  buildWalletHistory,
  countPlayerCombinations,
  missedHighCount,
  niceWalletScale,
  type StatisticsHand,
} from '../client/src/partyStatistics';

test('builds readable chart scales with round vertical ticks', () => {
  expect(niceWalletScale([0, 6000])).toEqual({
    min: 0,
    max: 8000,
    ticks: [0, 2000, 4000, 6000, 8000],
  });
  expect(niceWalletScale([998, 1002])).toEqual({
    min: 996,
    max: 1004,
    ticks: [996, 998, 1000, 1002, 1004],
  });
  expect(niceWalletScale([1000])).toEqual({
    min: 980,
    max: 1020,
    ticks: [980, 990, 1000, 1010, 1020],
  });
});

const hands: StatisticsHand[] = [
  {
    handNumber: 2,
    players: [
      { id: 'P1', participated: true, highRank: 'straight' },
      { id: 'P2', participated: true, highRank: 'pair' },
    ],
    net: [{ id: 'P1', total: -25 }, { id: 'P2', total: 25 }],
    points: [{ id: 'P1', high: 0, low: 0 }, { id: 'P2', high: 25, low: 0 }],
    wallets: [{ id: 'P1', total: 1025 }, { id: 'P2', total: 975 }],
    actions: [{ playerId: 'P1', move: 'call' }, { playerId: 'P2', move: 'raise' }],
  },
  {
    handNumber: 1,
    players: [
      { id: 'P1', participated: true, highRank: 'flush' },
      { id: 'P2', participated: true, highRank: 'high card' },
    ],
    net: [{ id: 'P1', total: 50 }, { id: 'P2', total: -50 }],
    points: [{ id: 'P1', high: 50, low: 0 }, { id: 'P2', high: 0, low: 0 }],
    wallets: [{ id: 'P1', total: 1050 }, { id: 'P2', total: 950 }],
    actions: [{ playerId: 'P1', move: 'bet' }, { playerId: 'P2', move: 'fold' }],
  },
];

test('counts a hand once when the player bets or raises', () => {
  expect(aggressiveHandPercent('P1', hands)).toBe(50);
  expect(aggressiveHandPercent('P2', hands)).toBe(50);
});

test('builds wallet history in hand order with the pre-game balance', () => {
  expect(buildWalletHistory(['P1'], hands)).toEqual([{
    playerId: 'P1',
    points: [
      { handNumber: 0, wallet: 1000 },
      { handNumber: 1, wallet: 1050 },
      { handNumber: 2, wallet: 1025 },
    ],
  }]);
});

test('counts each high-hand combination and ignores pairs', () => {
  expect(countPlayerCombinations('P1', hands)).toMatchObject({
    straight: 1,
    flush: 1,
  });
  expect(countPlayerCombinations('P2', hands)).toMatchObject({
    straightFlush: 0,
    fourOfAKind: 0,
    fullHouse: 0,
    flush: 0,
    straight: 0,
    threeOfAKind: 0,
    twoPair: 0,
  });
});

test('counts best high hands that received no matching payout', () => {
  const missedHands: StatisticsHand[] = [
    {
      handNumber: 1,
      players: [
        { id: 'P1', participated: true, highRank: 'flush', lowRank: '6-4-3-2-1' },
        { id: 'P2', participated: true, highRank: 'straight', lowRank: '7-5-4-3-2' },
      ],
      points: [{ id: 'P1', high: 0, low: 0 }, { id: 'P2', high: 10, low: 10 }],
      net: [{ id: 'P1', total: -10 }, { id: 'P2', total: 10 }],
    },
    {
      handNumber: 2,
      players: [
        { id: 'P1', participated: true, highRank: 'straight', lowRank: '7-5-4-3-2' },
        { id: 'P2', participated: true, highRank: 'flush', lowRank: '6-4-3-2-1' },
      ],
      points: [{ id: 'P1', high: 10, low: 10 }, { id: 'P2', high: 0, low: 0 }],
      net: [{ id: 'P1', total: 10 }, { id: 'P2', total: -10 }],
    },
    {
      handNumber: 3,
      players: [
        { id: 'P1', participated: false, highRank: 'flush', lowRank: '6-4-3-2-1' },
        { id: 'P2', participated: true, highRank: 'straight', lowRank: '7-5-4-3-2' },
      ],
      points: [{ id: 'P1', high: 0, low: 0 }, { id: 'P2', high: 10, low: 10 }],
      net: [{ id: 'P1', total: 0 }, { id: 'P2', total: 0 }],
    },
  ];

  expect(missedHighCount('P1', missedHands)).toBe(2);
  expect(missedHighCount('P2', missedHands)).toBe(1);
});

test('classifies bots by their aggressive-hand share', () => {
  expect(botStyle('P1', hands)).toBe('aggressive');
  expect(botStyle('P1', hands.map((hand) => ({
    ...hand,
    actions: hand.actions?.filter((action) => action.playerId !== 'P1'),
  })))).toBe('cautious');
});

test('problem 1006: Dmitry wins the entire pot without missing his high', () => {
  const hand: StatisticsHand = {
    handNumber: 32,
    players: ['two pair', 'pair', 'pair', 'high card', 'pair', 'straight'].map((highRank, index) => ({
      id: `P${index + 1}`, participated: true, folded: index !== 5, highRank,
      ...(index === 5 ? { lowRank: '5-4-3-2-1' } : {}),
    })),
    points: [{ id: 'P6', high: 0, low: 0, uncontested: 160 }],
    net: [{ id: 'P6', total: 96 }],
  };
  expect(missedHighCount('P6', [hand])).toBe(0);
  // A folded player with an equally strong category still missed their high.
  hand.players[0].highRank = 'straight';
  expect(missedHighCount('P1', [hand])).toBe(1);
  expect(missedHighCount('P6', [hand])).toBe(0);
});

test('an uncalled return or a low payout does not hide a missed contested high', () => {
  const hand: StatisticsHand = {
    handNumber: 1,
    players: [
      { id: 'P1', participated: true, folded: false, highRank: 'straight' },
      { id: 'P2', participated: true, folded: false, highRank: 'straight' },
    ],
    points: [
      { id: 'P1', high: 0, low: 100, uncontested: 40 },
      { id: 'P2', high: 100, low: 0 },
    ],
    net: [{ id: 'P1', total: 10 }, { id: 'P2', total: -10 }],
  };
  expect(missedHighCount('P1', [hand])).toBe(1);
  expect(missedHighCount('P2', [hand])).toBe(0);
});
