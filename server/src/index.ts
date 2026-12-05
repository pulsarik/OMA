import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { WebSocket, WebSocketServer } from 'ws';
import HandStore from './handStore';
import { sharingRouter } from './sharing';
import { visitCountry, visitSource } from './visitAttribution';
import { botMove } from './bot';
import { createTrainingAdvice } from './trainingAdvice';
import { AdvisedTurns } from './advisedTurns';
import { mcpRouter, TableInput } from './mcp';
import { canUseInvitation, newInvitation } from './invitations';
import { createVoiceJoinToken, voiceConfigFromEnv } from './voice';
import { emailProblem, problemEmailConfig } from './problemEmail';
import { ILLUSTRATED_CAPITAL_SLUGS } from './generated/illustratedCapitals';
import {
  Lobby,
    LobbyMode,
  LobbyMember,
  WORLD_CAPITALS,
  firstOpenLobbySeat,
  lobbyBotName,
  lobbyName,
  normalizeLobbySeats,
  seatedLobbyMembers,
  isLobbyExpired,
  requiresLobbyPin,
  LOBBY_WAIT_MS,
  preparedLobby,
  publicTableStatus,
} from './lobby';
import {
  areAllHumanPlayersEliminated,
  MAX_RAISES_PER_STREET,
  MAX_REPLAYS_PER_MATCH,
  PlayerMove,
  POT_COINS,
  currentPotBreakdown,
  STARTING_STACK,
  dealHand,
  dealHandFromCode,
  evaluateOmahaHiLo,
  evaluatePlayerCombo,
  isPlayerStillInParty,
  isPartyFinished,
  nextPartyHand,
  netResultsAfterPayout,
  normalizeReplayCode,
  normalizeHand,
  recordPlayerMove,
  replayHandSeed,
  replayHandLayout,
  sharedHandComparison,
  nameSharedPlayer,
  stacksAfterPayout,
  visibleCommunity,
} from './game';
import { diagnosticPlayerSnapshot } from './problemSnapshot';
import { commentaryConfig } from './commentary/providers';
import { CommentaryService } from './commentary/service';
import { commentaryLog } from './commentary/diagnostics';
import { createCommentaryEvent } from './commentary/events';
import { commentaryPreference, CommentaryPreference } from './commentary/types';
import { activeDurationMinutes, buildArchiveStackHistory } from './archive';
import {
  ConnectionContext,
  receivesHandUpdate,
  receivesOpenLobbies,
  receivesPublicDeal,
} from './connectionContext';

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const store = new HandStore(process.env.DATA_FILE || path.join(process.cwd(), 'data', 'hands.sqlite'));
const continuationLocks = new Map<string, Promise<any>>();
const botTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();
const humanTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();
const handTurnLocks = new Map<string, Promise<void>>();
const playerMoveCommands = new Map<string, Promise<{
  hand: any;
  player: any;
  duplicate: boolean;
  suppressCommentary: boolean;
}>>();
const advisedHumanTurns = new AdvisedTurns();
const lobbyConnections = new Map<WebSocket, { lobbyId: string; memberId: string }>();
const playerConnections = new Map<WebSocket, {
  handId: string;
  partyId: string;
  playerId: string;
  visitId: number;
}>();
const connectionContexts = new Map<WebSocket, ConnectionContext>();
const commentaryPreferences = new Map<WebSocket, CommentaryPreference>();
const commentator = new CommentaryService(commentaryConfig(), store, event => {
  const listeners: Array<{ preference: CommentaryPreference; send: (message: any) => void }> = [];
  playerConnections.forEach((connection, socket) => {
    const preference = commentaryPreferences.get(socket);
    if (preference && connection.handId === event.handId && connection.partyId === event.partyId
      && socket.readyState === WebSocket.OPEN) {
      listeners.push({ preference, send: data => socket.send(JSON.stringify({ type: 'commentary_ready', data })) });
    }
  });
  return listeners;
});
commentaryLog('Commentary configured', { enabled: commentator.enabled, voiceEnabled: commentator.voiceEnabled });

function commentOnHandAction(hand: any) {
  if (!commentator.enabled) return;
  try {
    const event = createCommentaryEvent(hand);
    if (event) void commentator.consider(event, async () => {
      if (!event.stage) return true;
      const current = await store.getHand(event.handId);
      return Boolean(current && current.stage === event.stage && !current.partyFinishedEarly && !current.nextHandId);
    }).catch(() => console.warn('Commentary skipped'));
    else if (hand.stage === 'showdown') commentaryLog('Commentary skipped', { eventId: `${hand.id}:complete`, handNumber: hand.handNumber,
      reason: hand.isReplay ? 'replay' : hand.partyFinishedEarly ? 'early_finish' : 'no_eligible_facts' });
  } catch { console.warn('Commentary result unavailable'); }
}
const partyLiveSummaryCache = new Map<string, {
  revisionKey: string;
  summary: {
    totals: Array<{ id: string; total: number }>;
    completedHandCount: number;
  };
}>();
const partyScoreCache = new Map<string, {
  revisionKey: string;
  score: Promise<any>;
}>();
const MAX_PARTY_CACHE_ENTRIES = 100;
function setBoundedPartyCache<T>(cache: Map<string, T>, partyId: string, value: T) {
  cache.delete(partyId);
  cache.set(partyId, value);
  while (cache.size > MAX_PARTY_CACHE_ENTRIES) {
    const oldestPartyId = cache.keys().next().value as string | undefined;
    if (!oldestPartyId) break;
    cache.delete(oldestPartyId);
  }
}
const lobbyLocks = new Map<string, Promise<any>>();
const BOT_THINK_MS = Math.max(0, Number(process.env.BOT_THINK_MS) || 1000);
const HUMAN_TURN_MS = Math.max(1_000, Number(process.env.HUMAN_TURN_MS) || 45_000);
// Zero disables session expiry while preserving the session message shape.
const SESSION_EXPIRE_MS = 0;
const SESSION_WARNING_MS = 0;
const lobbyWaitMs = Math.max(1_000, Number(process.env.LOBBY_WAIT_MS) || LOBBY_WAIT_MS);
const ADMIN_API_TOKEN = process.env.ADMIN_API_TOKEN;
const voiceConfig = voiceConfigFromEnv();
const problemEmailDeliveryConfig = problemEmailConfig(process.env);
if (process.env.PROBLEM_EMAIL_TO && !problemEmailDeliveryConfig) {
  console.warn('Problem email delivery is disabled: Gmail credentials are not configured');
} else if (problemEmailDeliveryConfig) {
  console.info('Problem email delivery is configured');
}

const MAX_FAILED_PIN_ATTEMPTS = 5;
const staticDir = [
  process.env.STATIC_DIR,
  path.resolve(process.cwd(), 'demo/client/dist'),
  path.resolve(__dirname, '../../demo/client/dist'),
].find((candidate): candidate is string => Boolean(candidate && fs.existsSync(candidate)));

const REPLAY_CODE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function randomReplayCode() {
  const letters = Array.from({ length: 3 }, () => (
    REPLAY_CODE_LETTERS[crypto.randomInt(REPLAY_CODE_LETTERS.length)]
  )).join('');
  return `${letters}${String(crypto.randomInt(1000)).padStart(3, '0')}`;
}

type BuildInfo = {
  commit?: string;
  buildTimeGmt?: string;
};

function formatGmt(date: Date) {
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' GMT');
}

function readBuildInfo(): BuildInfo {
  const file = path.resolve(__dirname, '../build-info.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

const buildInfo = readBuildInfo();
const commitSha = process.env.RENDER_GIT_COMMIT || process.env.COMMIT_SHA || buildInfo.commit || 'dev';
const buildTimeGmt = process.env.BUILD_TIME_GMT || buildInfo.buildTimeGmt || formatGmt(new Date());

const publicOrigin = new URL(process.env.PUBLIC_ORIGIN || 'https://omahahilopoker.com').origin;
if (!publicOrigin.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(publicOrigin)) {
  throw new Error('PUBLIC_ORIGIN must use HTTPS (except local development)');
}
const proxyHops = Number(process.env.MCP_TRUST_PROXY_HOPS || 0);
if (!Number.isInteger(proxyHops) || proxyHops < 0 || proxyHops > 5) throw new Error('Invalid MCP_TRUST_PROXY_HOPS');
if (proxyHops) app.set('trust proxy', proxyHops);
// Mount before the legacy wildcard CORS middleware and general JSON parser.
app.use('/mcp', mcpRouter({ create: createAssistantTable, status: assistantTableStatus }, publicOrigin, {
  allowedOrigins: (process.env.MCP_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean),
}));
app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  next();
});

function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!ADMIN_API_TOKEN || req.get('authorization') === `Bearer ${ADMIN_API_TOKEN}`) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized' });
}

app.use('/api/shares', sharingRouter(store));

function requireContinuationAccess(ws: WebSocket, hand: any, message: any) {
  const connection = playerConnections.get(ws);
  if (connection?.partyId === (hand.partyId ?? hand.id)) return;
  if (!ADMIN_API_TOKEN || message.adminToken === ADMIN_API_TOKEN) return;
  throw new Error('unauthorized continuation');
}

function requireNewDealAccess(ws: WebSocket, hand: any, message: any) {
  requireContinuationAccess(ws, hand, message);
  const connection = playerConnections.get(ws);
  if (
    connection
    && !isPlayerStillInParty({ stack: stacksAfterPayout(hand).get(connection.playerId) ?? 0 })
  ) {
    throw new Error('player is eliminated');
  }
}

app.get(/^\/ru\/(rules|starting-hands|omaha-vs-holdem|how-to-play|hand-replay|statistics|poker-hints)(?:\/index\.html)?\/?$/, (req, res) => {
  res.redirect(302, req.url.replace('/ru/', '/'));
});

if (staticDir) {
  // Serve generated public HTML directly; do not redirect extensionless canonicals.
  app.get('/index.html', (req, res) => {
    res.redirect(301, '/' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''));
  });
  app.get(/^\/(?:ru\/)?(?:ai|rules|starting-hands|omaha-vs-holdem|how-to-play|hand-replay|statistics|poker-hints)(?:\/index\.html)?\/?$/, (req, res) => {
    const canonicalPath = req.path.replace(/(?:\/index\.html)?\/?$/, '');
    if (req.path !== canonicalPath) {
      res.redirect(301, canonicalPath + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''));
      return;
    }
    res.sendFile(path.join(staticDir, canonicalPath, 'index.html'));
  });
  app.use(['/player', '/lobby', '/share', '/debug', '/admin.html'], (_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, follow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.static(staticDir));
}

async function withHandTurnLock<T>(handId: string, operation: () => Promise<T>) {
  const previous = handTurnLocks.get(handId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.catch(() => undefined).then(() => gate);
  handTurnLocks.set(handId, queued);
  await previous.catch(() => undefined);

  try {
    return await operation();
  } finally {
    release();
    if (handTurnLocks.get(handId) === queued) handTurnLocks.delete(handId);
  }
}

function prepareHumanTurnClock(hand: any, reset = false) {
  const previousDeadline = hand.turnDeadline;
  const previousPlayerId = hand.turnDeadlinePlayerId;
  const previousDuration = hand.turnDurationMs;
  const hasBot = hand.players.some((player: any) => player.isBot);

  const current = hand.players.find((player: any) => player.id === hand.currentPlayerId);
  const waitingForEntry = Boolean(
    hand.previousHandId
    && current
    && !current.isBot
    && !(hand.enteredPlayerIds ?? []).includes(current.id)
  );
  if (hasBot || hand.stage === 'showdown' || !current || current.isBot || waitingForEntry) {
    delete hand.turnDeadline;
    delete hand.turnDeadlinePlayerId;
    delete hand.turnDurationMs;
  } else if (
    reset
    || hand.turnDeadlinePlayerId !== current.id
    || !Number.isFinite(hand.turnDeadline)
  ) {
    hand.turnDurationMs = HUMAN_TURN_MS;
    hand.turnDeadline = Date.now() + HUMAN_TURN_MS;
    hand.turnDeadlinePlayerId = current.id;
  } else {
    hand.turnDurationMs = HUMAN_TURN_MS;
  }

  return previousDeadline !== hand.turnDeadline
    || previousPlayerId !== hand.turnDeadlinePlayerId
    || previousDuration !== hand.turnDurationMs;
}

function prepareDealAudit(hand: any) {
  let changed = false;
  if (typeof hand.dealAuditNonce !== 'string' || !hand.dealAuditNonce) {
    hand.dealAuditNonce = crypto.randomBytes(32).toString('hex');
    changed = true;
  }
  const commitment = crypto.createHash('sha256')
    .update(`${hand.dealCode}:${hand.dealAuditNonce}`)
    .digest('hex');
  if (hand.dealCommitment !== commitment) {
    hand.dealCommitment = commitment;
    changed = true;
  }
  return changed;
}

function clearBotTurnTimer(handId: string) {
  const timer = botTurnTimers.get(handId);
  if (timer) clearTimeout(timer);
  botTurnTimers.delete(handId);
}

function clearHumanTurnTimer(handId: string) {
  const timer = humanTurnTimers.get(handId);
  if (timer) clearTimeout(timer);
  humanTurnTimers.delete(handId);
}

function scheduleBotTurns(handId: string) {
  if (botTurnTimers.has(handId)) return;

  const timer = setTimeout(async () => {
    let shouldScheduleNext = false;
    try {
      await withHandTurnLock(handId, async () => {
        const hand = await store.getHand(handId);
        if (!hand) return;
        normalizeHand(hand);
        if (hand.botAutomationStopped) return;
        if (hand.stage === 'showdown') {
          prepareHumanTurnClock(hand);
          await store.updateHand(hand);
          broadcastHandUpdated(hand);
          shouldScheduleNext = true;
          return;
        }

        const current = hand.players.find((player: any) => player.id === hand.currentPlayerId);
        if (!current?.isBot || current.folded || current.stack <= 0) return;

        const decision = botMove(hand, current);
        recordPlayerMove(hand, current.id, decision.move, decision.amount, undefined, decision.reason);
        prepareHumanTurnClock(hand, true);
        await store.updateHand(hand);
        await store.recordGameActivity(hand.partyId ?? hand.id);
        broadcastHandUpdated(hand);
        commentOnHandAction(hand);
        shouldScheduleNext = true;
      });
    } catch (error) {
      console.error('bot turn failed', error);
      shouldScheduleNext = true;
    } finally {
      if (botTurnTimers.get(handId) === timer) {
        botTurnTimers.delete(handId);
      }
      if (shouldScheduleNext) void scheduleTurnTimers(handId);
    }
  }, BOT_THINK_MS);

  timer.unref();
  botTurnTimers.set(handId, timer);
}

function scheduleHumanTurn(hand: any) {
  const handId = hand.id;
  if (humanTurnTimers.has(handId)) return;
  const expectedDeadline = hand.turnDeadline;
  const expectedPlayerId = hand.turnDeadlinePlayerId;
  if (!Number.isFinite(expectedDeadline) || !expectedPlayerId) return;

  const delay = Math.min(Math.max(expectedDeadline - Date.now(), 0), 2_147_483_647);
  const timer = setTimeout(async () => {
    try {
      await withHandTurnLock(handId, async () => {
        const latest = await store.getHand(handId);
        if (!latest) return;
        normalizeHand(latest);
        const current = latest.players.find((player: any) => player.id === latest.currentPlayerId);
        if (
          latest.stage === 'showdown'
          || !current
          || current?.isBot
          || latest.turnDeadline !== expectedDeadline
          || latest.turnDeadlinePlayerId !== expectedPlayerId
          || Date.now() < expectedDeadline
        ) return;

        const canCheck = (latest.roundBets?.[current.id] ?? 0) >= (latest.currentBet ?? 0);
        const suppressCommentary = advisedHumanTurns.consume(latest, current.id);
        recordPlayerMove(latest, current.id, canCheck ? 'check' : 'fold');
        prepareHumanTurnClock(latest, true);
        await store.updateHand(latest);
        broadcastHandUpdated(latest);
        if (!suppressCommentary) commentOnHandAction(latest);
      });
    } catch (error) {
      console.error('human turn timeout failed', error);
    } finally {
      if (humanTurnTimers.get(handId) === timer) humanTurnTimers.delete(handId);
      void scheduleTurnTimers(handId);
    }
  }, delay);
  timer.unref();
  humanTurnTimers.set(handId, timer);
}

async function scheduleTurnTimers(handId: string) {
  const hand = await store.getHand(handId);
  if (!hand) {
    clearBotTurnTimer(handId);
    clearHumanTurnTimer(handId);
    return;
  }
  normalizeHand(hand);
  if (hand.botAutomationStopped) {
    clearBotTurnTimer(handId);
    clearHumanTurnTimer(handId);
    return;
  }
  const auditChanged = prepareDealAudit(hand);
  const clockChanged = prepareHumanTurnClock(hand);
  if (auditChanged || clockChanged) {
    await store.updateHand(hand);
    broadcastHandUpdated(hand);
  }

  const current = hand.players.find((player: any) => player.id === hand.currentPlayerId);
  if (hand.stage === 'showdown' || !current) {
    clearBotTurnTimer(handId);
    clearHumanTurnTimer(handId);
  } else if (current.isBot) {
    clearHumanTurnTimer(handId);
    scheduleBotTurns(handId);
  } else {
    clearBotTurnTimer(handId);
    scheduleHumanTurn(hand);
  }
}

async function recoverTurnTimers() {
  const handIds = await store.listActiveHandIds();
  for (const handId of handIds) await scheduleTurnTimers(handId);
}

function connectedPlayerIds(handId: string) {
  const connected = new Set<string>();
  playerConnections.forEach((connection, client) => {
    if (connection.handId === handId && client.readyState === WebSocket.OPEN) {
      connected.add(connection.playerId);
    }
  });
  return connected;
}

function publicHandState(hand: any) {
  normalizeHand(hand);
  const connectedPlayers = connectedPlayerIds(hand.id);
  return {
    id: hand.id,
    partyId: hand.partyId,
    partyCode: hand.partyCode,
    replayCode: hand.replayCode,
    isReplay: Boolean(hand.isReplay),
    handCode: hand.handCode,
    dealCommitment: hand.dealCommitment,
    dealCode: hand.stage === 'showdown' ? hand.dealCode : undefined,
    dealAuditNonce: hand.stage === 'showdown' ? hand.dealAuditNonce : undefined,
    handNumber: hand.handNumber,
    revision: hand.revision ?? 0,
    replayOfHandId: hand.replayOfHandId,
    potCoins: hand.potCoins ?? POT_COINS,
    potBreakdown: currentPotBreakdown(hand),
    totalContributions: hand.totalContributions,
    currentBet: hand.currentBet ?? 0,
    roundBets: hand.roundBets ?? {},
    raiseCount: hand.raiseCount ?? 0,
    replayCount: hand.replayCount ?? 0,
    maxReplays: MAX_REPLAYS_PER_MATCH,
    lastFullRaise: hand.lastFullRaise,
    actedSinceLastFullRaise: hand.actedSinceLastFullRaise ?? [],
    blinds: hand.blinds,
    stage: hand.stage ?? 'showdown',
    currentPlayerId: hand.currentPlayerId,
    turnDeadline: hand.turnDeadline,
    turnDurationMs: hand.turnDurationMs,
    community: visibleCommunity(hand),
    players: hand.players.map((p: any) => ({
      id: p.id,
      name: p.name,
      isBot: Boolean(p.isBot),
      botStyle: p.botStyle,
      connected: p.isBot ? undefined : connectedPlayers.has(p.id),
      stack: p.stack,
      folded: Boolean(p.folded),
      public: true,
    })),
    revealVotes: hand.revealVotes ?? [],
    cardsRevealed: Boolean(hand.cardsRevealed),
    nextHandId: hand.nextHandId,
    nextReplayHandId: hand.nextReplayHandId,
    result: hand.cardsRevealed ? evaluateOmahaHiLo(hand) : undefined,
    actions: hand.actions ?? [],
  };
}

function playerLinks(hand: any) {
  return hand.players.map((p: any) => ({
    id: p.id,
    name: p.name,
    isBot: Boolean(p.isBot),
    url: `/player/${hand.id}/${p.id}/${p.token}`,
  }));
}

function showdownSummary(hand: any) {
  if (hand.stage !== 'showdown') return undefined;

  const result = evaluateOmahaHiLo(hand);
  if (!result) return undefined;

  return {
    potCoins: result.potCoins,
    highWinners: result.highWinners,
    lowWinners: result.lowWinners,
    noLow: result.noLow,
    sidePots: result.sidePots,
    points: result.points,
  };
}

async function computePartyScore(hand: any) {
  normalizeHand(hand);
  const partyHands = await store.listHandsByParty(hand.partyId);
  const hands = partyHands
    .map((partyHand: any) => normalizeHand(partyHand))
    .sort((a: any, b: any) => (a.handNumber ?? 1) - (b.handNumber ?? 1) || (a.created ?? 0) - (b.created ?? 0));
  const handsById = new Map(hands.map((partyHand: any) => [partyHand.id, partyHand]));

  const latestHand = hands[hands.length - 1] ?? hand;
  const totals = stacksAfterPayout(latestHand);

  const handScores = hands.map((partyHand: any, index: number) => {
    const replaySource = partyHand.replayOfHandId
      ? handsById.get(partyHand.replayOfHandId)
      : undefined;
    const startingStacks = partyHand.initialStacks
      ? new Map<string, number>(Object.entries(partyHand.initialStacks))
      : partyHand.partyRestarted
      ? new Map<string, number>(partyHand.players.map((player: any) => [player.id, STARTING_STACK]))
      : replaySource
      ? new Map<string, number>(replaySource.players.map((player: any) => [player.id, player.stack]))
      : index > 0
        ? stacksAfterPayout(hands[index - 1])
        : new Map<string, number>(partyHand.players.map((player: any) => [player.id, STARTING_STACK]));
    const result = partyHand.stage === 'showdown' ? evaluateOmahaHiLo(partyHand) : undefined;
    return {
      id: partyHand.id,
      handCode: partyHand.handCode,
      handNumber: partyHand.handNumber,
      partyRestarted: Boolean(partyHand.partyRestarted),
      stage: partyHand.stage,
      replayOfHandId: partyHand.replayOfHandId,
      replayCount: partyHand.replayCount ?? 0,
      durationMinutes: activeDurationMinutes([partyHand]),
      players: partyHand.players.map((player: any) => {
        const resultPlayer = result?.players.find((candidate: any) => candidate.id === player.id);
        return {
          id: player.id,
          botStyle: player.botStyle,
          folded: Boolean(player.folded),
          participated: (startingStacks.get(player.id) ?? 0) > 0,
          highRank: resultPlayer?.highRank,
          lowRank: resultPlayer?.lowRank,
        };
      }),
      points: result?.points ?? [],
      net: result ? netResultsAfterPayout(partyHand, startingStacks) : [],
      wallets: result
        ? [...stacksAfterPayout(partyHand).entries()].map(([id, total]) => ({ id, total }))
        : [],
      actions: (partyHand.actions ?? []).map((action: any) => ({
        playerId: action.playerId,
        move: action.move,
      })),
    };
  });

  return {
    partyId: hand.partyId,
    partyCode: hand.partyCode,
    replayCode: hand.replayCode,
    isReplay: Boolean(hand.isReplay),
    hands: handScores,
    totals: [...totals.entries()].map(([id, total]) => ({ id, total })),
  };
}

async function partyScore(hand: any) {
  normalizeHand(hand);
  const partyId = hand.partyId ?? hand.id;
  const revisionKey = `${hand.id}:${hand.revision ?? 0}`;
  const cached = partyScoreCache.get(partyId);
  if (cached?.revisionKey === revisionKey) return cached.score;

  const score = computePartyScore(hand).catch((error) => {
    if (partyScoreCache.get(partyId)?.score === score) partyScoreCache.delete(partyId);
    throw error;
  });
  setBoundedPartyCache(partyScoreCache, partyId, { revisionKey, score });
  return score;
}

async function partyLiveSummary(hand: any) {
  normalizeHand(hand);
  const partyId = hand.partyId ?? hand.id;
  const revisionKey = `${hand.id}:${hand.revision ?? 0}`;
  const cached = partyLiveSummaryCache.get(partyId);
  if (cached?.revisionKey === revisionKey) return cached.summary;

  const partyHands = await store.listHandsByParty(partyId);
  const hands = partyHands
    .map((partyHand: any) => normalizeHand(partyHand))
    .sort((a: any, b: any) => (a.handNumber ?? 1) - (b.handNumber ?? 1) || (a.created ?? 0) - (b.created ?? 0));
  const latestHand = hands[hands.length - 1] ?? hand;
  const summary = {
    totals: [...stacksAfterPayout(latestHand).entries()].map(([id, total]) => ({ id, total })),
    completedHandCount: hands.filter((partyHand: any) => partyHand.stage === 'showdown').length,
  };
  setBoundedPartyCache(partyLiveSummaryCache, partyId, { revisionKey, summary });
  return summary;
}

function clientIp(req: http.IncomingMessage) {
  const forwarded = req.headers['x-forwarded-for'];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return (value?.trim() || req.socket.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 100);
}

function finiteClientNumber(value: unknown, max: number) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(Math.max(number, 0), max) : undefined;
}

function deviceType(userAgent: string) {
  if (/ipad|tablet|kindle|silk/i.test(userAgent)) return 'Tablet';
  if (/mobi|android|iphone|ipod/i.test(userAgent)) return 'Mobile';
  return 'Desktop';
}

function clientCookie(req: http.IncomingMessage) {
  const header = req.headers.cookie ?? '';
  // The player name is editable and must not be used as an identity. Keep it
  // as a fallback so visits from clients predating the stable cookie remain
  // visible in analytics.
  const parts = header.split(';').map((part) => part.trim());
  const value = parts.find((part) => part.startsWith('omaha-player-id='))
    ?? parts.find((part) => part.startsWith('omaha-player-name='));
  if (!value) return undefined;
  try {
    const separator = value.indexOf('=');
    return decodeURIComponent(value.slice(separator + 1)).trim().slice(0, 100) || undefined;
  } catch {
    return undefined;
  }
}

async function recordPlayerConnection(
  ws: WebSocket,
  req: http.IncomingMessage,
  hand: any,
  player: any,
  client: any,
) {
  const current = playerConnections.get(ws);
  if (current?.handId === hand.id && current?.playerId === player.id) return current;

  const userAgent = (req.headers['user-agent'] || '').slice(0, 500);
  const visitId = await store.recordAnalyticsVisit({
    partyId: hand.partyId ?? hand.id,
    handId: hand.id,
    playerId: player.id,
    ip: clientIp(req),
    userAgent,
    deviceType: deviceType(userAgent),
    platform: typeof client?.platform === 'string' ? client.platform.slice(0, 100) : undefined,
    screenWidth: finiteClientNumber(client?.screenWidth, 20000),
    screenHeight: finiteClientNumber(client?.screenHeight, 20000),
    viewportWidth: finiteClientNumber(client?.viewportWidth, 20000),
    viewportHeight: finiteClientNumber(client?.viewportHeight, 20000),
    pixelRatio: finiteClientNumber(client?.pixelRatio, 20),
    clientCookie: clientCookie(req),
    country: visitCountry(req.headers),
    source: visitSource(client?.attribution),
    playerName: typeof player?.name === 'string' ? player.name.slice(0, 100) : undefined,
  });
  const connection = {
    handId: hand.id,
    partyId: hand.partyId ?? hand.id,
    playerId: player.id,
    visitId,
  };
  playerConnections.set(ws, connection);
  connectionContexts.set(ws, { scope: 'player', ...connection });
  await store.recordAnalyticsActivity(connection.partyId);
  return connection;
}

async function sessionTiming(partyId: string) {
  const serverNow = Date.now();
  return {
    lastActivity: await store.getPartyLastActivity(partyId) ?? serverNow,
    warningAfterMs: SESSION_WARNING_MS,
    expiresAfterMs: SESSION_EXPIRE_MS,
    serverNow,
  };
}

function broadcastSessionActivity(partyId: string, timing: any) {
  const message = JSON.stringify({ type: 'session_activity', data: timing });
  playerConnections.forEach((connection, client) => {
    if (connection.partyId === partyId && client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

async function getActiveHand(handId: string) {
  return store.getHand(handId);
}

async function recordBoundPlayerActivity(ws: WebSocket) {
  const connection = playerConnections.get(ws);
  if (!connection) throw new Error('join player first');
  if (!await getActiveHand(connection.handId)) throw new Error('table expired');
  const now = Date.now();
  await Promise.all([
    store.recordAnalyticsActivity(connection.partyId, now),
    store.touchAnalyticsVisit(connection.visitId, now),
  ]);
  const timing = await sessionTiming(connection.partyId);
  broadcastSessionActivity(connection.partyId, timing);
  return timing;
}

function diagnosticHandSnapshot(hand: any) {
  normalizeHand(hand);
  return {
    id: hand.id,
    partyId: hand.partyId,
    partyCode: hand.partyCode,
    replayCode: hand.replayCode,
    isReplay: Boolean(hand.isReplay),
    handCode: hand.handCode,
    handNumber: hand.handNumber,
    revision: hand.revision ?? 0,
    replayOfHandId: hand.replayOfHandId,
    dealCommitment: hand.dealCommitment,
    dealCode: hand.dealCode,
    dealAuditNonce: hand.dealAuditNonce,
    dealSeed: hand.dealSeed,
    rngSeed: hand.rngSeed,
    players: hand.players.map((player: any) => (
      diagnosticPlayerSnapshot(player, hand.totalContributions?.[player.id] ?? 0)
    )),
    community: hand.community,
    fullCommunity: hand.fullCommunity,
    stage: hand.stage,
    currentPlayerId: hand.currentPlayerId,
    turnDeadline: hand.turnDeadline,
    turnDurationMs: hand.turnDurationMs,
    currentBet: hand.currentBet,
    roundBets: hand.roundBets,
    totalContributions: hand.totalContributions,
    raiseCount: hand.raiseCount,
    maxRaises: MAX_RAISES_PER_STREET,
    replayCount: hand.replayCount ?? 0,
    maxReplays: MAX_REPLAYS_PER_MATCH,
    blinds: hand.blinds,
    potCoins: hand.potCoins,
    revealVotes: hand.revealVotes,
    cardsRevealed: hand.cardsRevealed,
    earlyFinishRequest: hand.earlyFinishRequest,
    partyFinishedEarly: Boolean(hand.partyFinishedEarly),
    actions: hand.actions,
    result: hand.stage === 'showdown' ? evaluateOmahaHiLo(hand) : undefined,
    created: hand.created,
  };
}

async function nextPlayerLink(hand: any, player: any) {
  const nextId = continuationHandId(hand);
  if (!nextId) return undefined;

  const nextHand = await store.getHand(nextId);
  const nextPlayer = nextHand?.players.find((candidate: any) => candidate.id === player.id);
  if (!nextHand || !nextPlayer) return undefined;

  return {
    id: nextPlayer.id,
    handCode: nextHand.handCode,
    replayOfHandId: nextHand.replayOfHandId,
    url: `/player/${nextHand.id}/${nextPlayer.id}/${nextPlayer.token}`,
  };
}

async function playerState(hand: any, player: any) {
  normalizeHand(hand);
  const community = visibleCommunity(hand);
  const enteredPlayerIds = new Set<string>(hand.enteredPlayerIds ?? []);
  const connectedPlayers = connectedPlayerIds(hand.id);
  const liveSummary = await partyLiveSummary(hand);
  return {
    commentary: { enabled: commentator.enabled, voiceEnabled: commentator.voiceEnabled },
    handId: hand.id,
    forkRootCode: hand.forkRootCode,
    sharedComparison: sharedHandComparison(hand, player.id),
    partyId: hand.partyId,
    partyCode: hand.partyCode,
    replayCode: hand.replayCode,
    isReplay: Boolean(hand.isReplay),
    handCode: hand.handCode,
    dealCommitment: hand.dealCommitment,
    dealCode: hand.stage === 'showdown' ? hand.dealCode : undefined,
    dealAuditNonce: hand.stage === 'showdown' ? hand.dealAuditNonce : undefined,
    handNumber: hand.handNumber,
    revision: hand.revision ?? 0,
    replayOfHandId: hand.replayOfHandId,
    playerId: player.id,
    playerName: player.name,
    isBot: Boolean(player.isBot),
    voiceEnabled: Boolean(voiceConfig) && !player.isBot,
    stack: player.stack,
    potCoins: hand.potCoins ?? POT_COINS,
    potBreakdown: currentPotBreakdown(hand),
    totalContributions: hand.totalContributions,
    currentBet: hand.currentBet ?? 0,
    roundBets: hand.roundBets ?? {},
    raiseCount: hand.raiseCount ?? 0,
    maxRaises: MAX_RAISES_PER_STREET,
    replayCount: hand.replayCount ?? 0,
    maxReplays: MAX_REPLAYS_PER_MATCH,
    lastFullRaise: hand.lastFullRaise,
    actedSinceLastFullRaise: hand.actedSinceLastFullRaise ?? [],
    blinds: hand.blinds,
    hole: player.hole,
    folded: Boolean(player.folded),
    players: hand.players.map((p: any) => ({
      id: p.id,
      name: p.name,
      isBot: Boolean(p.isBot),
      botStyle: p.botStyle,
      connected: p.isBot ? undefined : connectedPlayers.has(p.id),
      stack: p.stack,
      folded: Boolean(p.folded),
      cardCount: p.hole.length,
      hole: hand.cardsRevealed ? p.hole : undefined,
    })),
    stage: hand.stage ?? 'showdown',
    currentPlayerId: hand.currentPlayerId,
    turnDeadline: hand.turnDeadline,
    turnDurationMs: hand.turnDurationMs,
    revealVotes: hand.revealVotes ?? [],
    cardsRevealed: Boolean(hand.cardsRevealed),
    nextHandId: hand.nextHandId,
    nextReplayHandId: hand.nextReplayHandId,
    nextPlayerLink: await nextPlayerLink(hand, player),
    waitingForPlayers: hand.previousHandId
      ? hand.players
        .filter((candidate: any) => (
          !candidate.isBot
          && isPlayerStillInParty(candidate)
          && !enteredPlayerIds.has(candidate.id)
        ))
        .map((candidate: any) => ({ id: candidate.id, name: candidate.name }))
      : [],
    earlyFinishRequest: hand.earlyFinishRequest,
    partyFinishedEarly: Boolean(hand.partyFinishedEarly),
    allHumansEliminated: Boolean(
      hand.humanPlayersEliminated || areAllHumanPlayersEliminated(hand)
    ),
    partyFinishedAt: hand.partyFinishedAt,
    showdownSummary: showdownSummary(hand),
    partyTotals: liveSummary.totals,
    completedHandCount: liveSummary.completedHandCount,
    result: hand.cardsRevealed ? evaluateOmahaHiLo(hand) : undefined,
    currentCombo: evaluatePlayerCombo(player.hole, community),
    community,
    actions: hand.actions ?? [],
    created: hand.created,
    session: await sessionTiming(hand.partyId ?? hand.id),
  };
}

function broadcastHandUpdated(hand: any) {
  const publicState = publicHandState(hand);
  const message = JSON.stringify({ type: 'hand_updated', data: publicState });
  connectionContexts.forEach((context, client) => {
    if (receivesHandUpdate(context, hand.id) && client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

async function createAndSendDeal(ws: WebSocket, players: number, playerNames: string[] = [], playerBots: boolean[] = []) {
  const replayCode = randomReplayCode();
  const hand = dealHand(
    players,
    replayHandSeed(replayCode, 1, players),
    playerNames,
    playerBots,
    replayCode,
  );
  prepareDealAudit(hand);
  prepareHumanTurnClock(hand, true);
  await store.saveHand(hand);
  sendDeal(ws, hand);
  broadcastPublicDeal(ws, hand);
  void scheduleTurnTimers(hand.id);

  return hand;
}

function sendDeal(ws: WebSocket, hand: any) {
  const publicState = publicHandState(hand);

  ws.send(JSON.stringify({
    type: 'hand_dealt',
    data: {
      ...publicState,
      playerLinks: playerLinks(hand),
    },
  }));
}

function broadcastPublicDeal(sender: WebSocket, hand: any) {
  const publicState = publicHandState(hand);
  const message = JSON.stringify({ type: 'hand_dealt', data: publicState });
  connectionContexts.forEach((context, client) => {
    if (client !== sender && receivesPublicDeal(context, hand) && client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

function lobbyState(lobby: Lobby) {
  normalizeLobbySeats(lobby);
  const serverNow = Date.now();
  return {
    id: lobby.id,
    pin: lobby.pin,
    tableName: lobby.tableName,
    hostMemberId: lobby.hostMemberId,
    mode: lobby.mode,
    maxPlayers: lobby.maxPlayers,
    status: lobby.status,
    invitationOnly: Boolean(lobby.assistant?.private),
    preparedByAssistant: Boolean(lobby.assistant),
    suggestedName: !lobby.hostMemberId ? lobby.assistant?.playerName : undefined,
    replayCode: lobby.replayCode,
    isReplay: Boolean(lobby.isReplay),
    handId: lobby.handId,
    session: {
      lastActivity: lobby.status === 'waiting' ? lobby.created : lobby.lastActivity,
      warningAfterMs: Math.max(0, lobbyWaitMs - 5 * 60_000),
      expiresAfterMs: lobby.status === 'waiting' ? lobbyWaitMs : 0,
      serverNow,
    },
    members: lobby.members.map(member => ({
      id: member.id,
      name: member.name,
      isBot: member.isBot,
      isHost: member.id === lobby.hostMemberId,
      seat: member.seat,
    })),
  };
}

function openLobbyState(lobby: Lobby) {
  const { pin: _pin, ...publicLobby } = lobbyState(lobby);
  return {
    ...publicLobby,
    members: lobbyState(lobby).members.map(({ id, ...member }) => member),
  };
}

// Call under the per-lobby lock so expiry cannot race a game start.
async function getActiveLobby(id: string): Promise<Lobby | null> {
  const lobby = await store.getLobby(id) as Lobby | null;
  if (!lobby || !isLobbyExpired(lobby, Date.now(), lobbyWaitMs)) return lobby;
  await store.deleteLobby(id);
  lobbyConnections.forEach((connection, client) => {
    if (connection.lobbyId === id && client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify({ type: 'session_expired' }));
    }
  });
  await broadcastOpenLobbies();
  return null;
}

async function expireWaitingLobbies() {
  const lobbies = await store.listLobbies() as Lobby[];
  for (const lobby of lobbies) {
    if (!isLobbyExpired(lobby, Date.now(), lobbyWaitMs)) continue;
    await withLobbyLock(lobby.id, async () => {
      await getActiveLobby(lobby.id);
    });
  }
}

async function listOpenLobbies() {
  const lobbies = await store.listLobbies() as Lobby[];
  return lobbies
    .filter(lobby => (
      lobby.status === 'waiting'
      && !isLobbyExpired(lobby, Date.now(), lobbyWaitMs)
      && lobby.members.length < lobby.maxPlayers
      && lobby.mode !== 'bots'
      && !lobby.assistant?.private
      && typeof lobby.tableName === 'string'
    ))
    .map(openLobbyState);
}

async function broadcastOpenLobbies() {
  const message = JSON.stringify({ type: 'open_lobbies', data: await listOpenLobbies() });
  connectionContexts.forEach((context, client) => {
    if (receivesOpenLobbies(context) && client.readyState === WebSocket.OPEN) client.send(message);
  });
}

async function newLobbyPin() {
  return withLobbyLock('__pin__', async () => {
    const usedPins = new Set((await store.listLobbies() as Lobby[]).map(lobby => lobby.pin));
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const pin = String(Math.floor(1000 + Math.random() * 9000));
      if (!usedPins.has(pin)) return pin;
    }
    throw new Error('no lobby PINs available');
  });
}

async function newLobbyTableName() {
  const usedNames = new Set(
    (await store.listLobbies() as Lobby[])
      .map(lobby => lobby.tableName),
  );
  const illustratedCapitalSlugs = new Set<string>(ILLUSTRATED_CAPITAL_SLUGS);
  const illustratedCapitals = WORLD_CAPITALS.filter((city) => {
    const slug = city.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return illustratedCapitalSlugs.has(slug);
  });
  const availableCapitals = illustratedCapitals.filter(city => !usedNames.has(city));
  const candidates = availableCapitals.length ? availableCapitals : illustratedCapitals;
  if (!candidates.length) throw new Error('server misconfigured: no illustrated table names available');
  return candidates[Math.floor(Math.random() * candidates.length)];
}

function broadcastLobby(lobby: Lobby) {
  const message = JSON.stringify({ type: 'lobby_updated', data: lobbyState(lobby) });
  lobbyConnections.forEach((connection, client) => {
    if (
      connection.lobbyId === lobby.id
      && connectionContexts.get(client)?.scope === 'lobby'
      && client.readyState === WebSocket.OPEN
    ) {
      client.send(message);
    }
  });
}

function notifyLobbyHostPinChanged(lobby: Lobby) {
  const message = JSON.stringify({
    type: 'lobby_pin_changed',
    data: { pin: lobby.pin },
  });
  lobbyConnections.forEach((connection, client) => {
    if (
      connection.lobbyId === lobby.id
      && connection.memberId === lobby.hostMemberId
      && connectionContexts.get(client)?.scope === 'lobby'
      && client.readyState === WebSocket.OPEN
    ) {
      client.send(message);
    }
  });
}

async function validateLobbyPin(lobby: Lobby, suppliedPin: unknown) {
  if (lobby.assistant?.private) throw new Error('valid invitation required');
  if (!requiresLobbyPin(lobby)) return;
  // A bare lobby URL is not a failed guess and must not rotate shared invitations.
  if (suppliedPin == null || suppliedPin === '') throw new Error('enter a 4-digit PIN');
  if (/^\d{4}$/.test(lobby.pin) && suppliedPin === lobby.pin) {
    if (lobby.failedPinAttempts) {
      lobby.failedPinAttempts = 0;
      await store.updateLobby(lobby);
    }
    return;
  }

  lobby.failedPinAttempts = (lobby.failedPinAttempts ?? 0) + 1;
  if (lobby.failedPinAttempts >= MAX_FAILED_PIN_ATTEMPTS) {
    await withLobbyLock('__create__', async () => {
      lobby.pin = await newLobbyPin();
      lobby.failedPinAttempts = 0;
      await store.updateLobby(lobby);
    });
    broadcastLobby(lobby);
    notifyLobbyHostPinChanged(lobby);
    throw new Error('incorrect table PIN; PIN changed after 5 failed attempts');
  }

  await store.updateLobby(lobby);
  throw new Error('incorrect table PIN');
}

function bindLobbyClient(ws: WebSocket, lobby: Lobby, member: LobbyMember) {
  lobbyConnections.set(ws, { lobbyId: lobby.id, memberId: member.id });
  connectionContexts.set(ws, { scope: 'lobby', lobbyId: lobby.id, memberId: member.id });
}

async function withLobbyLock<T>(lobbyId: string, action: () => Promise<T>) {
  const previous = lobbyLocks.get(lobbyId) ?? Promise.resolve();
  const pending = previous.catch(() => undefined).then(action);
  lobbyLocks.set(lobbyId, pending);
  try {
    return await pending;
  } finally {
    if (lobbyLocks.get(lobbyId) === pending) lobbyLocks.delete(lobbyId);
  }
}

async function sendStartedLobby(ws: WebSocket, lobby: Lobby, member: LobbyMember) {
  if (!lobby.handId) throw new Error('started lobby has no hand');
  const hand = await store.getHand(lobby.handId);
  if (!hand) throw new Error('started lobby hand not found');
  const memberIndex = lobby.members.findIndex(candidate => candidate.id === member.id);
  const playerId = member.playerId ?? (memberIndex >= 0 ? hand.players[memberIndex]?.id : undefined);
  const player = hand.players.find((candidate: any) => candidate.id === playerId);
  if (!player) throw new Error('started lobby player not found');
  ws.send(JSON.stringify({
    type: 'lobby_started',
    data: {
      lobby: lobbyState(lobby),
      playerUrl: `/player/${hand.id}/${player.id}/${player.token}`,
    },
  }));
}

async function sendStartedLobbyToMembers(lobby: Lobby, excludedClient?: WebSocket) {
  const sends: Promise<void>[] = [];
  lobbyConnections.forEach((connection, client) => {
    if (
      connection.lobbyId !== lobby.id
      || client === excludedClient
      || connectionContexts.get(client)?.scope !== 'lobby'
      || client.readyState !== WebSocket.OPEN
    ) return;
    const connectedMember = lobby.members.find(candidate => candidate.id === connection.memberId);
    if (connectedMember && !connectedMember.isBot) {
      sends.push(sendStartedLobby(client, lobby, connectedMember));
    }
  });
  await Promise.all(sends);
}

async function moveLobbyToHand(previousHandId: string, hand: any) {
  const lobbies = await store.listLobbies() as Lobby[];
  const lobby = lobbies.find(candidate => (
    candidate.status === 'started' && candidate.handId === previousHandId
  ));
  if (!lobby) return;

  lobby.handId = hand.id;
  seatedLobbyMembers(lobby).forEach((member, index) => {
    member.playerId = hand.players[index]?.id;
  });
  lobby.lastActivity = Date.now();
  await store.updateLobby(lobby);
  broadcastLobby(lobby);
  // Keep each active player on the completed hand until they choose New deal.
  // The lobby still points at the latest hand so a later reconnect can recover.
}

async function markPlayerEntered(hand: any, playerId: string) {
  if (!hand.previousHandId) return false;
  const enteredPlayerIds = new Set<string>(hand.enteredPlayerIds ?? []);
  if (enteredPlayerIds.has(playerId)) return false;

  enteredPlayerIds.add(playerId);
  hand.enteredPlayerIds = [...enteredPlayerIds];
  hand.revision = (hand.revision ?? 0) + 1;
  await store.updateHand(hand);
  return true;
}

async function createLobby(ws: WebSocket, message: any) {
  return withLobbyLock('__create__', async () => {
    const requestedReplayCode = typeof message.replayCode === 'string' && message.replayCode.trim()
      ? normalizeReplayCode(message.replayCode)
      : undefined;
    const member: LobbyMember = {
      id: uuidv4(),
      token: uuidv4(),
      name: lobbyName(message.name, 'Host'),
      isBot: false,
      joinedAt: Date.now(),
      seat: 0,
    };
    const mode: LobbyMode = message.mode === 'bots' ? 'bots' : message.mode === 'guests' ? 'guests' : 'friends';
    const lobby: Lobby = {
      id: uuidv4(),
      pin: mode === 'guests' ? '' : await newLobbyPin(),
      tableName: await newLobbyTableName(),
      hostMemberId: member.id,
      mode,
      maxPlayers: Math.min(Math.max(Number(message.maxPlayers) || 2, 2), 10),
      status: 'waiting',
      members: [member],
      replayCode: requestedReplayCode,
      isReplay: Boolean(requestedReplayCode),
      created: Date.now(),
      lastActivity: Date.now(),
    };
    await store.saveLobby(lobby);
    bindLobbyClient(ws, lobby, member);
    ws.send(JSON.stringify({
      type: 'lobby_joined',
      data: { lobby: lobbyState(lobby), memberId: member.id, token: member.token, isHost: true },
    }));
    await broadcastOpenLobbies();
  });
}

async function createAssistantTable(input: TableInput): Promise<Record<string, unknown>> {
  return withLobbyLock('__create__', async () => {
    const lobbies = await store.listLobbies() as Lobby[];
    if (lobbies.filter(lobby => lobby.assistant && lobby.status === 'waiting'
      && !isLobbyExpired(lobby, Date.now(), lobbyWaitMs)).length >= 100) throw new Error('table capacity');
    const invitation = newInvitation();
    const lobby = preparedLobby({
      id: uuidv4(), tableName: await newLobbyTableName(), invitationHash: invitation.hash,
      private: input.private, opponents: input.opponents, botCount: input.bot_count ?? 3,
      playerName: input.player_name, now: Date.now(),
    });
    await store.saveLobby(lobby);
    await broadcastOpenLobbies();
    return {
      table_id: lobby.id,
      join_url: `${publicOrigin}/lobby/${lobby.id}${input.private ? `#invite=${invitation.token}` : ''}`,
      game: 'Omaha Hi-Lo 8 or Better', status: 'ready',
      configuration: { game_type: input.game_type, opponents: input.opponents, bot_count: input.opponents === 'bots' ? lobby.maxPlayers - 1 : 0, private: input.private, max_players: lobby.maxPlayers },
      expires_at: new Date(lobby.created + lobbyWaitMs).toISOString(),
      message: input.opponents === 'bots'
        ? 'Open the link and take a seat to start playing with bots. No registration required.'
        : 'Open the link and take a seat. The first player becomes host; share this invitation with friends, then press Start game. No registration required.',
      message_ru: input.opponents === 'bots'
        ? 'Откройте ссылку и займите место, чтобы начать игру с ботами. Регистрация не нужна.'
        : 'Откройте ссылку и займите место. Первый игрок становится ведущим; отправьте приглашение друзьям и нажмите «Начать игру». Регистрация не нужна.',
    };
  });
}

async function assistantTableStatus(tableId: string) {
  return withLobbyLock(tableId, async () => {
    const lobby = await getActiveLobby(tableId);
    const status = publicTableStatus(lobby, Date.now(), lobbyWaitMs);
    if (!lobby || lobby.status !== 'started') return status;
    const hand = lobby.handId ? await getActiveHand(lobby.handId) : null;
    return { ...status, game_in_progress: Boolean(hand && !isPartyFinished(hand)) };
  });
}

async function validateLobbyInvitation(lobby: Lobby, message: any) {
  if (!lobby.assistant) return validateLobbyPin(lobby, message.pin);
  if (!canUseInvitation(lobby, message.invitation, Date.now(), lobbyWaitMs)) throw new Error('valid invitation required');
}

async function viewLobby(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const lobby = await getActiveLobby(message.lobbyId) as Lobby | null;
    if (!lobby) throw new Error('lobby not found');
    await validateLobbyInvitation(lobby, message);
    ws.send(JSON.stringify({ type: 'lobby_updated', data: lobbyState(lobby) }));
  });
}

async function findLobbyByPin(ws: WebSocket, message: any) {
  const pin = typeof message.pin === 'string' ? message.pin.trim() : '';
  if (!/^\d{4}$/.test(pin)) throw new Error('enter a 4-digit PIN');
  const lobbyId = typeof message.lobbyId === 'string' ? message.lobbyId : '';
  return withLobbyLock(lobbyId, async () => {
    const lobby = await getActiveLobby(lobbyId) as Lobby | null;
    if (!lobby || lobby.status !== 'waiting') throw new Error('table not found');
    await validateLobbyPin(lobby, pin);
    if (lobby.members.length >= lobby.maxPlayers) throw new Error('lobby is full');
    ws.send(JSON.stringify({ type: 'lobby_found', data: { lobbyId: lobby.id } }));
  });
}

async function joinLobby(ws: WebSocket, message: any) {
  const autoStart = await withLobbyLock(message.lobbyId, async () => {
    const lobby = await getActiveLobby(message.lobbyId) as Lobby | null;
    if (!lobby) throw new Error('lobby not found');

    let member = lobby.members.find(candidate => (
      candidate.id === message.memberId && candidate.token === message.token && !candidate.isBot
    ));
    if (!member && (message.memberId || message.token)) {
      throw new Error('invalid lobby credentials');
    }
    if (!member) {
      await validateLobbyInvitation(lobby, message);
      if (lobby.status !== 'waiting') throw new Error('game already started');
      if (lobby.assistant && lobby.mode === 'bots' && lobby.hostMemberId) throw new Error('lobby is full');
      if (lobby.members.length >= lobby.maxPlayers) throw new Error('lobby is full');
      member = {
        id: uuidv4(),
        token: uuidv4(),
        name: lobbyName(message.name, `Player ${lobby.members.length + 1}`),
        isBot: false,
        joinedAt: Date.now(),
        seat: firstOpenLobbySeat(lobby),
      };
      lobby.members.push(member);
      if (lobby.assistant && !lobby.hostMemberId) lobby.hostMemberId = member.id;
      lobby.lastActivity = Date.now();
    }

    await store.updateLobby(lobby);
    bindLobbyClient(ws, lobby, member);
    ws.send(JSON.stringify({
      type: 'lobby_joined',
      data: {
        lobby: lobbyState(lobby),
        memberId: member.id,
        token: member.token,
        isHost: member.id === lobby.hostMemberId,
      },
    }));
    broadcastLobby(lobby);
    await broadcastOpenLobbies();
    if (lobby.status === 'started') await sendStartedLobby(ws, lobby, member);
    return Boolean(lobby.assistant && lobby.mode === 'bots' && lobby.status === 'waiting' && lobby.hostMemberId === member.id);
  });
  // Use the existing authenticated start/deal path, outside the lobby lock.
  if (autoStart) await startLobby(ws, message);
}

async function checkLobbyResume(ws: WebSocket, message: any) {
  const lobbyId = typeof message.lobbyId === 'string' ? message.lobbyId : '';
  return withLobbyLock(lobbyId, async () => {
    const lobby = lobbyId ? await getActiveLobby(lobbyId) as Lobby | null : null;
    const member = lobby?.members.find(candidate => (
      candidate.id === message.memberId
      && candidate.token === message.token
      && !candidate.isBot
    ));
    const hand = lobby?.status === 'started' && lobby.handId
      ? await getActiveHand(lobby.handId)
      : null;
    const gameFinished = Boolean(hand && isPartyFinished(hand));
    const available = Boolean(
      lobby
      && member
      && (lobby.status === 'started'
        ? hand && !gameFinished
        : true),
    );
    ws.send(JSON.stringify({
      type: 'lobby_resume_status',
      data: { lobbyId, available },
    }));
  });
}

async function authenticatedLobby(ws: WebSocket, message: any) {
  const connection = lobbyConnections.get(ws);
  if (!connection || connection.lobbyId !== message.lobbyId) throw new Error('join lobby first');
  const lobby = await getActiveLobby(connection.lobbyId) as Lobby | null;
  const member = lobby?.members.find(candidate => candidate.id === connection.memberId);
  if (!lobby || !member) throw new Error('lobby not found');
  if (lobby.handId && !await getActiveHand(lobby.handId)) {
    throw new Error('lobby expired');
  }
  return { lobby, member };
}

async function addLobbyBot(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const { lobby, member } = await authenticatedLobby(ws, message);
    if (member.id !== lobby.hostMemberId) throw new Error('host only');
    if (lobby.status !== 'waiting') throw new Error('game already started');
    if (lobby.members.length >= lobby.maxPlayers) throw new Error('lobby is full');
    lobby.members.push({
      id: uuidv4(),
      token: uuidv4(),
      name: lobbyBotName(lobby, message.name),
      isBot: true,
      joinedAt: Date.now(),
      seat: firstOpenLobbySeat(lobby),
    });
    lobby.lastActivity = Date.now();
    await store.updateLobby(lobby);
    broadcastLobby(lobby);
    await broadcastOpenLobbies();
  });
}

async function updateLobbyHostName(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const { lobby, member } = await authenticatedLobby(ws, message);
    if (member.id !== lobby.hostMemberId) throw new Error('host only');
    if (lobby.status !== 'waiting') throw new Error('game already started');
    const name = lobbyName(message.name, '');
    if (!name) throw new Error('enter your name');
    member.name = name;
    lobby.lastActivity = Date.now();
    await store.updateLobby(lobby);
    broadcastLobby(lobby);
    await broadcastOpenLobbies();
  });
}

async function removeLobbyBot(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const { lobby, member } = await authenticatedLobby(ws, message);
    if (member.id !== lobby.hostMemberId) throw new Error('host only');
    if (lobby.status !== 'waiting') throw new Error('game already started');
    const target = lobby.members.find(candidate => candidate.id === message.memberId);
    if (!target?.isBot) throw new Error('only bots can be removed');
    lobby.members = lobby.members.filter(candidate => candidate.id !== target.id);
    lobby.lastActivity = Date.now();
    await store.updateLobby(lobby);
    broadcastLobby(lobby);
    await broadcastOpenLobbies();
  });
}

async function moveLobbyMember(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const { lobby, member } = await authenticatedLobby(ws, message);
    if (member.id !== lobby.hostMemberId) throw new Error('host only');
    if (lobby.status !== 'waiting') throw new Error('game already started');
    normalizeLobbySeats(lobby);

    const target = lobby.members.find(candidate => candidate.id === message.memberId);
    if (!target) throw new Error('player not found');
    if (target.id === lobby.hostMemberId) throw new Error('host seat is fixed');
    const targetSeat = Number(message.seat);
    if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= lobby.maxPlayers) {
      throw new Error('invalid seat');
    }
    const occupant = lobby.members.find(candidate => candidate.seat === targetSeat);
    if (occupant?.id === lobby.hostMemberId) throw new Error('host seat is fixed');

    const previousSeat = target.seat;
    target.seat = targetSeat;
    if (occupant && occupant.id !== target.id) occupant.seat = previousSeat;
    normalizeLobbySeats(lobby);
    lobby.lastActivity = Date.now();
    await store.updateLobby(lobby);
    broadcastLobby(lobby);
  });
}

async function setLobbyReplay(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const { lobby, member } = await authenticatedLobby(ws, message);
    if (member.id !== lobby.hostMemberId) throw new Error('host only');
    if (lobby.status !== 'waiting') throw new Error('game already started');

    const requestedCode = typeof message.replayCode === 'string' ? message.replayCode : '';
    let replayCode: string | undefined;
    try {
      replayCode = normalizeReplayCode(requestedCode);
    } catch {
      replayCode = undefined;
    }
    lobby.isReplay = Boolean(replayCode);
    lobby.replayCode = replayCode;
    lobby.lastActivity = Date.now();
    await store.updateLobby(lobby);
    broadcastLobby(lobby);
  });
}

async function startLobby(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const { lobby, member } = await authenticatedLobby(ws, message);
    if (member.id !== lobby.hostMemberId) throw new Error('host only');
    if (lobby.status !== 'waiting') throw new Error('game already started');
    if (lobby.mode !== 'bots' && lobby.members.length < 2) {
      throw new Error('at least two players required');
    }

    while (lobby.mode === 'bots' && lobby.members.length < lobby.maxPlayers) {
      lobby.members.push({
        id: uuidv4(),
        token: uuidv4(),
        name: lobbyBotName(lobby, undefined),
        isBot: true,
        joinedAt: Date.now(),
        seat: firstOpenLobbySeat(lobby),
      });
    }

    const seatedMembers = seatedLobbyMembers(lobby);
    const replayCode = lobby.replayCode ?? randomReplayCode();
    const hand = dealHand(
      seatedMembers.length,
      replayHandSeed(replayCode, 1, seatedMembers.length),
      seatedMembers.map(candidate => candidate.name),
      seatedMembers.map(candidate => candidate.isBot),
      replayCode,
      Boolean(lobby.isReplay),
    );
    prepareDealAudit(hand);
    prepareHumanTurnClock(hand, true);
    await store.saveHand(hand);
    seatedMembers.forEach((candidate, index) => {
      candidate.playerId = hand.players[index].id;
    });
    lobby.status = 'started';
    lobby.replayCode = replayCode;
    lobby.handId = hand.id;
    lobby.lastActivity = Date.now();
    await store.updateLobby(lobby);
    broadcastLobby(lobby);
    await broadcastOpenLobbies();

    // Always answer the socket that requested the start directly. This keeps
    // the host from remaining on the lobby page if the connection registry is
    // briefly being refreshed during the start broadcast.
    await sendStartedLobby(ws, lobby, member);
    await sendStartedLobbyToMembers(lobby, ws);
    void scheduleTurnTimers(hand.id);
  });
}

async function exitLobby(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const { lobby, member } = await authenticatedLobby(ws, message);
    if (member.id !== lobby.hostMemberId) throw new Error('host only');
    if (lobby.status !== 'started') throw new Error('game not started');

    if (lobby.handId) {
      const latestHand = await store.getHand(lobby.handId);
      if (latestHand) {
        clearBotTurnTimer(latestHand.id);
        clearHumanTurnTimer(latestHand.id);
        await withHandTurnLock(latestHand.id, async () => {
          const currentHand = await store.getHand(latestHand.id);
          if (!currentHand) return;
          currentHand.botAutomationStopped = true;
          currentHand.revision = (currentHand.revision ?? 0) + 1;
          await store.updateHand(currentHand);
        });
      }
    }

    lobby.status = 'waiting';
    lobby.handId = undefined;
    lobby.isReplay = false;
    lobby.lastActivity = Date.now();
    await store.updateLobby(lobby);
    broadcastLobby(lobby);
    await broadcastOpenLobbies();
  });
}

async function restartLobby(ws: WebSocket, message: any) {
  return withLobbyLock(message.lobbyId, async () => {
    const { lobby, member } = await authenticatedLobby(ws, message);
    if (member.id !== lobby.hostMemberId) throw new Error('host only');
    if (lobby.status !== 'started' || !lobby.handId) throw new Error('game not started');

    const latestHand = await store.getHand(lobby.handId);
    if (!latestHand) throw new Error('hand not found');
    normalizeHand(latestHand);
    const playersWithChips = latestHand.players.filter((player: any) => player.stack > 0);
    const partyHands = (await store.listHandsByParty(latestHand.partyId))
      .sort((a: any, b: any) => (a.handNumber ?? 1) - (b.handNumber ?? 1) || (a.created ?? 0) - (b.created ?? 0));
    const latestRestartIndex = partyHands
      .map((partyHand: any) => Boolean(partyHand.partyRestarted))
      .lastIndexOf(true);
    const currentMatchHands = latestRestartIndex >= 0
      ? partyHands.slice(latestRestartIndex)
      : partyHands;
    const humansEliminated = currentMatchHands.some((partyHand: any) => (
      areAllHumanPlayersEliminated(normalizeHand(partyHand))
    ));
    if (
      (!humansEliminated && latestHand.stage !== 'showdown')
      || (playersWithChips.length > 1 && !latestHand.partyFinishedEarly && !humansEliminated)
    ) {
      throw new Error('game not finished');
    }

    clearBotTurnTimer(latestHand.id);
    clearHumanTurnTimer(latestHand.id);
    await withHandTurnLock(latestHand.id, async () => {
      const currentHand = await store.getHand(latestHand.id);
      if (!currentHand) return;
      currentHand.botAutomationStopped = true;
      currentHand.revision = (currentHand.revision ?? 0) + 1;
      await store.updateHand(currentHand);
    });
    clearBotTurnTimer(latestHand.id);

    const seatedMembers = seatedLobbyMembers(lobby);
    const replayCode = randomReplayCode();
    const hand = dealHand(
      seatedMembers.length,
      replayHandSeed(replayCode, 1, seatedMembers.length),
      seatedMembers.map(candidate => candidate.name),
      seatedMembers.map(candidate => candidate.isBot),
      replayCode,
    );
    // Keep one party history across host restarts. The marker separates the
    // new 1000-chip match from the previous match for net-result calculation.
    hand.partyId = latestHand.partyId;
    hand.partyCode = latestHand.partyCode;
    hand.handNumber = (latestHand.handNumber ?? 0) + 1;
    hand.matchHandNumber = 1;
    hand.previousHandId = latestHand.id;
    hand.partyRestarted = true;
    prepareDealAudit(hand);
    prepareHumanTurnClock(hand, true);
    await store.saveHand(hand);
    seatedMembers.forEach((candidate, index) => {
      candidate.playerId = hand.players[index].id;
    });
    lobby.handId = hand.id;
    lobby.replayCode = replayCode;
    lobby.isReplay = false;
    lobby.lastActivity = Date.now();
    await store.updateLobby(lobby);
    broadcastLobby(lobby);
    await sendStartedLobbyToMembers(lobby);
    void scheduleTurnTimers(hand.id);
  });
}

function continuationHandId(hand: any) {
  return hand.nextHandId ?? hand.nextReplayHandId;
}

async function lobbyForCurrentHand(handId: string) {
  return (await store.listLobbies() as Lobby[]).find(candidate => (
    candidate.status === 'started' && candidate.handId === handId
  ));
}

function finishVotePlayer(hand: any, message: any) {
  return hand.players.find((candidate: any) => (
    candidate.id === message.playerId && candidate.token === message.token && !candidate.isBot
  ));
}

function completeEarlyFinishIfUnanimous(hand: any) {
  const request = hand.earlyFinishRequest;
  if (!request || request.status !== 'pending') return;
  const approvals = new Set<string>(request.approvals ?? []);
  if (!(request.requiredPlayerIds ?? []).every((playerId: string) => approvals.has(playerId))) return;
  request.status = 'approved';
  request.completedAt = Date.now();
  hand.partyFinishedEarly = true;
  hand.partyFinishedAt = request.completedAt;
}

async function updateEarlyFinishVote(ws: WebSocket, message: any, mode: 'request' | 'vote') {
  const connection = playerConnections.get(ws);
  if (
    !connection
    || connection.handId !== message.handId
    || connection.playerId !== message.playerId
  ) {
    throw new Error('join player first');
  }

  const lobby = await lobbyForCurrentHand(message.handId);
  if (!lobby) throw new Error('table is no longer on this deal');

  return withLobbyLock(lobby.id, async () => {
    const currentLobby = await getActiveLobby(lobby.id) as Lobby | null;
    if (!currentLobby || currentLobby.handId !== message.handId) {
      throw new Error('table is no longer on this deal');
    }
    const hand = await getActiveHand(message.handId);
    if (!hand) throw new Error('hand not found');
    normalizeHand(hand);
    const player = finishVotePlayer(hand, message);
    if (!player) throw new Error('player not found');
    if (hand.stage !== 'showdown') throw new Error('finish is available after the deal');
    if (continuationHandId(hand)) throw new Error('next deal already started');
    if (hand.partyFinishedEarly) throw new Error('table already finished');

    if (mode === 'request') {
      const host = currentLobby.members.find(member => member.id === currentLobby.hostMemberId);
      if (host?.playerId !== player.id) throw new Error('host only');

      const requiredPlayerIds = hand.players.map((candidate: any) => candidate.id);
      const approvals = hand.players
        .filter((candidate: any) => candidate.isBot || candidate.id === player.id)
        .map((candidate: any) => candidate.id);
      hand.earlyFinishRequest = {
        status: 'pending',
        requestedAt: Date.now(),
        requestedByPlayerId: player.id,
        requiredPlayerIds,
        approvals,
      };
      completeEarlyFinishIfUnanimous(hand);
    } else {
      const request = hand.earlyFinishRequest;
      if (!request || request.status !== 'pending') throw new Error('no finish vote in progress');
      if (!(request.requiredPlayerIds ?? []).includes(player.id)) {
        throw new Error('player is not part of this vote');
      }
      if (message.approve === true) {
        request.approvals = [...new Set<string>([...(request.approvals ?? []), player.id])];
        completeEarlyFinishIfUnanimous(hand);
      } else {
        request.status = 'rejected';
        request.rejectedByPlayerId = player.id;
        request.completedAt = Date.now();
      }
    }

    hand.revision = (hand.revision ?? 0) + 1;
    await store.updateHand(hand);
    await recordBoundPlayerActivity(ws);
    ws.send(JSON.stringify({ type: 'player_state', data: await playerState(hand, player) }));
    broadcastHandUpdated(hand);
  });
}

async function getOrCreateContinuationDeal(hand: any, fallbackPlayers: number, mode: 'new' | 'replay') {
  if (continuationLocks.has(hand.id)) {
    return continuationLocks.get(hand.id);
  }

  const pending = (async () => {
    const latestHand = await store.getHand(hand.id) ?? hand;
    normalizeHand(latestHand);
    if (latestHand.stage !== 'showdown') throw new Error('hand is still in progress');
    if (latestHand.partyFinishedEarly) throw new Error('table already finished');
    if (latestHand.earlyFinishRequest?.status === 'pending') {
      throw new Error('finish vote in progress');
    }

    const existingId = continuationHandId(latestHand);
    if (existingId) {
      const existingHand = await store.getHand(existingId);
      if (existingHand) return existingHand;
    }

    if (mode === 'new') {
      const remainingPlayers = [...stacksAfterPayout(latestHand).values()].filter(stack => stack > 0);
      if (remainingPlayers.length <= 1) {
        throw new Error('tournament is complete');
      }
    }

    const nextHand = mode === 'replay' && latestHand.players?.length
      ? replayHandLayout(latestHand)
      : nextPartyHand(latestHand.players?.length ? latestHand : dealHand(fallbackPlayers));
    prepareDealAudit(nextHand);
    prepareHumanTurnClock(nextHand, true);
    await store.saveHand(nextHand);
    latestHand.nextHandId = nextHand.id;
    if (mode === 'replay') {
      latestHand.nextReplayHandId = nextHand.id;
    }
    latestHand.revision = (latestHand.revision ?? 0) + 1;
    await store.updateHand(latestHand);

    return nextHand;
  })();

  continuationLocks.set(hand.id, pending);

  try {
    return await pending;
  } finally {
    continuationLocks.delete(hand.id);
  }
}

async function findHandByQuery(query: string) {
  const text = query.trim().toUpperCase();
  if (!text) return null;

  const savedHand = await store.findHandByPublicQuery(text);

  if (savedHand) return normalizeHand(savedHand);

  try {
    const restoredHand = dealHandFromCode(text);
    await store.saveHand(restoredHand);
    return restoredHand;
  } catch {
    return null;
  }
}

app.get('/admin/hands', requireAdmin, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const [hands, total] = await Promise.all([
    store.listHands(limit, offset),
    store.countHands(),
  ]);

  res.json({ hands, total, limit, offset });
});
const ADMIN_STATS_CACHE_TTL_MS = 60_000;
let adminStatsCache: {
  expiresAt: number;
  revision: number;
  value: Awaited<ReturnType<typeof store.getAnalyticsStats>>;
} | undefined;
let adminStatsInFlight: {
  revision: number;
  request: ReturnType<typeof store.getAnalyticsStats>;
} | undefined;
app.get('/admin/stats', requireAdmin, async (_req, res) => {
  const revision = store.getAnalyticsStatsRevision();
  if (adminStatsCache
    && adminStatsCache.expiresAt > Date.now()
    && adminStatsCache.revision === revision) {
    res.json(adminStatsCache.value);
    return;
  }

  let inFlight = adminStatsInFlight;
  if (!inFlight || inFlight.revision !== revision) {
    inFlight = { revision, request: store.getAnalyticsStats() };
    adminStatsInFlight = inFlight;
  }
  const startedAt = Date.now();
  try {
    const stats = await inFlight.request;
    if (store.getAnalyticsStatsRevision() === inFlight.revision) {
      adminStatsCache = {
        expiresAt: Date.now() + ADMIN_STATS_CACHE_TTL_MS,
        revision: inFlight.revision,
        value: stats,
      };
    }
    console.info('Admin stats generated', { durationMs: Date.now() - startedAt });
    res.json(stats);
  } catch (error) {
    console.error('Admin stats generation failed', error);
    res.status(500).json({ error: 'Failed to generate admin statistics' });
  } finally {
    if (adminStatsInFlight === inFlight) adminStatsInFlight = undefined;
  }
});
app.get('/admin/hands/:id', requireAdmin, async (req, res) => {
  const h = await store.getHand(req.params.id);
  if (!h) return res.status(404).send('Not found');
  normalizeHand(h);
  if (h.cardsRevealed) h.result = evaluateOmahaHiLo(h);
  res.json(h);
});
app.get('/api/version', (req, res) => {
  res.json({
    commit: commitSha,
    shortCommit: commitSha === 'dev' ? 'dev' : commitSha.slice(0, 7),
    buildTimeGmt,
  });
});
app.get('/api/archive', async (req, res) => {
  const page = req.query.page === undefined ? 1 : Number(req.query.page);
  if (!Number.isSafeInteger(page) || page < 1) {
    return res.status(400).json({ error: 'Page must be a positive integer' });
  }
  try {
    res.json(await store.getArchivePage(page));
  } catch (error) {
    console.error('Could not load archive', error);
    res.status(500).json({ error: 'Could not load archive' });
  }
});
app.get('/api/archive/:partyId/stacks', async (req, res) => {
  const partyId = req.params.partyId.trim();
  if (!partyId || partyId.length > 100) {
    return res.status(400).json({ error: 'Invalid party ID' });
  }
  try {
    const hands = await store.listArchiveHands(partyId);
    if (!hands.length) return res.status(404).json({ error: 'Game not found' });
    res.json(buildArchiveStackHistory(hands));
  } catch (error) {
    console.error('Could not load archive stack history', error);
    res.status(500).json({ error: 'Could not load stack history' });
  }
});
app.post('/api/problems', async (req, res) => {
  const description = typeof req.body?.description === 'string'
    ? req.body.description.trim()
    : '';
  if (!description) {
    return res.status(400).json({ error: 'Description is required' });
  }
  if (description.length > 2000) {
    return res.status(400).json({ error: 'Description must be 2000 characters or fewer' });
  }

  const handId = typeof req.body?.handId === 'string'
    ? req.body.handId.trim().slice(0, 100)
    : '';
  const hand = handId ? await store.getHand(handId) : null;
  if (handId && !hand) {
    return res.status(404).json({ error: 'Hand not found' });
  }

  const page = typeof req.body?.page === 'string'
    ? req.body.page.trim().slice(0, 30)
    : 'unknown';
  const playerId = typeof req.body?.playerId === 'string'
    ? req.body.playerId.trim().slice(0, 100)
    : undefined;
  const lobbyId = typeof req.body?.lobbyId === 'string'
    ? req.body.lobbyId.trim().slice(0, 100)
    : undefined;
  const viewport = req.body?.viewport
    && Number.isFinite(req.body.viewport.width)
    && Number.isFinite(req.body.viewport.height)
    ? {
      width: Math.max(0, Math.round(req.body.viewport.width)),
      height: Math.max(0, Math.round(req.body.viewport.height)),
    }
    : undefined;

  const handSnapshot = hand ? diagnosticHandSnapshot(hand) : undefined;
  const problemData = {
    build: {
      commit: commitSha,
      buildTimeGmt,
    },
    context: {
      page,
      handId: hand?.id,
      playerId,
      lobbyId,
      viewport,
      userAgent: req.get('user-agent')?.slice(0, 500),
    },
    hand: handSnapshot,
  };
  const saved = await store.saveProblem(description, problemData);
  console.info(`problem #${saved.id} saved`);

  if (problemEmailDeliveryConfig) {
    console.info(`problem #${saved.id} email delivery started`);
    void emailProblem(problemEmailDeliveryConfig, { ...saved, description, ...problemData })
      .then(() => console.info(`problem #${saved.id} email delivery succeeded`))
      .catch(error => console.error(`problem #${saved.id} email delivery failed`, {
        name: error instanceof Error ? error.name : undefined,
        message: error instanceof Error ? error.message : String(error),
        code: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
        command: error && typeof error === 'object' && 'command' in error ? error.command : undefined,
        response: error && typeof error === 'object' && 'response' in error ? error.response : undefined,
      }));
  } else {
    console.info(`problem #${saved.id} email delivery skipped`);
  }

  res.status(201).json(saved);
});
app.get('/api/problems/:id', async (req, res) => {
  const expectedToken = process.env.PROBLEM_API_TOKEN;
  if (expectedToken && req.get('authorization') !== `Bearer ${expectedToken}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1000) {
    return res.status(400).json({ error: 'Problem ID must be an integer starting at 1000' });
  }

  const problem = await store.getProblem(id);
  if (!problem) return res.status(404).json({ error: 'Problem not found' });
  res.json(problem);
});
app.get('/api/player/:handId/:playerId/:token', async (req, res) => {
  const hand = await getActiveHand(req.params.handId);
  if (!hand) return res.status(404).send('Not found');

  const player = hand.players.find((p: any) => p.id === req.params.playerId && p.token === req.params.token);
  if (!player) return res.status(403).send('Forbidden');

  res.json(await playerState(hand, player));
});

app.post('/api/player/:handId/:playerId/:token/shared-name', async (req, res) => {
  await withHandTurnLock(req.params.handId, async () => {
    try {
      const hand = await getActiveHand(req.params.handId);
      const player = hand?.players.find((p: any) => p.id === req.params.playerId && p.token === req.params.token && !p.isBot);
      if (!hand || !player) { res.status(403).json({ error: 'unauthorized' }); return; }
      try { nameSharedPlayer(hand, player.id, req.body?.name); }
      catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
      hand.revision = (hand.revision ?? 0) + 1;
      await store.updateHand(hand);
      broadcastHandUpdated(hand);
      res.setHeader('Cache-Control', 'no-store');
      res.json(await playerState(hand, player));
    } catch (error) {
      console.error('Shared player name failed', error);
      res.status(500).json({ error: 'could not save name' });
    }
  });
});
app.get('/api/player/:handId/:playerId/:token/score', async (req, res) => {
  const hand = await getActiveHand(req.params.handId);
  if (!hand) return res.status(404).send('Not found');

  const player = hand.players.find((candidate: any) => (
    candidate.id === req.params.playerId && candidate.token === req.params.token
  ));
  if (!player) return res.status(403).send('Forbidden');

  res.json(await partyScore(hand));
});
// Short-lived capability URL issued only to authenticated subscribers, never a player token.
app.get('/api/commentary/audio/:id/:key', (req, res) => {
  const audio = commentator.getAudio(req.params.id, req.params.key);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!audio) return res.status(404).end();
  res.type('audio/mpeg').send(audio);
});

app.post('/api/voice/token', async (req, res) => {
  if (!voiceConfig) return res.status(503).json({ error: 'Voice chat is not configured' });

  const { handId, playerId, token } = req.body ?? {};
  if (![handId, playerId, token].every(value => typeof value === 'string')) {
    return res.status(400).json({ error: 'Invalid voice credentials' });
  }

  const hand = await getActiveHand(handId);
  if (!hand) return res.status(404).json({ error: 'Table not found' });
  normalizeHand(hand);
  const player = hand.players.find((candidate: any) => (
    candidate.id === playerId && candidate.token === token && !candidate.isBot
  ));
  if (!player) return res.status(403).json({ error: 'Forbidden' });

  res.json(await createVoiceJoinToken(voiceConfig, {
    partyId: hand.partyId ?? hand.id,
    playerId: player.id,
    playerName: player.name ?? player.id,
  }));
});

if (staticDir) {
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/admin/')) {
      next();
      return;
    }

    if (/^\/(player|lobby|share|debug)\//.test(req.path)) {
      res.sendFile(path.join(staticDir, 'game.html'));
      return;
    }
    res.setHeader('X-Robots-Tag', 'noindex, follow');
    res.status(404).type('html').send('<!doctype html><html lang="en"><head><meta name="robots" content="noindex"><title>Page not found | Omaha Hi-Lo</title></head><body><h1>Page not found / Страница не найдена</h1><a href="/">Play Omaha Hi-Lo / Играть</a></body></html>');
  });
}

wss.on('connection', (ws, req) => {
  connectionContexts.set(ws, { scope: 'home' });
  // simple protocol: client sends JSON {action: "join", tableId, role: "player"|"admin"}
  ws.on('message', async (data) => {
    let receivedCommandId: string | undefined;
    try {
      const msg = JSON.parse(data.toString());
      receivedCommandId = typeof msg.commandId === 'string' ? msg.commandId : undefined;
      if (msg.action === 'client_ping') {
        ws.send(JSON.stringify({ type: 'server_pong' }));
      } else if (msg.action === 'create_lobby') {
        await createLobby(ws, msg);
      } else if (msg.action === 'list_open_lobbies') {
        ws.send(JSON.stringify({ type: 'open_lobbies', data: await listOpenLobbies() }));
      } else if (msg.action === 'find_lobby_by_pin') {
        await findLobbyByPin(ws, msg);
      } else if (msg.action === 'view_lobby') {
        await viewLobby(ws, msg);
      } else if (msg.action === 'join_lobby') {
        await joinLobby(ws, msg);
      } else if (msg.action === 'check_lobby_resume') {
        await checkLobbyResume(ws, msg);
      } else if (msg.action === 'lobby_add_bot') {
        await addLobbyBot(ws, msg);
      } else if (msg.action === 'lobby_update_host_name') {
        await updateLobbyHostName(ws, msg);
      } else if (msg.action === 'lobby_remove_bot') {
        await removeLobbyBot(ws, msg);
      } else if (msg.action === 'lobby_move_member') {
        await moveLobbyMember(ws, msg);
      } else if (msg.action === 'lobby_set_replay') {
        await setLobbyReplay(ws, msg);
      } else if (msg.action === 'lobby_start') {
        await startLobby(ws, msg);
      } else if (msg.action === 'lobby_exit') {
        await exitLobby(ws, msg);
      } else if (msg.action === 'lobby_restart') {
        await restartLobby(ws, msg);
      } else if (msg.action === 'lobby_activity') {
        await withLobbyLock(msg.lobbyId, async () => {
          const { lobby } = await authenticatedLobby(ws, msg);
          broadcastLobby(lobby);
        });
      } else if (msg.action === 'request_early_finish') {
        await updateEarlyFinishVote(ws, msg, 'request');
      } else if (msg.action === 'vote_early_finish') {
        await updateEarlyFinishVote(ws, msg, 'vote');
      } else if (msg.action === 'deal') {
        await createAndSendDeal(
          ws,
          msg.players || 2,
          Array.isArray(msg.playerNames) ? msg.playerNames : [],
          Array.isArray(msg.playerBots) ? msg.playerBots : [],
        );
      } else if (msg.action === 'new_deal') {
        const hand = msg.handId ? await getActiveHand(msg.handId) : null;
        if (hand) {
          requireNewDealAccess(ws, hand, msg);
          if (playerConnections.has(ws)) await recordBoundPlayerActivity(ws);
          const nextHand = await getOrCreateContinuationDeal(hand, msg.players || 2, 'new');
          const requestingPlayer = playerConnections.get(ws);
          const entered = requestingPlayer
            ? await markPlayerEntered(nextHand, requestingPlayer.playerId)
            : false;
          await moveLobbyToHand(hand.id, nextHand);
          const updatedPreviousHand = await store.getHand(hand.id);
          if (updatedPreviousHand) broadcastHandUpdated(updatedPreviousHand);
          if (entered) broadcastHandUpdated(nextHand);
          sendDeal(ws, nextHand);
          broadcastPublicDeal(ws, nextHand);
          void scheduleTurnTimers(nextHand.id);
        } else {
          await createAndSendDeal(
            ws,
            msg.players || 2,
            Array.isArray(msg.playerNames) ? msg.playerNames : [],
            Array.isArray(msg.playerBots) ? msg.playerBots : [],
          );
        }
      } else if (msg.action === 'replay_deal') {
        const hand = msg.handId
          ? await getActiveHand(msg.handId)
          : typeof msg.handQuery === 'string'
            ? await findHandByQuery(msg.handQuery)
            : null;
        if (hand) {
          requireContinuationAccess(ws, hand, msg);
          if (playerConnections.has(ws)) await recordBoundPlayerActivity(ws);
          const replayHand = await getOrCreateContinuationDeal(hand, msg.players || 2, 'replay');
          const requestingPlayer = playerConnections.get(ws);
          const entered = requestingPlayer
            ? await markPlayerEntered(replayHand, requestingPlayer.playerId)
            : false;
          await moveLobbyToHand(hand.id, replayHand);
          const updatedPreviousHand = await store.getHand(hand.id);
          if (updatedPreviousHand) broadcastHandUpdated(updatedPreviousHand);
          if (entered) broadcastHandUpdated(replayHand);
          sendDeal(ws, replayHand);
          broadcastPublicDeal(ws, replayHand);
          void scheduleTurnTimers(replayHand.id);
        } else {
          throw new Error('hand not found');
        }
      } else if (msg.action === 'list') {
        ws.send(JSON.stringify({ type: 'hands_list', data: await store.listHands() }));
      } else if (msg.action === 'join_player') {
        const hand = await getActiveHand(msg.handId);
        if (!hand) throw new Error('hand not found');
        normalizeHand(hand);
        const player = hand.players.find((p: any) => p.id === msg.playerId && p.token === msg.token);
        if (!player) throw new Error('player not found');
        const wasConnected = connectedPlayerIds(hand.id).has(player.id);
        await recordPlayerConnection(ws, req, hand, player, msg.client);
        const entered = await markPlayerEntered(hand, player.id);
        ws.send(JSON.stringify({ type: 'player_state', data: await playerState(hand, player) }));
        if (entered || !wasConnected) broadcastHandUpdated(hand);
        // Bot timers live in memory and disappear when the server restarts. A
        // player reconnecting to an unfinished hand must also wake the bot up.
        void scheduleTurnTimers(hand.id);
      } else if (msg.action === 'commentary_preferences') {
        if (!playerConnections.has(ws)) throw new Error('player not found');
        const preference = commentaryPreference(msg.preference);
        if (!preference) throw new Error('invalid commentary preferences');
        const previous = commentaryPreferences.get(ws);
        if (commentator.enabled && (previous?.mode !== preference.mode || previous?.locale !== preference.locale)) {
          commentaryLog('Commentary subscription', { mode: preference.mode, locale: preference.locale });
        }
        commentaryPreferences.set(ws, preference);
      } else if (msg.action === 'training_advice') {
        const connection = playerConnections.get(ws);
        if (!connection) throw new Error('player not found');
        const hand = await getActiveHand(connection.handId);
        if (!hand) throw new Error('hand not found');
        normalizeHand(hand);
        const player = hand.players.find((candidate: any) => candidate.id === connection.playerId);
        if (!player || player.isBot) throw new Error('player not found');
        if (!hand.players.some((candidate: any) => candidate.isBot)) return;
        if (hand.stage === 'showdown' || hand.currentPlayerId !== player.id || player.folded) {
          return;
        }
        const locale = msg.locale === 'ru' ? 'ru' : 'en';
        const advice = createTrainingAdvice(hand, player, locale);
        const audioUrl = await commentator.synthesizeAdvice(advice.text, locale);
        advisedHumanTurns.mark(hand, player.id);
        ws.send(JSON.stringify({ type: 'training_advice', data: { ...advice, ...(audioUrl ? { audioUrl } : {}) } }));
      } else if (msg.action === 'player_move') {
        if (receivedCommandId && receivedCommandId.length > 100) {
          throw new Error('invalid command id');
        }
        const marker = receivedCommandId
          ? `${msg.playerId}:${receivedCommandId}`
          : undefined;
        const commandKey = marker ? `${msg.handId}:${marker}` : undefined;

        const applyMove = () => withHandTurnLock(msg.handId, async () => {
          const hand = await getActiveHand(msg.handId);
          if (!hand) throw new Error('hand not found');
          normalizeHand(hand);
          const player = hand.players.find((p: any) => p.id === msg.playerId && p.token === msg.token);
          if (!player) throw new Error('player not found');

          if (marker && hand.processedCommandIds?.includes(marker)) {
            return { hand, player, duplicate: true, suppressCommentary: false };
          }

          if (!playerConnections.has(ws)) {
            await recordPlayerConnection(ws, req, hand, player, msg.client);
          }
          const suppressCommentary = advisedHumanTurns.consume(hand, player.id);
          recordPlayerMove(hand, player.id, msg.move as PlayerMove, msg.amount, msg.betSize);
          prepareHumanTurnClock(hand, true);
          if (marker) {
            hand.processedCommandIds = [...(hand.processedCommandIds ?? []), marker].slice(-100);
          }
          await store.updateHand(hand);
          await store.recordGameActivity(hand.partyId ?? hand.id);
          await recordBoundPlayerActivity(ws);
          return { hand, player, duplicate: false, suppressCommentary };
        });

        let result;
        const inFlight = commandKey ? playerMoveCommands.get(commandKey) : undefined;
        if (inFlight) {
          result = await inFlight;
        } else {
          const command = applyMove();
          if (commandKey) playerMoveCommands.set(commandKey, command);
          try {
            result = await command;
          } finally {
            if (commandKey && playerMoveCommands.get(commandKey) === command) {
              playerMoveCommands.delete(commandKey);
            }
          }
        }

        ws.send(JSON.stringify({ type: 'player_state', data: await playerState(result.hand, result.player) }));
        if (receivedCommandId) {
          ws.send(JSON.stringify({
            type: 'command_ack',
            commandId: receivedCommandId,
            duplicate: result.duplicate,
            revision: result.hand.revision ?? 0,
          }));
        }
        if (!result.duplicate && !inFlight) {
          clearHumanTurnTimer(result.hand.id);
          broadcastHandUpdated(result.hand);
          if (!result.suppressCommentary) commentOnHandAction(result.hand);
          void scheduleTurnTimers(result.hand.id);
        }
      } else if (msg.action === 'player_activity') {
        if (playerConnections.has(ws)) await recordBoundPlayerActivity(ws);
      } else if (msg.action === 'replay' && msg.id) {
        const h = await store.getHand(msg.id);
        if (h) {
          normalizeHand(h);
          const replayState = publicHandState(h);
          if (h.stage === 'showdown') {
            replayState.players = replayState.players.map((player: any) => ({
              ...player,
              hole: h.players.find((candidate: any) => candidate.id === player.id)?.hole,
            }));
          }
          ws.send(JSON.stringify({ type: 'hand_full', data: replayState }));
        }
        else ws.send(JSON.stringify({ type: 'error', message: 'not found' }));
      }
    } catch (e) {
      ws.send(JSON.stringify({
        type: 'error',
        message: e instanceof Error ? e.message : 'invalid',
        commandId: receivedCommandId,
      }));
    }
  });
  ws.on('close', () => {
    const playerConnection = playerConnections.get(ws);
    lobbyConnections.delete(ws);
    playerConnections.delete(ws);
    commentaryPreferences.delete(ws);
    connectionContexts.delete(ws);
    if (
      playerConnection
      && !connectedPlayerIds(playerConnection.handId).has(playerConnection.playerId)
    ) {
      void store.getHand(playerConnection.handId)
        .then((hand) => { if (hand) broadcastHandUpdated(hand); })
        .catch(error => console.error('player disconnect broadcast failed', error));
    }
  });
});

const PORT = process.env.PORT ? Number(process.env.PORT) : 4000;
server.listen(PORT, () => {
  console.log(`Server listening on ${PORT}`);
});

void recoverTurnTimers().catch(error => console.error('turn timer recovery failed', error));

const lobbyExpiryTimer = setInterval(() => {
  void expireWaitingLobbies().catch(error => console.error('lobby expiry failed', error));
}, Math.min(30_000, lobbyWaitMs));
lobbyExpiryTimer.unref();
void expireWaitingLobbies().catch(error => console.error('lobby expiry recovery failed', error));
