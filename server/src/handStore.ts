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
  private analyticsQueue: Promise<void> = Promise.resolve();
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
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS analytics_access_rollups (
        access_key TEXT PRIMARY KEY,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        visit_days INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL,
        versions_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS analytics_access_days (
        access_key TEXT NOT NULL,
        day TEXT NOT NULL,
        PRIMARY KEY(access_key, day)
      );
      CREATE INDEX IF NOT EXISTS analytics_access_latest
        ON analytics_access_rollups(last_seen DESC);
      CREATE TABLE IF NOT EXISTS analytics_access_parties (
        access_key TEXT NOT NULL,
        party_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        last_seen INTEGER NOT NULL,
        visit_id INTEGER NOT NULL,
        PRIMARY KEY(access_key, party_id)
      );
      CREATE TABLE IF NOT EXISTS analytics_device_counts (
        device_type TEXT NOT NULL,
        platform TEXT NOT NULL,
        visits INTEGER NOT NULL,
        PRIMARY KEY(device_type, platform)
      );
      CREATE TABLE IF NOT EXISTS analytics_ip_addresses (ip TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS analytics_hand_summaries (
        id TEXT PRIMARY KEY,
        party_id TEXT NOT NULL,
        created INTEGER NOT NULL,
        hand_number INTEGER NOT NULL,
        stage TEXT,
        party_finished_early INTEGER NOT NULL,
        players_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS analytics_hand_summaries_party
        ON analytics_hand_summaries(party_id, hand_number DESC, created);
      CREATE TABLE IF NOT EXISTS analytics_party_stats (
        party_id TEXT PRIMARY KEY,
        deals INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS analytics_party_player_stats (
        party_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        deals_played INTEGER NOT NULL,
        games_played INTEGER NOT NULL,
        wins INTEGER NOT NULL,
        PRIMARY KEY(party_id, player_id)
      );
      CREATE TABLE IF NOT EXISTS analytics_aggregate_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS analytics_activity_last_seen
        ON analytics_activity(last_activity);
    `);
    await this.initializeAnalyticsAggregates(this.db);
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

  private async withAnalyticsQueue<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.analyticsQueue;
    this.analyticsQueue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async inTransaction<T>(
    db: Database<sqlite3.Database, sqlite3.Statement>,
    operation: () => Promise<T>,
  ): Promise<T> {
    await db.exec('BEGIN IMMEDIATE');
    try {
      const result = await operation();
      await db.exec('COMMIT');
      return result;
    } catch (error) {
      await db.exec('ROLLBACK');
      throw error;
    }
  }

  private analyticsAccessKey(visit: Record<string, any>) {
    const playerName = typeof visit.playerName === 'string'
      ? visit.playerName.trim().replace(/\s+/g, ' ').toLowerCase()
      : '';
    if (visit.clientCookie) return JSON.stringify(['cookie', visit.clientCookie, playerName]);
    return JSON.stringify([
      'legacy',
      visit.ip ?? '',
      visit.userAgent ?? '',
      visit.deviceType ?? '',
      visit.platform ?? '',
      playerName,
    ]);
  }

  private async updateAnalyticsAccess(db: Database<sqlite3.Database, sqlite3.Statement>, visit: Record<string, any>,
    visitId: number, countVisit: boolean) {
    const accessKey = this.analyticsAccessKey(visit);
    const firstSeen = Number(visit.created);
    const lastSeen = Number(visit.lastSeen);
    const current = await db.get<{
      firstSeen: number; lastSeen: number; metadataJson: string; versionsJson: string;
    }>(`SELECT first_seen AS firstSeen, last_seen AS lastSeen,
        metadata_json AS metadataJson, versions_json AS versionsJson
      FROM analytics_access_rollups WHERE access_key = ?`, accessKey);
    const metadata = current ? JSON.parse(current.metadataJson) as Record<string, unknown> : {};
    const versions = current
      ? JSON.parse(current.versionsJson) as Record<string, [number, number]>
      : {};
    const metadataFields: Array<[string, string]> = [
      ['clientCookie', 'clientCookie'], ['playerName', 'playerName'], ['country', 'country'],
      ['source', 'source'], ['ip', 'ip'], ['userAgent', 'userAgent'],
      ['deviceType', 'deviceType'], ['platform', 'platform'], ['screenWidth', 'screenWidth'],
      ['screenHeight', 'screenHeight'], ['viewportWidth', 'viewportWidth'],
      ['viewportHeight', 'viewportHeight'], ['pixelRatio', 'pixelRatio'],
    ];
    for (const [field, column] of metadataFields) {
      const value = visit[column];
      if (value === null || value === undefined) continue;
      const version = versions[field];
      if (!version || lastSeen > version[0] || (lastSeen === version[0] && visitId > version[1])) {
        metadata[field] = value;
        versions[field] = [lastSeen, visitId];
      }
    }

    await db.run(`INSERT INTO analytics_access_rollups(
        access_key, first_seen, last_seen, visit_days, metadata_json, versions_json
      ) VALUES(?, ?, ?, 0, ?, ?)
      ON CONFLICT(access_key) DO UPDATE SET
        first_seen = MIN(first_seen, excluded.first_seen),
        last_seen = MAX(last_seen, excluded.last_seen),
        metadata_json = excluded.metadata_json,
        versions_json = excluded.versions_json`,
    accessKey, firstSeen, lastSeen, JSON.stringify(metadata), JSON.stringify(versions));

    if (countVisit) {
      const day = new Date(firstSeen).toISOString().slice(0, 10);
      const insertedDay = await db.run(
        'INSERT OR IGNORE INTO analytics_access_days(access_key, day) VALUES(?, ?)',
        accessKey, day,
      );
      if (insertedDay.changes) {
        await db.run(
          'UPDATE analytics_access_rollups SET visit_days = visit_days + 1 WHERE access_key = ?',
          accessKey,
        );
      }
      await db.run(`INSERT INTO analytics_device_counts(device_type, platform, visits)
        VALUES(?, ?, 1)
        ON CONFLICT(device_type, platform) DO UPDATE SET visits = visits + 1`,
      visit.deviceType ?? 'Unknown', visit.platform ?? 'Unknown');
      if (visit.ip !== null && visit.ip !== undefined) {
        await db.run('INSERT OR IGNORE INTO analytics_ip_addresses(ip) VALUES(?)', visit.ip);
      }
    }

    await db.run(`INSERT INTO analytics_access_parties(
        access_key, party_id, player_id, last_seen, visit_id
      ) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(access_key, party_id) DO UPDATE SET
        player_id = excluded.player_id,
        last_seen = excluded.last_seen,
        visit_id = excluded.visit_id
      WHERE excluded.last_seen > last_seen
        OR (excluded.last_seen = last_seen AND excluded.visit_id > visit_id)`,
    accessKey, visit.partyId, visit.playerId, lastSeen, visitId);
  }

  private async refreshAnalyticsParty(db: Database<sqlite3.Database, sqlite3.Statement>, partyId: string) {
    await db.run('DELETE FROM analytics_party_stats WHERE party_id = ?', partyId);
    await db.run(`INSERT INTO analytics_party_stats(party_id, deals)
      SELECT party_id, COUNT(*) FROM analytics_hand_summaries WHERE party_id = ?
      GROUP BY party_id`, partyId);
    await db.run('DELETE FROM analytics_party_player_stats WHERE party_id = ?', partyId);
    await db.run(`WITH party_hands AS (
        SELECT id, party_id, created, hand_number, stage, party_finished_early, players_json
        FROM analytics_hand_summaries WHERE party_id = ?
      ), player_deals AS (
        SELECT party_hands.party_id, json_extract(player.value, '$.id') AS player_id,
          COUNT(*) AS deals_played
        FROM party_hands, json_each(party_hands.players_json) player
        WHERE json_extract(player.value, '$.id') IS NOT NULL
        GROUP BY party_hands.party_id, player_id
      ), latest_hand AS (
        SELECT * FROM party_hands
        ORDER BY hand_number DESC, created ASC LIMIT 1
      ), latest_result AS (
        SELECT party_id, stage, party_finished_early, players_json,
          (SELECT COUNT(*) FROM json_each(players_json) player
            WHERE COALESCE(json_extract(player.value, '$.stack'), 0) > 0) AS remaining_players,
          (SELECT MAX(COALESCE(json_extract(player.value, '$.stack'), 0))
            FROM json_each(players_json) player) AS max_stack
        FROM latest_hand
      ), latest_players AS (
        SELECT latest_result.party_id, json_extract(player.value, '$.id') AS player_id,
          COALESCE(json_extract(player.value, '$.stack'), 0) AS stack,
          latest_result.stage, latest_result.party_finished_early,
          latest_result.remaining_players, latest_result.max_stack
        FROM latest_result, json_each(latest_result.players_json) player
        WHERE json_extract(player.value, '$.id') IS NOT NULL
      )
      INSERT INTO analytics_party_player_stats(
        party_id, player_id, deals_played, games_played, wins
      )
      SELECT deals.party_id, deals.player_id, deals.deals_played,
        CASE WHEN players.stage = 'showdown'
          AND (players.party_finished_early = 1 OR players.remaining_players <= 1)
          THEN 1 ELSE 0 END,
        CASE WHEN players.stage = 'showdown'
          AND (players.party_finished_early = 1 OR players.remaining_players <= 1)
          AND players.stack = players.max_stack
          THEN 1 ELSE 0 END
      FROM player_deals deals
      LEFT JOIN latest_players players
        ON players.party_id = deals.party_id AND players.player_id = deals.player_id`,
    partyId);
  }

  private async saveAnalyticsHandSummary(
    db: Database<sqlite3.Database, sqlite3.Statement>,
    hand: Record<string, any>,
  ) {
    const players = Array.isArray(hand.players)
      ? hand.players
        .filter((player: any) => typeof player?.id === 'string')
        .map((player: any) => ({ id: player.id, stack: player.stack ?? 0 }))
      : [];
    await db.run(`INSERT OR REPLACE INTO analytics_hand_summaries(
        id, party_id, created, hand_number, stage, party_finished_early, players_json
      ) VALUES(?, ?, ?, ?, ?, ?, ?)`,
    hand.id,
    hand.partyId ?? hand.id,
    hand.created ?? Date.now(),
    hand.handNumber ?? 0,
    hand.stage ?? null,
    hand.partyFinishedEarly ? 1 : 0,
    JSON.stringify(players));
  }

  private async backfillAnalyticsHandTable(
    db: Database<sqlite3.Database, sqlite3.Statement>,
    table: 'hands' | 'analytics_hands',
  ) {
    let lastRowId = 0;
    while (true) {
      const partyExpression = table === 'hands'
        ? "COALESCE(party_id, json_extract(data, '$.partyId'), json_extract(data, '$.id'), id)"
        : "COALESCE(json_extract(data, '$.partyId'), json_extract(data, '$.id'), id)";
      const rows = await db.all<Array<{
        rowId: number; id: string; partyId: string; created: number;
        handNumber: number; stage?: string; partyFinishedEarly: number; playersJson: string;
      }>>(`SELECT rowid AS rowId, id, ${partyExpression} AS partyId,
          COALESCE(json_extract(data, '$.created'), created) AS created,
          COALESCE(json_extract(data, '$.handNumber'), 0) AS handNumber,
          json_extract(data, '$.stage') AS stage,
          COALESCE(json_extract(data, '$.partyFinishedEarly'), 0) AS partyFinishedEarly,
          (SELECT json_group_array(json_object(
            'id', json_extract(player.value, '$.id'),
            'stack', json_extract(player.value, '$.stack')
          )) FROM json_each(data, '$.players') player) AS playersJson
        FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 100`, lastRowId);
      if (!rows.length) break;
      await this.inTransaction(db, async () => {
        for (const row of rows) {
          await db.run(`INSERT OR REPLACE INTO analytics_hand_summaries(
              id, party_id, created, hand_number, stage, party_finished_early, players_json
            ) VALUES(?, ?, ?, ?, ?, ?, ?)`,
          row.id, row.partyId, row.created, row.handNumber, row.stage ?? null,
          row.partyFinishedEarly, row.playersJson ?? '[]');
        }
      });
      lastRowId = rows[rows.length - 1].rowId;
    }
  }

  private async initializeAnalyticsAggregates(db: Database<sqlite3.Database, sqlite3.Statement>) {
    const migration = await db.get<{ value: string }>(
      "SELECT value FROM analytics_aggregate_meta WHERE key = 'version'",
    );
    if (migration?.value === '2') return;

    await db.exec(`DELETE FROM analytics_access_rollups;
      DELETE FROM analytics_access_days;
      DELETE FROM analytics_access_parties;
      DELETE FROM analytics_device_counts;
      DELETE FROM analytics_ip_addresses;
      DELETE FROM analytics_hand_summaries;
      DELETE FROM analytics_party_stats;
      DELETE FROM analytics_party_player_stats;`);

    await this.backfillAnalyticsHandTable(db, 'hands');
    await this.backfillAnalyticsHandTable(db, 'analytics_hands');
    let afterPartyId = '';
    while (true) {
      const parties = await db.all<Array<{ partyId: string }>>(
        `SELECT DISTINCT party_id AS partyId FROM analytics_hand_summaries
          WHERE party_id > ? ORDER BY party_id LIMIT 100`, afterPartyId,
      );
      if (!parties.length) break;
      await this.inTransaction(db, async () => {
        for (const party of parties) await this.refreshAnalyticsParty(db, party.partyId);
      });
      afterPartyId = parties[parties.length - 1].partyId;
    }

    let afterVisitId = 0;
    while (true) {
      const visits = await db.all<Array<Record<string, any>>>(`SELECT
          id, created, last_seen AS lastSeen, party_id AS partyId, player_id AS playerId,
          ip, user_agent AS userAgent, device_type AS deviceType, platform,
          screen_width AS screenWidth, screen_height AS screenHeight,
          viewport_width AS viewportWidth, viewport_height AS viewportHeight,
          pixel_ratio AS pixelRatio, client_cookie AS clientCookie,
          player_name AS playerName, country, source
        FROM analytics_visits WHERE id > ? ORDER BY id LIMIT 250`, afterVisitId);
      if (!visits.length) break;
        await this.inTransaction(db, async () => {
          for (const visit of visits) await this.updateAnalyticsAccess(db, visit, visit.id, true);
        });
      afterVisitId = visits[visits.length - 1].id;
    }

    await db.run(`INSERT INTO analytics_aggregate_meta(key, value) VALUES('version', '2')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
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
      const partyId = hand.partyId ?? id;
      await this.saveAnalyticsHandSummary(db, { ...hand, id, partyId, created });
      await this.refreshAnalyticsParty(db, partyId);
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
    await this.saveAnalyticsHandSummary(db, { ...hand, partyId });
    await this.refreshAnalyticsParty(db, partyId);
    if (existing?.partyId && existing.partyId !== partyId) {
      await this.refreshAnalyticsParty(db, existing.partyId);
    }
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
    return this.withAnalyticsQueue(async () => {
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
      await this.updateAnalyticsAccess(db, {
        ...visit, created: occurredAt, lastSeen: occurredAt,
      }, result.lastID as number, true);
      this.markAnalyticsStatsChanged();
      return result.lastID as number;
    });
  }

  async touchAnalyticsVisit(id: number, occurredAt = Date.now()) {
    await this.withAnalyticsQueue(async () => {
      const db = await this.getDb();
      const visit = await db.get<Record<string, any>>(`SELECT
          id, created, last_seen AS lastSeen, party_id AS partyId, player_id AS playerId,
          ip, user_agent AS userAgent, device_type AS deviceType, platform,
          screen_width AS screenWidth, screen_height AS screenHeight,
          viewport_width AS viewportWidth, viewport_height AS viewportHeight,
          pixel_ratio AS pixelRatio, client_cookie AS clientCookie,
          player_name AS playerName, country, source
        FROM analytics_visits WHERE id = ?`, id);
      if (!visit) return;
      visit.lastSeen = Math.max(visit.lastSeen, occurredAt);
      await db.run(
        'UPDATE analytics_visits SET last_seen = MAX(last_seen, ?) WHERE id = ?',
        occurredAt,
        id,
      );
      await this.updateAnalyticsAccess(db, visit, id, false);
    });
  }

  async getAnalyticsStats(now = Date.now()) {
    const db = await this.getDb();
    const [summary, activity, devices, totals, accesses] = await Promise.all([
      db.get(`SELECT COALESCE(SUM(deals), 0) AS deals, COUNT(*) AS parties
        FROM analytics_party_stats`),
      db.get(`SELECT COALESCE(SUM(active_ms + CASE
          WHEN last_activity IS NULL THEN 0
          ELSE MIN(MAX(? - last_activity, 0), 30000)
        END), 0) AS activeMs
        FROM analytics_activity`, now),
      db.all(`SELECT device_type AS deviceType, platform, visits
        FROM analytics_device_counts ORDER BY visits DESC`),
      db.get(`SELECT COUNT(*) AS uniqueIps FROM analytics_ip_addresses`),
      db.all(`WITH recent_accesses AS (
          SELECT access_key, first_seen, last_seen, visit_days, metadata_json
          FROM analytics_access_rollups
          ORDER BY last_seen DESC
          LIMIT 200
        )
        SELECT accesses.first_seen AS firstSeen, accesses.last_seen AS lastSeen,
          json_extract(accesses.metadata_json, '$.clientCookie') AS clientCookie,
          json_extract(accesses.metadata_json, '$.playerName') AS playerName,
          json_extract(accesses.metadata_json, '$.country') AS country,
          json_extract(accesses.metadata_json, '$.source') AS source,
          json_extract(accesses.metadata_json, '$.ip') AS ip,
          json_extract(accesses.metadata_json, '$.userAgent') AS userAgent,
          json_extract(accesses.metadata_json, '$.deviceType') AS deviceType,
          json_extract(accesses.metadata_json, '$.platform') AS platform,
          json_extract(accesses.metadata_json, '$.screenWidth') AS screenWidth,
          json_extract(accesses.metadata_json, '$.screenHeight') AS screenHeight,
          json_extract(accesses.metadata_json, '$.viewportWidth') AS viewportWidth,
          json_extract(accesses.metadata_json, '$.viewportHeight') AS viewportHeight,
          json_extract(accesses.metadata_json, '$.pixelRatio') AS pixelRatio,
          accesses.visit_days AS visitDays,
          COALESCE(SUM(players.deals_played), 0) AS dealsPlayed,
          COALESCE(SUM(players.games_played), 0) AS gamesPlayed,
          COALESCE(SUM(players.games_played), 0) AS partiesPlayed,
          COALESCE(SUM(players.wins), 0) AS partiesWon,
          CASE WHEN COALESCE(SUM(players.games_played), 0) = 0 THEN 0
            ELSE ROUND(SUM(players.wins) * 100.0 / SUM(players.games_played)) END AS winPercent
        FROM recent_accesses accesses
        LEFT JOIN analytics_access_parties visited
          ON visited.access_key = accesses.access_key
        LEFT JOIN analytics_party_player_stats players
          ON players.party_id = visited.party_id AND players.player_id = visited.player_id
        GROUP BY accesses.access_key
        ORDER BY accesses.last_seen DESC`),
    ]);

    return {
      generatedAt: now,
      totals: {
        deals: summary.deals as number,
        parties: summary.parties as number,
        activeMs: activity.activeMs as number,
        averagePartyActiveMs: summary.parties
          ? Math.round(activity.activeMs / summary.parties)
          : 0,
        visitDays: accesses.reduce((sum: number, access: any) => sum + access.visitDays, 0),
        uniqueIps: totals.uniqueIps as number,
      },
      devices,
      accesses,
    };
  }
}
