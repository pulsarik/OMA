import sqlite3 from 'sqlite3';
import { open, Database } from 'sqlite';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import fs from 'fs/promises';
import path from 'path';
import { addArchiveRow, archiveCacheSignature, buildArchiveRows, createArchiveSummary, groupArchiveHands, refreshCachedArchiveRows } from './archive';
import { DealtHand, forkPartyFromHand } from './game';

export default class HandStore {
  private db?: Database<sqlite3.Database, sqlite3.Statement>;
  private initializing?: Promise<void>;
  private saveQueue: Promise<void> = Promise.resolve();
  private forkQueue: Promise<void> = Promise.resolve();
  private analyticsStatsRevision = 0;
  constructor(public filename: string) {}

  getAnalyticsStatsRevision() {
    return this.analyticsStatsRevision;
  }

  private markAnalyticsStatsChanged() {
    this.analyticsStatsRevision += 1;
  }

  async init() {
    if (this.initializing) return this.initializing;
    if (this.db) return;
    this.initializing = this.initialize();
    try {
      await this.initializing;
    } catch (error) {
      this.db = undefined;
      throw error;
    } finally {
      this.initializing = undefined;
    }
  }

  private async initialize() {
    await fs.mkdir(path.dirname(this.filename), { recursive: true });
    this.db = await open({ filename: this.filename, driver: sqlite3.Database });
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS shared_deals (
        token TEXT PRIMARY KEY, expires INTEGER NOT NULL, hero_id TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fork_counters (root TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_party_cache (
        first_hand_id TEXT PRIMARY KEY, signature TEXT NOT NULL, rows_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commentary_events (
        id TEXT PRIMARY KEY, party_id TEXT NOT NULL, hand_number INTEGER NOT NULL, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS commentary_party ON commentary_events(party_id, created);
      CREATE TABLE IF NOT EXISTS commentary_lines (
        event_id TEXT NOT NULL, locale TEXT NOT NULL, text TEXT NOT NULL,
        PRIMARY KEY(event_id, locale)
      );
      CREATE TABLE IF NOT EXISTS commentary_usage (bucket TEXT PRIMARY KEY, amount INTEGER NOT NULL);
    `);
    await this.db.run(`CREATE TABLE IF NOT EXISTS hands (
      id TEXT PRIMARY KEY, created INTEGER, party_id TEXT, data TEXT
    )`);
    await this.db.run(`CREATE TABLE IF NOT EXISTS lobbies (
      id TEXT PRIMARY KEY, created INTEGER, hand_id TEXT, last_activity INTEGER, data TEXT
    )`);
    const handColumns = await this.db.all('PRAGMA table_info(hands)');
    if (!handColumns.some((column: any) => column.name === 'party_id')) {
      await this.db.run('ALTER TABLE hands ADD COLUMN party_id TEXT');
    }
    const lobbyColumns = await this.db.all('PRAGMA table_info(lobbies)');
    if (!lobbyColumns.some((column: any) => column.name === 'hand_id')) {
      await this.db.run('ALTER TABLE lobbies ADD COLUMN hand_id TEXT');
    }
    if (!lobbyColumns.some((column: any) => column.name === 'last_activity')) {
      await this.db.run('ALTER TABLE lobbies ADD COLUMN last_activity INTEGER');
    }
    await this.db.run(`
      CREATE TABLE IF NOT EXISTS party_sessions (
        party_id TEXT PRIMARY KEY,
        created INTEGER NOT NULL,
        last_activity INTEGER NOT NULL
      )
    `);
    await this.db.run('CREATE INDEX IF NOT EXISTS party_sessions_activity ON party_sessions(last_activity)');
    const savedHands = await this.db.all('SELECT id, data FROM hands WHERE party_id IS NULL');
    for (const row of savedHands) {
      const hand = JSON.parse(row.data);
      const partyId = hand.partyId ?? hand.id ?? row.id;
      await this.db.run('UPDATE hands SET party_id = ? WHERE id = ?', partyId, row.id);
    }
    await this.db.run(`
      INSERT INTO party_sessions(party_id, created, last_activity)
      SELECT party_id, MIN(created), MAX(created)
      FROM hands
      WHERE party_id IS NOT NULL
      GROUP BY party_id
      ON CONFLICT(party_id) DO NOTHING
    `);
    const savedLobbies = await this.db.all(`
      SELECT id, data FROM lobbies
      WHERE hand_id IS NULL AND data LIKE '%"handId"%'
    `);
    for (const row of savedLobbies) {
      const lobby = JSON.parse(row.data);
      await this.db.run(
        'UPDATE lobbies SET hand_id = ?, last_activity = COALESCE(last_activity, created) WHERE id = ?',
        lobby.handId ?? null,
        row.id,
      );
    }
    await this.db.run('UPDATE lobbies SET last_activity = created WHERE last_activity IS NULL');
    await this.db.run('CREATE INDEX IF NOT EXISTS hands_party ON hands(party_id)');
    await this.db.run('CREATE INDEX IF NOT EXISTS lobbies_hand ON lobbies(hand_id)');
    await this.db.run('CREATE INDEX IF NOT EXISTS lobbies_activity ON lobbies(last_activity)');
    await this.db.run(`
      CREATE TABLE IF NOT EXISTS analytics_hands (
        id TEXT PRIMARY KEY,
        created INTEGER NOT NULL,
        data TEXT NOT NULL
      )
    `);
    await this.db.run(`
      CREATE TABLE IF NOT EXISTS public_code_counters (
        kind TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      )
    `);
    await this.db.run(`
      INSERT INTO public_code_counters(kind, value)
      SELECT 'hand', MAX(numeric_code) FROM (
        SELECT COALESCE(MAX(CASE
          WHEN json_extract(data, '$.handCode') GLOB 'HA[0-9]*'
          THEN CAST(substr(json_extract(data, '$.handCode'), 3) AS INTEGER)
          ELSE 0 END), 0) AS numeric_code FROM hands
        UNION ALL
        SELECT COUNT(*) AS numeric_code FROM (
          SELECT id FROM hands UNION ALL SELECT id FROM analytics_hands
        )
      )
      WHERE 1
      ON CONFLICT(kind) DO NOTHING
    `);
    await this.db.run(`
      INSERT INTO public_code_counters(kind, value)
      SELECT 'party', COALESCE(MAX(CASE
        WHEN json_extract(data, '$.partyCode') GLOB 'PA[0-9]*'
        THEN CAST(substr(json_extract(data, '$.partyCode'), 3) AS INTEGER)
        ELSE 0 END), 0)
      FROM (
        SELECT data FROM hands UNION ALL SELECT data FROM analytics_hands
      )
      WHERE 1
      ON CONFLICT(kind) DO NOTHING
    `);
    await this.db.run(`
      CREATE TABLE IF NOT EXISTS analytics_activity (
        party_id TEXT PRIMARY KEY,
        first_activity INTEGER NOT NULL,
        last_activity INTEGER NOT NULL,
        active_ms INTEGER NOT NULL DEFAULT 0,
        event_count INTEGER NOT NULL DEFAULT 1
      )
    `);
    await this.db.run(`
      CREATE TABLE IF NOT EXISTS analytics_visits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        party_id TEXT NOT NULL,
        hand_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        ip TEXT,
        user_agent TEXT,
        device_type TEXT,
        platform TEXT,
        screen_width INTEGER,
        screen_height INTEGER,
        viewport_width INTEGER,
        viewport_height INTEGER,
        pixel_ratio REAL,
        client_cookie TEXT,
        player_name TEXT
      )
    `);
    const analyticsVisitColumns = await this.db.all('PRAGMA table_info(analytics_visits)');
    if (!analyticsVisitColumns.some((column: any) => column.name === 'client_cookie')) {
      await this.db.run('ALTER TABLE analytics_visits ADD COLUMN client_cookie TEXT');
    }
    if (!analyticsVisitColumns.some((column: any) => column.name === 'player_name')) {
      await this.db.run('ALTER TABLE analytics_visits ADD COLUMN player_name TEXT');
    }
    for (const column of ['country', 'source']) {
      if (!analyticsVisitColumns.some((existing: any) => existing.name === column)) {
        await this.db.run(`ALTER TABLE analytics_visits ADD COLUMN ${column} TEXT`);
      }
    }
    await this.db.run('CREATE INDEX IF NOT EXISTS analytics_visits_party ON analytics_visits(party_id)');
    await this.db.run('CREATE INDEX IF NOT EXISTS analytics_visits_created ON analytics_visits(created DESC)');
    await this.db.run(`
      CREATE TABLE IF NOT EXISTS problems (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created INTEGER NOT NULL,
        description TEXT NOT NULL,
        data TEXT NOT NULL
      )
    `);
    await this.db.run(`
      INSERT INTO sqlite_sequence(name, seq)
      SELECT 'problems', 999
      WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'problems')
    `);
    await this.db.run(`UPDATE sqlite_sequence SET seq = 999 WHERE name = 'problems' AND seq < 999`);
  }

  private async getDb() {
    if (this.initializing) await this.initializing;
    else if (!this.db) await this.init();
    return this.db!;
  }

  private code(prefix: string, value: number) {
    return `${prefix}${String(value).padStart(4, '0')}`;
  }

  private async observePublicCode(kind: 'hand' | 'party', code: unknown) {
    const prefix = kind === 'hand' ? 'HA' : 'PA';
    const match = typeof code === 'string' ? new RegExp(`^${prefix}(\\d+)$`).exec(code) : null;
    if (!match) return;
    const db = await this.getDb();
    await db.run(`INSERT INTO public_code_counters(kind, value) VALUES(?, ?)
      ON CONFLICT(kind) DO UPDATE SET value = MAX(value, excluded.value)`, kind, Number(match[1]));
  }

  private async nextPublicCode(kind: 'hand' | 'party') {
    const db = await this.getDb();
    const row = await db.get<{ value: number }>(`INSERT INTO public_code_counters(kind, value) VALUES(?, 1)
      ON CONFLICT(kind) DO UPDATE SET value = value + 1 RETURNING value`, kind);
    return this.code(kind === 'hand' ? 'HA' : 'PA', row!.value);
  }

  private async assignPublicCodes(hand: any) {
    const db = await this.getDb();
    if (hand.handCode) await this.observePublicCode('hand', hand.handCode);
    else hand.handCode = await this.nextPublicCode('hand');

    if (hand.partyCode) {
      await this.observePublicCode('party', hand.partyCode);
      return;
    }

    if (!hand.partyCode && hand.forkRootCode) {
      const row = await db.get(`INSERT INTO fork_counters(root, value) VALUES(?, 1)
        ON CONFLICT(root) DO UPDATE SET value = value + 1 RETURNING value`, hand.forkRootCode);
      hand.partyCode = `${hand.forkRootCode}-${row.value}`;
      return;
    }

    if (hand.partyId) {
      const existing = await db.get<{ partyCode?: string }>(`
        SELECT json_extract(data, '$.partyCode') AS partyCode FROM hands
        WHERE party_id = ? AND json_extract(data, '$.partyCode') IS NOT NULL
        LIMIT 1
      `, hand.partyId);
      if (existing?.partyCode) {
        hand.partyCode = existing.partyCode;
        await this.observePublicCode('party', hand.partyCode);
        return;
      }
    }

    hand.partyCode = await this.nextPublicCode('party');
  }

  // Keep the common (non-forked) party aggregate warm as hands are saved.
  // Legacy cross-party links are still reconciled by getArchivePage's signature check.
  private async refreshPartyArchive(partyId: string) {
    const db = await this.getDb();
    const records = await db.all<{ id: string; data: string }[]>(
      'SELECT id, data FROM hands WHERE party_id = ? ORDER BY created ASC, id ASC', partyId,
    );
    if (!records.length) return;
    const hands = records.map(record => JSON.parse(record.data));
    const partyRows = buildArchiveRows(hands);
    if (partyRows.length !== 1) return;
    const ordered = [...hands].sort((a, b) =>
      (a.handNumber ?? 1) - (b.handNumber ?? 1) || a.created - b.created || a.id.localeCompare(b.id));
    const firstHandId = ordered[0].id;
    const signature = archiveCacheSignature(ordered);
    await db.run(`INSERT INTO archive_party_cache(first_hand_id, signature, rows_json)
      VALUES(?, ?, ?) ON CONFLICT(first_hand_id) DO UPDATE SET
      signature = excluded.signature, rows_json = excluded.rows_json`,
    firstHandId, signature, JSON.stringify(partyRows));
  }

  async saveHand(hand: any) {
    let releaseSave!: () => void;
    const previousSave = this.saveQueue;
    this.saveQueue = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });

    await previousSave;
    try {
      const db = await this.getDb();
      const id = hand.id || uuidv4();
      await this.assignPublicCodes(hand);
      const created = hand.created ?? Date.now();
      await db.run(
        'INSERT INTO hands(id, created, party_id, data) VALUES(?,?,?,?)',
        id,
        created,
        hand.partyId ?? id,
        JSON.stringify(hand),
      );
      await db.run(`
        INSERT INTO party_sessions(party_id, created, last_activity)
        VALUES(?, ?, ?)
        ON CONFLICT(party_id) DO UPDATE SET
          last_activity = MAX(last_activity, excluded.last_activity)
      `, hand.partyId ?? id, created, created);
      if (hand.stage === 'showdown') await this.refreshPartyArchive(hand.partyId ?? id);
      this.markAnalyticsStatsChanged();
      return id;
    } finally {
      releaseSave();
    }
  }

  async updateHand(hand: any) {
    const db = await this.getDb();
    const existing = await db.get<{ partyId: string; data: string }>(
      'SELECT party_id AS partyId, data FROM hands WHERE id = ?',
      hand.id,
    );
    const previousHand = existing ? JSON.parse(existing.data) : undefined;
    await db.run(
      'UPDATE hands SET party_id = ?, data = ? WHERE id = ?',
      hand.partyId ?? hand.id,
      JSON.stringify(hand),
      hand.id,
    );
    const partyId = hand.partyId ?? hand.id;
    if (!previousHand
      || existing?.partyId !== partyId
      || previousHand.previousHandId !== hand.previousHandId) {
      await db.run('DELETE FROM archive_party_cache');
    } else {
      const firstHand = await db.get<{ id: string }>(
        `SELECT id FROM hands WHERE party_id = ?
          ORDER BY COALESCE(json_extract(data, '$.handNumber'), 1), created, id LIMIT 1`,
        partyId,
      );
      if (firstHand) {
        await db.run('DELETE FROM archive_party_cache WHERE first_hand_id = ?', firstHand.id);
      }
    }
    if (hand.stage === 'showdown') await this.refreshPartyArchive(hand.partyId ?? hand.id);
    this.markAnalyticsStatsChanged();
  }

  async shareHand(hand: DealtHand, heroId: string) {
    forkPartyFromHand(hand, heroId);
    const db = await this.getDb();
    const token = uuidv4();
    const expires = Date.now() + 30 * 24 * 60 * 60 * 1000;
    await db.run('DELETE FROM shared_deals WHERE expires <= ?', Date.now());
    await db.run('INSERT INTO shared_deals(token, expires, hero_id, data) VALUES(?, ?, ?, ?)',
      token, expires, heroId, JSON.stringify(hand));
    return { token, expires };
  }

  async claimSharedHand(token: string, claim: string) {
    let release!: () => void;
    const previous = this.forkQueue;
    this.forkQueue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      const db = await this.getDb();
      const share = await db.get('SELECT * FROM shared_deals WHERE token = ? AND expires > ?', token, Date.now());
      if (!share) return null;
      // Stable per-recipient ID also makes retries safe across server restarts.
      const handId = uuidv5(claim, token);
      const existing = await this.getHand(handId);
      if (existing) {
        return { hand: existing, heroId: share.hero_id };
      }
      const hand = forkPartyFromHand(JSON.parse(share.data), share.hero_id);
      hand.id = handId;
      await this.saveHand(hand);
      return { hand, heroId: share.hero_id };
    } finally { release(); }
  }

  async claimCommentary(event: { id: string; partyId: string; handId?: string; handNumber: number;
    createdAt: number; stage?: string }, cooldownMs: number, handGap: number) {
    const db = await this.getDb();
    const livePrefix = `${event.handId}:betting:`;
    const followsLive = Number(Boolean(event.stage) || (!event.stage && event.id === `${event.handId}:complete`));
    const live = Number(Boolean(event.stage));
    const result = await db.run(`INSERT OR IGNORE INTO commentary_events(id, party_id, hand_number, created)
      SELECT ?, ?, ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM (SELECT id, created, hand_number FROM commentary_events
          WHERE party_id = ? ORDER BY created DESC, rowid DESC LIMIT 1)
        WHERE created > ? OR (hand_number <= ? AND hand_number > ?
          AND NOT (? = 1 AND substr(id, 1, length(?)) = ?))
      ) AND (? = 0 OR 2 > (
        SELECT COUNT(*) FROM commentary_events WHERE party_id = ? AND substr(id, 1, length(?)) = ?
      ))`, event.id, event.partyId, event.handNumber, event.createdAt, event.partyId,
    event.createdAt - cooldownMs, event.handNumber, event.handNumber - handGap,
    followsLive, livePrefix, livePrefix, live, event.partyId, livePrefix, livePrefix);
    return result.changes === 1;
  }

  /** Atomic reservation: failed/ambiguous external calls retain their reservation. */
  async reserveCommentaryUsage(bucket: string, amount: number, limit: number) {
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > limit) return false;
    const db = await this.getDb();
    const result = await db.run(`INSERT INTO commentary_usage(bucket, amount) VALUES(?, ?)
      ON CONFLICT(bucket) DO UPDATE SET amount = amount + excluded.amount
      WHERE amount + excluded.amount <= ?`, bucket, amount, limit);
    return result.changes === 1;
  }

  async releaseCommentaryUsage(bucket: string, amount: number) {
    if (!Number.isSafeInteger(amount) || amount <= 0) return;
    const db = await this.getDb();
    await db.run('UPDATE commentary_usage SET amount = MAX(0, amount - ?) WHERE bucket = ?', amount, bucket);
  }

  async commentaryHistory(partyId: string, locale: string): Promise<string[]> {
    const db = await this.getDb();
    const rows = await db.all(`SELECT l.text FROM commentary_lines l JOIN commentary_events e ON e.id = l.event_id
      WHERE e.party_id = ? AND l.locale = ? ORDER BY e.created DESC LIMIT 3`, partyId, locale);
    return rows.map(row => row.text);
  }

  async saveCommentaryLine(eventId: string, locale: string, text: string) {
    const db = await this.getDb();
    await db.run('INSERT OR IGNORE INTO commentary_lines(event_id, locale, text) VALUES(?, ?, ?)', eventId, locale, text);
  }

  async listHands(limit = 20, offset = 0) {
    const db = await this.getDb();
    const rows = await db.all(
      'SELECT id, created FROM hands ORDER BY created DESC LIMIT ? OFFSET ?',
      limit,
      offset,
    );
    return rows;
  }

  async countHands() {
    const db = await this.getDb();
    const row = await db.get('SELECT COUNT(*) as count FROM hands');
    return row.count as number;
  }

  async getHand(id: string) {
    const db = await this.getDb();
    const row = await db.get('SELECT data FROM hands WHERE id = ?', id);
    if (!row) return null;
    return JSON.parse(row.data);
  }

  async findHandByPublicQuery(query: string) {
    const db = await this.getDb();
    const text = query.trim().toUpperCase();
    if (!text) return null;
    const handNumber = /^\d+$/.test(text) ? Number(text) : null;
    const row = await db.get<{ data: string }>(`
      SELECT data FROM hands
      WHERE upper(id) = ?
        OR upper(json_extract(data, '$.handCode')) = ?
        OR upper(json_extract(data, '$.dealCode')) = ?
        OR (? IS NOT NULL AND json_extract(data, '$.handNumber') = ?)
      ORDER BY created DESC
      LIMIT 1
    `, text, text, text, handNumber, handNumber);
    return row ? JSON.parse(row.data) : null;
  }

  async listAllHands() {
    const db = await this.getDb();
    const rows = await db.all('SELECT data FROM hands ORDER BY created ASC');
    return rows.map((row: any) => JSON.parse(row.data));
  }

  async listActiveHandIds() {
    const db = await this.getDb();
    const rows = await db.all<{ id: string }[]>(`SELECT id FROM hands
      WHERE COALESCE(json_extract(data, '$.stage'), '') <> 'showdown'
      ORDER BY created ASC`);
    return rows.map(row => row.id);
  }

  async getArchivePage(page = 1) {
    return this.loadArchivePage(page);
  }

  private async loadArchivePage(page: number) {
    const db = await this.getDb();
    const pageSize = 20;
    // Previous links preserve legacy party grouping. Aggregate one party at a
    // time so the summary covers every game without retaining the full archive.
    const metadata = await db.all<{
      id: string; partyId: string; previousHandId?: string; created: number; handNumber: number;
    }[]>(`SELECT id, party_id AS partyId, created,
      json_extract(data, '$.previousHandId') AS previousHandId,
      COALESCE(json_extract(data, '$.handNumber'), 1) AS handNumber FROM hands`);
    const parties = groupArchiveHands(metadata).map(hands => {
      hands.sort((a, b) => a.handNumber - b.handNumber || a.created - b.created || a.id.localeCompare(b.id));
      return hands;
    }).sort((a, b) => b[0].created - a[0].created || a[0].id.localeCompare(b[0].id));
    const total = parties.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(Math.max(1, Number.isSafeInteger(page) ? page : 1), totalPages);
    const pageStart = (currentPage - 1) * pageSize;
    const summary = createArchiveSummary();
    const rows: ReturnType<typeof buildArchiveRows> = [];
    // Load cached aggregates in one query instead of one query per party.
    // The signature changes when a new hand is appended to a party.
    const cachedRows = await db.all<{ first_hand_id: string; signature: string; rows_json: string }[]>(
      'SELECT first_hand_id, signature, rows_json FROM archive_party_cache',
    );
    const cacheById = new Map(cachedRows.map(row => [row.first_hand_id, row]));
    const signatures = parties.map(archiveCacheSignature);
    const rowsByPartyIndex = new Map<number, ReturnType<typeof buildArchiveRows>>();
    const uncachedParties = parties.flatMap((party, index) => {
      const cached = cacheById.get(party[0].id);
      if (cached?.signature === signatures[index]) {
        rowsByPartyIndex.set(index, JSON.parse(cached.rows_json));
        return [];
      }
      const legacySignature = party.map(hand => hand.id).join('|');
      return [{
        index,
        party,
        cachedRows: cached?.signature === legacySignature
          ? JSON.parse(cached.rows_json) as ReturnType<typeof buildArchiveRows>
          : undefined,
      }];
    });

    // Batch cold-cache reads instead of issuing one SQLite query per party,
    // while keeping memory use bounded for archives with many parties.
    for (let batchStart = 0; batchStart < uncachedParties.length;) {
      let batchEnd = batchStart;
      let batchHandCount = 0;
      while (
        batchEnd < uncachedParties.length
        && (batchEnd === batchStart || batchHandCount + uncachedParties[batchEnd].party.length <= 500)
      ) {
        batchHandCount += uncachedParties[batchEnd].party.length;
        batchEnd += 1;
      }
      const batch = uncachedParties.slice(batchStart, batchEnd);
      const ids = batch.flatMap(({ party }) => party.map(hand => hand.id));
      const handsById = new Map<string, DealtHand>();
      for (let start = 0; start < ids.length; start += 500) {
        const batchIds = ids.slice(start, start + 500);
        const records = await db.all<{ id: string; data: string }[]>(
          `SELECT id, data FROM hands WHERE id IN (${batchIds.map(() => '?').join(',')})`,
          batchIds,
        );
        for (const record of records) handsById.set(record.id, JSON.parse(record.data));
      }
      for (const { index, party, cachedRows: legacyRows } of batch) {
        const firstHandId = party[0].id;
        const partyHands = party.map(metadata => {
          const hand = handsById.get(metadata.id);
          if (!hand) throw new Error(`Missing archived hand ${metadata.id}`);
          return hand;
        });
        const partyRows = legacyRows
          ? refreshCachedArchiveRows(legacyRows, partyHands)
          : buildArchiveRows(partyHands);
        await db.run(`INSERT INTO archive_party_cache(first_hand_id, signature, rows_json)
          VALUES(?, ?, ?) ON CONFLICT(first_hand_id) DO UPDATE SET
          signature = excluded.signature, rows_json = excluded.rows_json`,
        firstHandId, signatures[index], JSON.stringify(partyRows));
        rowsByPartyIndex.set(index, partyRows);
      }
      batchStart = batchEnd;
    }

    for (const [index, party] of parties.entries()) {
      const partyRows = rowsByPartyIndex.get(index);
      if (!partyRows) throw new Error(`Missing archive summary for ${party[0].id}`);
      for (const row of partyRows) addArchiveRow(summary, row);
      if (index >= pageStart && index < pageStart + pageSize) rows.push(...partyRows);
    }
    const playerIds = [...new Set(rows.flatMap(row => row.humanPlayers.map(player => player.playerId)))];
    const partyIds = [...new Set(rows.map(row => row.partyId))];
    const visitsByPartyPlayer = new Map<string, { name?: string; country?: string }>();
    if (partyIds.length && playerIds.length) {
      const visits = await db.all<{
        partyId: string;
        playerId: string;
        playerName?: string;
        country?: string;
      }[]>(`SELECT party_id AS partyId, player_id AS playerId,
        player_name AS playerName, country
        FROM analytics_visits
        WHERE party_id IN (${partyIds.map(() => '?').join(',')})
          AND player_id IN (${playerIds.map(() => '?').join(',')})
        ORDER BY last_seen DESC`,
      [...partyIds, ...playerIds]);
      for (const visit of visits) {
        const key = `${visit.partyId}\u0000${visit.playerId}`;
        const player = visitsByPartyPlayer.get(key) ?? {};
        player.name ??= visit.playerName || undefined;
        player.country ??= visit.country || undefined;
        visitsByPartyPlayer.set(key, player);
      }
    }

    const publicRows = rows.map(({ humanPlayers, ...row }) => ({
      ...row,
      playerInfo: humanPlayers.map(player => {
        const visit = visitsByPartyPlayer.get(`${row.partyId}\u0000${player.playerId}`);
        return {
          name: row.humans === 1 ? visit?.name ?? player.name : undefined,
          country: visit?.country,
        };
      }),
    }));
    return { rows: publicRows, summary, total, page: currentPage, pageSize, totalPages };
  }

  async listHandsByParty(partyId: string) {
    const db = await this.getDb();
    const rows = await db.all(
      'SELECT data FROM hands WHERE party_id = ? ORDER BY created ASC',
      partyId,
    );
    return rows.map((row: any) => JSON.parse(row.data));
  }

  async listArchiveHands(partyId: string) {
    const db = await this.getDb();
    const metadata = await db.all<{
      id: string; partyId: string; previousHandId?: string; created: number; handNumber: number;
    }[]>(`SELECT id, party_id AS partyId, created,
      json_extract(data, '$.previousHandId') AS previousHandId,
      COALESCE(json_extract(data, '$.handNumber'), 1) AS handNumber FROM hands`);
    const party = groupArchiveHands(metadata).find(hands => {
      const ordered = [...hands].sort((a, b) => (
        a.handNumber - b.handNumber || a.created - b.created || a.id.localeCompare(b.id)
      ));
      return ordered[0]?.partyId === partyId;
    });
    if (!party) return [];

    const ids = party.map(hand => hand.id);
    const handsById = new Map<string, DealtHand>();
    for (let start = 0; start < ids.length; start += 500) {
      const batchIds = ids.slice(start, start + 500);
      const records = await db.all<{ id: string; data: string }[]>(
        `SELECT id, data FROM hands WHERE id IN (${batchIds.map(() => '?').join(',')})`,
        batchIds,
      );
      for (const record of records) handsById.set(record.id, JSON.parse(record.data));
    }
    return party
      .map(hand => handsById.get(hand.id))
      .filter((hand): hand is DealtHand => Boolean(hand))
      .sort((a, b) => (
        (a.handNumber ?? 1) - (b.handNumber ?? 1) || a.created - b.created || a.id.localeCompare(b.id)
      ));
  }

  async saveLobby(lobby: any) {
    const db = await this.getDb();
    await db.run(
      'INSERT INTO lobbies(id, created, hand_id, last_activity, data) VALUES(?,?,?,?,?)',
      lobby.id,
      lobby.created ?? Date.now(),
      lobby.handId ?? null,
      lobby.lastActivity ?? lobby.created ?? Date.now(),
      JSON.stringify(lobby),
    );
  }

  async updateLobby(lobby: any) {
    const db = await this.getDb();
    await db.run(
      'UPDATE lobbies SET hand_id = ?, last_activity = ?, data = ? WHERE id = ?',
      lobby.handId ?? null,
      lobby.lastActivity ?? Date.now(),
      JSON.stringify(lobby),
      lobby.id,
    );
  }

  async getLobby(id: string) {
    const db = await this.getDb();
    const row = await db.get('SELECT data FROM lobbies WHERE id = ?', id);
    return row ? JSON.parse(row.data) : null;
  }

  async listLobbies() {
    const db = await this.getDb();
    const rows = await db.all('SELECT data FROM lobbies ORDER BY created DESC');
    return rows.map((row: any) => JSON.parse(row.data));
  }

  async deleteLobby(id: string) {
    const db = await this.getDb();
    await db.run('DELETE FROM lobbies WHERE id = ?', id);
  }

  async saveProblem(description: string, data: any) {
    const db = await this.getDb();
    const created = Date.now();
    const result = await db.run(
      'INSERT INTO problems(created, description, data) VALUES(?,?,?)',
      created,
      description,
      JSON.stringify(data),
    );
    return {
      id: result.lastID as number,
      created,
    };
  }

  async getProblem(id: number) {
    const db = await this.getDb();
    const row = await db.get(
      'SELECT id, created, description, data FROM problems WHERE id = ?',
      id,
    );
    if (!row) return null;
    return {
      id: row.id as number,
      created: row.created as number,
      description: row.description as string,
      ...JSON.parse(row.data),
    };
  }

  async recordGameActivity(partyId: string, occurredAt = Date.now()) {
    const db = await this.getDb();
    // A stale client must never recreate an expired session.
    await db.run(
      'UPDATE party_sessions SET last_activity = MAX(last_activity, ?) WHERE party_id = ?',
      occurredAt, partyId,
    );
  }

  async recordAnalyticsActivity(partyId: string, occurredAt = Date.now()) {
    const db = await this.getDb();
    await db.run(`
      INSERT INTO analytics_activity(
        party_id, first_activity, last_activity, active_ms, event_count
      ) VALUES(?, ?, ?, 0, 1)
      ON CONFLICT(party_id) DO UPDATE SET
        active_ms = active_ms + MIN(MAX(? - last_activity, 0), 30000),
        last_activity = MAX(last_activity, ?),
        event_count = event_count + 1
    `, partyId, occurredAt, occurredAt, occurredAt, occurredAt);
  }

  async getPartyLastActivity(partyId: string) {
    const db = await this.getDb();
    const row = await db.get(
      'SELECT last_activity FROM party_sessions WHERE party_id = ?',
      partyId,
    );
    return row?.last_activity as number | undefined;
  }

  async deleteExpiredParties(cutoff: number) {
    const db = await this.getDb();
    const expiredRows = await db.all(
      'SELECT party_id FROM party_sessions WHERE last_activity <= ?',
      cutoff,
    );
    const partyIds = expiredRows.map((row: any) => row.party_id as string);
    if (!partyIds.length) return { partyIds: [], handIds: [] };

    const deletedPartyIds: string[] = [];
    const deletedHandIds: string[] = [];

    await db.exec('BEGIN IMMEDIATE');
    try {
      for (const partyId of partyIds) {
        const stillExpired = await db.get(
          'SELECT 1 AS expired FROM party_sessions WHERE party_id = ? AND last_activity <= ?',
          partyId,
          cutoff,
        );
        if (!stillExpired) continue;
        const partyHandRows = await db.all('SELECT id, created, data FROM hands WHERE party_id = ?', partyId);
        const partyHandIds = partyHandRows.map((row: any) => row.id as string);
        // Keep only the fields needed for historical statistics. Expired game
        // state (cards, actions, etc.) must still be removed from hands.
        for (const row of partyHandRows) {
          const hand = JSON.parse(row.data);
          const summary = {
            id: row.id,
            partyId,
            created: hand.created ?? row.created,
            partyCode: hand.partyCode,
            handNumber: hand.handNumber,
            stage: hand.stage,
            partyFinishedEarly: hand.partyFinishedEarly,
            players: hand.players?.map((player: any) => ({ id: player.id, stack: player.stack })),
          };
          await db.run(
            'INSERT INTO analytics_hands(id, created, data) VALUES(?, ?, ?)',
            row.id, row.created, JSON.stringify(summary),
          );
        }
        await db.run('DELETE FROM hands WHERE party_id = ?', partyId);
        deletedPartyIds.push(partyId);
        deletedHandIds.push(...partyHandIds);
        await db.run('DELETE FROM party_sessions WHERE party_id = ?', partyId);
      }
      for (const handId of deletedHandIds) {
        await db.run('DELETE FROM lobbies WHERE hand_id = ?', handId);
      }
      await db.exec('COMMIT');
    } catch (error) {
      await db.exec('ROLLBACK');
      throw error;
    }

    if (deletedPartyIds.length) this.markAnalyticsStatsChanged();
    return { partyIds: deletedPartyIds, handIds: deletedHandIds };
  }

  async deleteExpiredWaitingLobbies(cutoff: number) {
    const db = await this.getDb();
    const rows = await db.all(
      'SELECT id FROM lobbies WHERE hand_id IS NULL AND last_activity <= ?',
      cutoff,
    );
    await db.run(
      'DELETE FROM lobbies WHERE hand_id IS NULL AND last_activity <= ?',
      cutoff,
    );
    return rows.map((row: any) => row.id as string);
  }

  async recordAnalyticsVisit(visit: {
    partyId: string;
    handId: string;
    playerId: string;
    ip?: string;
    userAgent?: string;
    deviceType?: string;
    platform?: string;
    screenWidth?: number;
    screenHeight?: number;
    viewportWidth?: number;
    viewportHeight?: number;
    pixelRatio?: number;
    clientCookie?: string;
    playerName?: string;
    country?: string;
    source?: string;
  }, occurredAt = Date.now()) {
    const db = await this.getDb();
    const result = await db.run(`
      INSERT INTO analytics_visits(
        created, last_seen, party_id, hand_id, player_id, ip, user_agent,
        device_type, platform, screen_width, screen_height, viewport_width,
        viewport_height, pixel_ratio, client_cookie, player_name, country, source
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    occurredAt,
    occurredAt,
    visit.partyId,
    visit.handId,
    visit.playerId,
    visit.ip ?? null,
    visit.userAgent ?? null,
    visit.deviceType ?? null,
    visit.platform ?? null,
    visit.screenWidth ?? null,
    visit.screenHeight ?? null,
    visit.viewportWidth ?? null,
    visit.viewportHeight ?? null,
    visit.pixelRatio ?? null,
    visit.clientCookie ?? null,
    visit.playerName ?? null,
    visit.country ?? null,
    visit.source ?? null);
    this.markAnalyticsStatsChanged();
    return result.lastID as number;
  }

  async touchAnalyticsVisit(id: number, occurredAt = Date.now()) {
    const db = await this.getDb();
    await db.run(
      'UPDATE analytics_visits SET last_seen = MAX(last_seen, ?) WHERE id = ?',
      occurredAt,
      id,
    );
  }

  async getAnalyticsStats(now = Date.now()) {
    const db = await this.getDb();
    const [summary, devices, totals, accesses] = await Promise.all([
      db.get(`WITH all_hands AS (
          SELECT created, data FROM hands
          UNION ALL
          SELECT created, data FROM analytics_hands
        ), parties AS (
          SELECT COALESCE(json_extract(data, '$.partyId'), json_extract(data, '$.id')) AS partyId,
            COUNT(*) AS deals
          FROM all_hands
          GROUP BY partyId
        )
        SELECT COALESCE(SUM(parties.deals), 0) AS deals,
          COUNT(*) AS parties,
          COALESCE(SUM(COALESCE(activity.active_ms, 0) + CASE
            WHEN activity.last_activity IS NULL THEN 0
            ELSE MIN(MAX(? - activity.last_activity, 0), 30000)
          END), 0) AS activeMs
        FROM parties
        LEFT JOIN analytics_activity activity ON activity.party_id = parties.partyId`, now),
      db.all(`
        SELECT COALESCE(device_type, 'Unknown') AS deviceType,
          COALESCE(platform, 'Unknown') AS platform,
          COUNT(*) AS visits
        FROM analytics_visits
        GROUP BY device_type, platform
        ORDER BY visits DESC
      `),
      db.get(`
        SELECT COUNT(DISTINCT ip) AS uniqueIps
        FROM analytics_visits
      `),
      // Keep raw hands and visits inside SQLite. Loading their complete JSON into
      // Node made this endpoint's memory use grow with the lifetime of the service.
      db.all(`WITH visit_identities AS (
          SELECT id, created, last_seen AS lastSeen, party_id AS partyId,
            player_id AS playerId, ip, user_agent AS userAgent,
            device_type AS deviceType, platform, screen_width AS screenWidth,
            screen_height AS screenHeight, viewport_width AS viewportWidth,
            viewport_height AS viewportHeight, pixel_ratio AS pixelRatio,
            client_cookie AS clientCookie, player_name AS playerName, country, source,
            CASE WHEN client_cookie IS NOT NULL AND client_cookie <> ''
              THEN 'cookie:' || client_cookie
              ELSE 'legacy:' || COALESCE(ip, '') || '|' || COALESCE(user_agent, '')
                || '|' || COALESCE(device_type, '') || '|' || COALESCE(platform, '')
            END AS accessKey
          FROM analytics_visits
        ), access_rollups AS (
          SELECT accessKey, MIN(created) AS firstSeen, MAX(lastSeen) AS lastSeen,
            COUNT(DISTINCT strftime('%Y-%m-%d', created / 1000, 'unixepoch')) AS visitDays
          FROM visit_identities
          GROUP BY accessKey
          ORDER BY lastSeen DESC
          LIMIT 200
        ), latest_values AS (
          SELECT visits.accessKey,
            SUBSTR(MAX(CASE WHEN clientCookie IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || clientCookie END), 41) AS clientCookie,
            SUBSTR(MAX(CASE WHEN playerName IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || playerName END), 41) AS playerName,
            SUBSTR(MAX(CASE WHEN country IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || country END), 41) AS country,
            SUBSTR(MAX(CASE WHEN source IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || source END), 41) AS source,
            SUBSTR(MAX(CASE WHEN ip IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || ip END), 41) AS ip,
            SUBSTR(MAX(CASE WHEN userAgent IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || userAgent END), 41) AS userAgent,
            SUBSTR(MAX(CASE WHEN deviceType IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || deviceType END), 41) AS deviceType,
            SUBSTR(MAX(CASE WHEN platform IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || platform END), 41) AS platform,
            CAST(SUBSTR(MAX(CASE WHEN screenWidth IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || screenWidth END), 41) AS INTEGER) AS screenWidth,
            CAST(SUBSTR(MAX(CASE WHEN screenHeight IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || screenHeight END), 41) AS INTEGER) AS screenHeight,
            CAST(SUBSTR(MAX(CASE WHEN viewportWidth IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || viewportWidth END), 41) AS INTEGER) AS viewportWidth,
            CAST(SUBSTR(MAX(CASE WHEN viewportHeight IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || viewportHeight END), 41) AS INTEGER) AS viewportHeight,
            CAST(SUBSTR(MAX(CASE WHEN pixelRatio IS NOT NULL THEN printf('%020d%020d', visits.lastSeen, visits.id) || pixelRatio END), 41) AS REAL) AS pixelRatio
          FROM visit_identities visits
          JOIN access_rollups rollups ON rollups.accessKey = visits.accessKey
          GROUP BY visits.accessKey
        ), ranked_party_visits AS (
          SELECT visits.accessKey, visits.partyId, visits.playerId,
            ROW_NUMBER() OVER (
              PARTITION BY visits.accessKey, visits.partyId
              ORDER BY visits.lastSeen DESC, visits.id DESC
            ) AS rank
          FROM visit_identities visits
          JOIN access_rollups rollups ON rollups.accessKey = visits.accessKey
        ), access_parties AS (
          SELECT accessKey, partyId, playerId
          FROM ranked_party_visits
          WHERE rank = 1
        ), all_hands AS (
          SELECT created, data FROM hands
          UNION ALL
          SELECT created, data FROM analytics_hands
        ), hand_details AS (
          SELECT COALESCE(json_extract(data, '$.partyId'), json_extract(data, '$.id')) AS partyId,
            COALESCE(json_extract(data, '$.handNumber'), 0) AS handNumber,
            COALESCE(json_extract(data, '$.created'), created) AS created,
            json_extract(data, '$.stage') AS stage,
            COALESCE(json_extract(data, '$.partyFinishedEarly'), 0) AS partyFinishedEarly,
            json_extract(data, '$.players') AS players
          FROM all_hands
        ), ranked_hands AS (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY partyId ORDER BY handNumber DESC, created ASC
          ) AS rank
          FROM hand_details
        ), deals_by_access AS (
          SELECT parties.accessKey, COUNT(hands.partyId) AS dealsPlayed
          FROM access_parties parties
          LEFT JOIN hand_details hands ON hands.partyId = parties.partyId
            AND EXISTS (SELECT 1 FROM json_each(hands.players) player
              WHERE json_extract(player.value, '$.id') = parties.playerId)
          GROUP BY parties.accessKey
        ), outcomes_by_access AS (
          SELECT parties.accessKey,
            SUM(CASE WHEN hands.stage = 'showdown'
              AND (hands.partyFinishedEarly = 1 OR
                (SELECT COUNT(*) FROM json_each(hands.players) player
                  WHERE COALESCE(json_extract(player.value, '$.stack'), 0) > 0) <= 1)
              AND EXISTS (SELECT 1 FROM json_each(hands.players) player
                WHERE json_extract(player.value, '$.id') = parties.playerId)
              THEN 1 ELSE 0 END) AS gamesPlayed,
            SUM(CASE WHEN hands.stage = 'showdown'
              AND (hands.partyFinishedEarly = 1 OR
                (SELECT COUNT(*) FROM json_each(hands.players) player
                  WHERE COALESCE(json_extract(player.value, '$.stack'), 0) > 0) <= 1)
              AND COALESCE((SELECT json_extract(player.value, '$.stack')
                FROM json_each(hands.players) player
                WHERE json_extract(player.value, '$.id') = parties.playerId), 0)
                = COALESCE((SELECT MAX(COALESCE(json_extract(player.value, '$.stack'), 0))
                  FROM json_each(hands.players) player), 0)
              THEN 1 ELSE 0 END) AS wins
          FROM access_parties parties
          LEFT JOIN ranked_hands hands ON hands.partyId = parties.partyId AND hands.rank = 1
          GROUP BY parties.accessKey
        )
        SELECT rollups.firstSeen, rollups.lastSeen,
          valuesByAccess.clientCookie, valuesByAccess.playerName,
          valuesByAccess.country, valuesByAccess.source, valuesByAccess.ip,
          valuesByAccess.userAgent, valuesByAccess.deviceType, valuesByAccess.platform,
          valuesByAccess.screenWidth, valuesByAccess.screenHeight,
          valuesByAccess.viewportWidth, valuesByAccess.viewportHeight, valuesByAccess.pixelRatio,
          rollups.visitDays, COALESCE(deals.dealsPlayed, 0) AS dealsPlayed,
          COALESCE(outcomes.gamesPlayed, 0) AS gamesPlayed,
          COALESCE(outcomes.gamesPlayed, 0) AS partiesPlayed,
          COALESCE(outcomes.wins, 0) AS partiesWon,
          CASE WHEN COALESCE(outcomes.gamesPlayed, 0) = 0 THEN 0
            ELSE ROUND(outcomes.wins * 100.0 / outcomes.gamesPlayed) END AS winPercent
        FROM access_rollups rollups
        JOIN latest_values valuesByAccess ON valuesByAccess.accessKey = rollups.accessKey
        LEFT JOIN deals_by_access deals ON deals.accessKey = rollups.accessKey
        LEFT JOIN outcomes_by_access outcomes ON outcomes.accessKey = rollups.accessKey
        ORDER BY rollups.lastSeen DESC`),
    ]);

    return {
      generatedAt: now,
      totals: {
        deals: summary.deals as number,
        parties: summary.parties as number,
        activeMs: summary.activeMs as number,
        averagePartyActiveMs: summary.parties ? Math.round(summary.activeMs / summary.parties) : 0,
        visitDays: accesses.reduce((sum: number, access: any) => sum + access.visitDays, 0),
        uniqueIps: totals.uniqueIps as number,
      },
      devices,
      accesses,
    };
  }
}
