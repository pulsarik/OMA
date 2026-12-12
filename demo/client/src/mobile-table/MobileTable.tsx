import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Cards, CombinationHint } from './Cards';
import { displayedStack, amount, clockwiseOpponents, DESKTOP_OPPONENT_POSITIONS, lastPlayedStage, latestActionForPlayer, moveLabel, nameOf, OPPONENT_POSITIONS, rankLabel, stageLabel, unplayedRunoutLabel, words } from './presentation';
import type { Language, MobileTableProps, Move, Seat, TableState } from './types';
import './mobileTable.css';
import './desktopTable.css';
import './compactTable.css';

function PlayerSeat({ seat, player, language, hero = false, dealerId, seconds, compact = false }: {
  seat: Seat; player: TableState; language: Language; hero?: boolean; dealerId?: string; seconds?: number; compact?: boolean;
}) {
  const t = (en: string, ru: string) => words(language, en, ru);
  const showdown = player.stage === 'showdown';
  const summary = showdown ? player.result ?? player.showdownSummary : undefined;
  const payout = summary?.points.find(p => p.id === seat.id);
  const result = showdown ? player.result?.players.find(p => p.id === seat.id) : undefined;
  const winsHigh = !seat.folded && (payout?.high ?? 0) > 0;
  const winsLow = !seat.folded && (payout?.low ?? 0) > 0;
  const winsUncontested = !seat.folded && Boolean(summary?.sidePots.some(pot => {
    if (pot.uncontestedWinnerId !== seat.id) return false;
    const net = pot.players.find(p => p.id === seat.id)?.net;
    return net === undefined ? (payout?.uncontested ?? 0) > 0 : net > 0;
  }));
  const isTurn = !showdown && player.currentPlayerId === seat.id;
  const total = player.partyTotals.find(p => p.id === seat.id)?.total;
  const eliminated = total !== undefined && total <= 0;
  const foldedStatus = eliminated ? 'OUT' : t('Folded', 'Сбросил карты');
  const foldedStamp = eliminated ? 'OUT' : 'FOLD';
  const offline = !seat.isBot && (seat.disconnected || seat.connected === false);
  const waiting = player.waitingForPlayers.some(p => p.id === seat.id);
  const foldAction = seat.folded
    ? [...player.actions].reverse().find(action => action.playerId === seat.id && action.move === 'fold')
    : undefined;
  const foldedLabel = foldAction && !eliminated
    ? `${foldedStatus} · ${stageLabel(foldAction.stage, language).toUpperCase()}`
    : foldedStatus;
  const lastAction = latestActionForPlayer(player.actions, seat.id, player.stage);
  const blind = player.blinds?.smallBlindPlayerId === seat.id ? 'SB' : player.blinds?.bigBlindPlayerId === seat.id ? 'BB' : '';
  // Never infer other players' cards, even if a stale snapshot includes them before showdown.
  const cards = seat.folded && !showdown ? undefined : hero ? player.hole : showdown ? seat.hole : undefined;
  const positions = <>
    {dealerId === seat.id ? <span className="mt-position mt-position--dealer" title={t('Dealer', 'Дилер')}>D</span> : null}
    {blind ? <span className="mt-position" title={blind === 'SB' ? t('Small blind', 'Малый блайнд') : t('Big blind', 'Большой блайнд')}>{blind}</span> : null}
  </>;
  return <article className={`mt-seat${hero ? ' mt-seat--hero' : ''}${isTurn ? ' mt-seat--turn' : ''}${seat.folded ? ' mt-seat--folded' : ''}`}
    data-testid={`mt-seat-${seat.id}`} data-hero={hero} data-current={isTurn}>
    <div className="mt-seat-name" title={`${nameOf(seat)} · ${amount(displayedStack(player, seat))}`}>
      <span>{hero ? t('You', 'Вы') : nameOf(seat)}</span><span aria-hidden="true">·</span><strong>{amount(displayedStack(player, seat))}</strong>
    </div>
    <div className="mt-position-line">
      {!compact ? positions : null}
      {offline ? <span className="mt-offline">{t('Offline', 'Нет связи')}</span> : null}
      {eliminated ? <span>OUT</span> : !showdown && seat.stack === 0 && !seat.folded ? <span>{t('ALL-IN', 'ОЛЛ-ИН')}</span> : null}
    </div>
    <div className={`mt-hand${winsHigh ? ' mt-hand--high' : ''}${winsLow ? ' mt-hand--low' : ''}${winsUncontested && !winsHigh && !winsLow ? ' mt-hand--uncontested' : ''}`} data-testid={`mt-hand-${seat.id}`}>
      <div className="mt-hand-cards">
        <Cards cards={cards} count={seat.cardCount || 4} language={language} />
        {compact ? <span className="mt-hand-positions">{positions}</span> : null}
      </div>
      {seat.folded && !showdown ? <span className={`mt-fold-stamp${eliminated ? " mt-fold-stamp--out" : ""}`} role="img" aria-label={foldedStatus}>{foldedStamp}</span> : null}
    </div>
    <div className="mt-seat-result">
      {showdown ? <>
        <div className="mt-awards">
          {winsHigh ? <span className="mt-award mt-award--high" data-testid={`mt-high-${seat.id}`}>H +{amount(payout?.high)}</span> : null}
          {winsLow ? <span className="mt-award mt-award--low" data-testid={`mt-low-${seat.id}`}>L +{amount(payout?.low)}</span> : null}
          {(payout?.uncontested ?? 0) > 0 ? <span className="mt-return">{t('Won', 'Выиграл')} {amount(payout?.uncontested)}</span> : null}
        </div>
        {!hero ? <div className="mt-ranks">
          {seat.folded ? <span>{foldedLabel}</span> : null}
          {result?.highRank ? <span>{t('HIGH', 'СТАРШАЯ')} · {rankLabel(result.highRank, language)}</span> : null}
          {result?.lowRank ? <span>{t('LOW', 'МЛАДШАЯ')} · {rankLabel(result.lowRank, language)}</span> : null}
        </div> : null}
      </> : <span className={isTurn ? 'mt-turn-label' : ''}>
        {waiting ? t('Waiting', 'Ожидает') : isTurn ? <>{hero ? t('Your turn', 'Твой ход') : t('Thinking', 'Думает')}{seconds !== undefined ? ` · ${seconds} ${t('sec', 'с')}` : ''}</>
          : seat.folded ? foldedLabel : lastAction ? `${moveLabel(lastAction.move, language)}${lastAction.amount ? ` ${amount(lastAction.amount)}` : ''}` : '\u00a0'}
      </span>}
    </div>
  </article>;
}

function potPools(pot: { amount: number; noLow?: boolean; uncontestedWinnerId?: string }) {
  if (pot.uncontestedWinnerId) return { high: 0, low: 0, returned: pot.amount };
  return pot.noLow
    ? { high: pot.amount, low: 0, returned: 0 }
    : { high: Math.ceil(pot.amount / 2), low: Math.floor(pot.amount / 2), returned: 0 };
}

function PotSplit({ player: p, language, onOpen }: { player: TableState; language: Language; onOpen: () => void }) {
  const t = (en: string, ru: string) => words(language, en, ru);
  const result = p.result ?? p.showdownSummary;
  if (!result) return null;
  const pots = result.sidePots;
  if (pots.length === 1 && pots[0].uncontestedWinnerId) return <span className="mt-pot-caption mt-pot-caption--uncontested">
    {t('Won without showdown', 'Победа без вскрытия')}
  </span>;
  const totalHigh = result.points.reduce((sum, score) => sum + score.high, 0);
  const totalLow = result.points.reduce((sum, score) => sum + score.low, 0);
  if (pots.length <= 1) return <span className="mt-pot-caption" title={t('An odd chip goes to the high half', 'Нечётная фишка достаётся старшей половине')}>
    {result.noLow
      ? <>{t('Whole pot', 'Весь банк')} · {t('HIGH', 'СТАРШАЯ')} {amount(totalHigh)} · {t('NO LOW', 'НЕТ МЛАДШЕЙ')}</>
      : <>{t('Shares', 'Доли')} · {t('HIGH', 'СТАРШАЯ')} {amount(totalHigh)} · {t('LOW', 'МЛАДШАЯ')} {amount(totalLow)}</>}
  </span>;

  const main = potPools(pots[0]);
  return <div className="mt-pot-splits" data-testid="mt-pot-splits">
    <span>{t('Main', 'Основной')} {amount(pots[0].amount)} · {main.returned
      ? `${t('return', 'возврат')} ${amount(main.returned)}`
      : `${t('HIGH', 'СТАРШАЯ')} ${amount(main.high)}${main.low ? ` / ${t('LOW', 'МЛАДШАЯ')} ${amount(main.low)}` : ` · ${t('no LOW', 'нет младшей')}`}`}</span>
    <button className="mt-side-link" type="button" onClick={onOpen}>
      {t('Side pots', 'Побочные банки')} · {pots.length - 1} · {t('details', 'подробно')}
    </button>
  </div>;
}

function ActionDock({ props, language, finishedActions }: { props: MobileTableProps; language: Language; finishedActions?: React.ReactNode }) {
  const { player, controls: c } = props;
  const t = (en: string, ru: string) => words(language, en, ru);
  const press = useRef('');
  const signature = `${player.handId}:${player.stage}:${player.currentPlayerId}:${c.canAct}`;
  const act = (event: React.MouseEvent, move: Move) => {
    if (!c.canAct || (event.detail > 0 && press.current !== signature)) return;
    const wager = move === 'bet' || move === 'raise';
    props.onMove(move, wager ? c.wagerTarget : undefined, wager ? c.betSize : undefined);
  };
  const showdown = player.stage === 'showdown';
  const finished = Boolean(finishedActions);
  const replayRemaining = Math.max(0, c.maxReplays - c.replayCount);
  const pips = (kind: 'hearts' | 'diamonds', total: number, remaining: number) => <span className={`mt-limit-pips mt-limit-pips--${kind}`} aria-hidden="true">
    {Array.from({ length: total }, (_, index) => <span key={index} className={index < remaining ? '' : 'is-used'}>{kind === 'hearts' ? '♥' : '◆'}</span>)}
  </span>;
  const continuation = <div className="mt-showdown-actions">
    {props.onNext ? <button className="mt-next" disabled={!c.connected || c.creatingDeal} onClick={props.onNext}>
      {c.creatingDeal ? t('Creating…', 'Создаём…') : t('Play on', 'Играть дальше')}
    </button> : null}
  </div>;
  return <footer className={`mt-dock${showdown ? ' mt-dock--showdown' : ''}${finished ? ' mt-dock--finished' : ''}`} data-testid="mt-actions">
    {showdown && (!finished || props.onReplay) ? <div className="mt-coach-slot"><div className="mt-secondary-actions">
      {props.shareAction}
      {props.onReplay ? <span className="mt-limited-action">
        <button className="mt-replay-deal deal-utility-action" data-testid="replay-current-deal" aria-label={`${t('Replay this deal', 'Переиграть эту раздачу')}, ${replayRemaining} ${t('replays remaining', 'повторов осталось')}`} disabled={!c.connected || c.creatingDeal || replayRemaining === 0} onClick={props.onReplay}>
          {c.creatingDeal ? t('Creating…', 'Создаём…') : t('Replay', 'Переиграть')}
          {pips('hearts', c.maxReplays, replayRemaining)}
        </button>
      </span> : null}
    </div></div> : null}
    <div className="mt-controls-slot">
    {finished ? finishedActions : showdown ? continuation : null}
    {!finished ? <fieldset style={showdown ? { visibility: 'hidden' } : undefined} aria-hidden={showdown || undefined} disabled={showdown || !c.canAct} aria-label={t('Actions', 'Действия')} onPointerDownCapture={() => { press.current = signature; }}>
      <div className="mt-bet-sizes" role="group" aria-label={t('Bet size', 'Размер ставки')}>
        {(['blind', 'quarter', 'half', 'pot'] as const).map((size, i) => <button key={size} aria-pressed={c.betSize === size}
          disabled={player.currentBet > 0 && !c.canRaise} onClick={() => props.onBetSize(size)}>
          {[t('BB', 'ББ'), t('¼ POT', '¼ БАНКА'), t('½ POT', '½ БАНКА'), t('POT', 'БАНК')][i]}</button>)}
      </div>
      <div className="mt-action-buttons">
        <button className="mt-fold" onClick={e => act(e, 'fold')}>{t('Fold', 'Фолд')}</button>
        <button className="mt-call" disabled={c.callAmount > 0 && !c.canCall} onClick={e => act(e, c.callAmount > 0 ? 'call' : 'check')}>
          {c.callAmount > 0 ? <>{c.callIsAllIn ? t('All-in', 'Олл-ин') : t('Call', 'Колл')} <b>{amount(c.callAmount)}</b></> : t('Check', 'Чек')}
        </button>
        <button className="mt-raise" disabled={player.currentBet > 0 && !c.canRaise} onClick={e => act(e, player.currentBet > 0 ? 'raise' : 'bet')}>
          <span className="mt-action-copy">{c.wagerIsAllIn ? t('All-in', 'Олл-ин') : player.currentBet > 0 ? t('Raise to', 'Рейз до') : t('Bet', 'Ставка')} <b>{amount(c.wagerTarget)}</b></span>
          {player.currentBet > 0 && c.maxRaises !== undefined ? pips('diamonds', c.maxRaises, Math.max(0, c.maxRaises - c.raiseCount)) : null}
        </button>
      </div>
    </fieldset> : null}
    </div>
  </footer>;
}

function PotDialog({ player: p, language, open, onClose }: {
  player: TableState; language: Language; open: boolean; onClose: () => void;
}) {
  const t = (en: string, ru: string) => words(language, en, ru);
  const result = p.stage === 'showdown' ? p.result ?? p.showdownSummary : undefined;
  const label = (id: string) => nameOf(p.players.find(s => s.id === id) ?? { id });
  const pots = result?.sidePots ?? p.potBreakdown ?? [];
  const contributions = p.players.map(seat => ({
    seat,
    total: p.totalContributions?.[seat.id] ?? 0,
    round: p.roundBets?.[seat.id] ?? 0,
    payout: result?.points.find(score => score.id === seat.id),
  })).sort((a, b) => b.total - a.total);
  const maxContribution = Math.max(1, ...contributions.map(item => item.total));

  useEffect(() => {
    if (!open) return undefined;
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open, onClose]);

  if (!open) return null;
  return <div className="mt-pot-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="mt-pot-dialog" id="mt-pot-details" role="dialog" aria-modal="true" aria-labelledby="mt-pot-title">
      <header className="mt-pot-dialog-header">
        <div>
          <span>{t('Pot details', 'Состав банка')}</span>
          <h2 id="mt-pot-title">{t('Pot', 'Банк')} {amount(p.potCoins)}</h2>
        </div>
        <button className="mt-pot-close" type="button" onClick={onClose} autoFocus aria-label={t('Close pot details', 'Закрыть состав банка')}>×</button>
      </header>

      {pots.length ? <div className="mt-pot-cards" aria-label={t('Pots', 'Банки')}>{pots.map((pot, i) => {
      const settled = result?.sidePots[i];
      const pools = settled ? potPools(settled) : undefined;
      return <article className="mt-pot-detail" key={i}>
        <div className="mt-pot-detail-title"><span>{i === 0 ? t('Main pot', 'Основной банк') : `${t('Side pot', 'Побочный банк')} ${i}`}</span><strong>{amount(pot.amount)}</strong></div>
        {pools ? <p className="mt-pot-pools">{pools.returned
          ? `${t('Awarded without showdown', 'Выплата без вскрытия')}: ${amount(pools.returned)}`
          : `${t('Shares', 'Доли')}: ${t('HIGH', 'СТАРШАЯ')} ${amount(pools.high)} · ${pools.low ? `${t('LOW', 'МЛАДШАЯ')} ${amount(pools.low)}` : t('no LOW', 'нет младшей')}`}</p> : null}
        <p className="mt-pot-eligible">{t('Eligible', 'Участвуют')}: {pot.eligiblePlayerIds.map(label).join(', ')}</p>
        {settled?.uncontestedWinnerId ? <p className="mt-pot-winners">
          {t('Won without showdown', 'Победа без вскрытия')}: {label(settled.uncontestedWinnerId)}
        </p> : settled ? <>
          <p className="mt-pot-winners"><b>{t('HIGH', 'СТАРШАЯ')}</b> {settled.highWinners.map(label).join(', ') || '—'}</p>
          <p className="mt-pot-winners mt-pot-winners--low"><b>{t('LOW', 'МЛАДШАЯ')}</b> {settled.noLow ? t('No qualifying low', 'Нет младшей комбинации') : settled.lowWinners.map(label).join(', ')}</p>
        </> : null}
      </article>;
    })}</div> : null}

      <section className="mt-contributions" aria-labelledby="mt-contributions-title">
        <div className="mt-contributions-heading">
          <h3 id="mt-contributions-title">{t('Player contributions', 'Вклады игроков')}</h3>
          <span>{t('Contributed this hand', 'Внесено за раздачу')}</span>
        </div>
        <div className="mt-results-list">{contributions.map(({ seat, total, round, payout }) => {
          const net = payout ? payout.total - total : 0;
          return <article className={seat.id === p.playerId ? 'mt-contribution mt-contribution--hero' : 'mt-contribution'} key={seat.id}>
            <div className="mt-contribution-title">
              <strong>{seat.id === p.playerId ? t('You', 'Вы') : nameOf(seat)}</strong>
              <b>{amount(total)}</b>
            </div>
            <div className="mt-contribution-track" aria-hidden="true"><i style={{ width: `${total ? Math.max(2, (total / maxContribution) * 100) : 0}%` }} /></div>
            <div className="mt-contribution-meta">
              <span>{t('This street', 'На этой улице')} <b>+{amount(round)}</b></span>
              {payout ? <span>{t('Payout', 'Выплата')} <b>{amount(payout.total)}</b> · {t('Net', 'Итог')} <b className={net >= 0 ? 'mt-net--plus' : 'mt-net--minus'}>{net > 0 ? '+' : ''}{amount(net)}</b></span> : null}
            </div>
          </article>;
        })}</div>
      </section>
    </section>
  </div>;
}

export default function MobileTable(props: MobileTableProps) {
  const { player: p, controls: c } = props;
  const desktop = props.layout === 'desktop';
  const language: Language = props.language ?? 'en';
  const [potOpen, setPotOpen] = useState(false);
  const potButton = useRef<HTMLButtonElement>(null);
  const closePot = useCallback(() => {
    setPotOpen(false);
    requestAnimationFrame(() => potButton.current?.focus());
  }, []);
  const t = (en: string, ru: string) => words(language, en, ru);
  const opponents = clockwiseOpponents(p.players, p.playerId);
  const positions = (desktop ? DESKTOP_OPPONENT_POSITIONS : OPPONENT_POSITIONS)[opponents.length];
  const showdown = p.stage === 'showdown';
  const result = showdown ? p.result ?? p.showdownSummary : undefined;
  const runoutStage = showdown && result?.sidePots.some(pot => pot.uncontestedWinnerId)
    ? lastPlayedStage(p.actions)
    : undefined;
  const payout = result?.points.find(s => s.id === p.playerId);
  const contributed = p.totalContributions?.[p.playerId] ?? 0;
  const net = (payout?.total ?? 0) - contributed;
  const heroCombo = showdown ? p.result?.players.find(s => s.id === p.playerId) ?? p.currentCombo : p.currentCombo;
  const hero = { ...p.players.find(s => s.id === p.playerId), id: p.playerId, name: p.playerName, stack: p.stack, folded: p.folded, cardCount: p.hole.length || 4 };
  const finished = Boolean(props.winnerName || props.allHumansEliminated || p.partyFinishedEarly);
  const hints = <div className="mt-hints">
    {!desktop && p.community.length < 3 ? <p className="mt-preflop-hint">{t('HIGH / LOW · Available from the flop', 'Комбинации · Появятся на флопе')}</p> : <>
      <CombinationHint compact={false} combo={heroCombo} kind="high" language={language} hole={p.hole} board={p.community} />
      <CombinationHint compact={false} combo={heroCombo} kind="low" language={language} hole={p.hole} board={p.community} />
    </>}
  </div>;
  return <main className={`mt-page${desktop ? ' mt-page--desktop' : ''}`} lang={language} data-testid={desktop ? 'desktop-table' : 'mobile-table'} data-players={p.players.length}>
    <div className="mt-shell">
      <header className="mt-header">
        <span className="mt-hand-code" data-testid="mt-hand-label" aria-label={t('Hand code', 'Код сдачи')}>
          {p.handCode ?? (p.handNumber ? `#${p.handNumber}` : p.handId.slice(0, 8))}
        </span>
        <span
          className="mt-hand-number"
          data-testid="mt-hand-number"
          aria-label={t(
            `Hand ${p.handNumber}${p.isReplay || p.replayOfHandId ? ', replay' : ''}`,
            `Раздача ${p.handNumber}${p.isReplay || p.replayOfHandId ? ', повтор' : ''}`,
          )}
        >
          #{p.handNumber}{p.isReplay || p.replayOfHandId ? 'R' : ''}
        </span>
        <span className={`mt-connection${c.connected ? '' : ' mt-connection--offline'}`} role="img" aria-label={t(c.connected ? 'Connected' : 'Disconnected', c.connected ? 'Подключено' : 'Нет связи')} />
        {desktop ? <nav className="dt-nav" aria-label={t('Game views', 'Разделы игры')}>
          <button aria-current="page">{t('Table', 'Стол')}</button>
          {props.onVoice ? <button onClick={props.onVoice}>{t('Voice', 'Голос')}</button> : null}
          <button onClick={props.onStats} disabled={!props.statsAvailable}>{t('Statistics', 'Статистика')}</button>
          <button onClick={props.onAbout}>{t('Rules', 'Правила')}</button>
          {props.onSettings ? <button onClick={props.onSettings}>{t('Settings', 'Настройки')}</button> : null}
        </nav> : null}
        {!desktop && props.onVoice ? <button type="button" className="mt-voice" onClick={props.onVoice}
          title={t('Voice chat', 'Голосовой чат')}>
          <span aria-hidden="true">🎙</span> {t('Voice', 'Голос')}
        </button> : null}
        {!desktop ? <details className="mt-menu"><summary aria-label={t('Table menu', 'Меню стола')}>☰</summary>
          <nav aria-label={t('Table menu', 'Меню стола')}>
            <button onClick={props.onStats} disabled={!props.statsAvailable}>{t('Statistics', 'Статистика')}</button>
            <button onClick={props.onAbout}>{t('About & rules', 'О проекте и правила')}</button>
            {props.onSettings ? <button onClick={props.onSettings}>{t('Settings', 'Настройки')}</button> : null}
          </nav>
        </details> : null}
        {props.headerActions}
      </header>
      {props.commentaryCaption}
      {c.sessionWarning ? <p className="mt-alert" role="alert">{t('Table expires in', 'Стол будет удалён через')} {c.sessionWarning}</p> : null}
      {!c.connected ? <p className="mt-alert" role="status">{t('Reconnecting…', 'Восстанавливаем соединение…')}</p> : null}
      <div className={`mt-scene${showdown ? ' mt-scene--showdown' : ''}`} data-testid="mt-scene">
        <div className="mt-rail" aria-hidden="true" />
        {p.forkRootCode ? <span className="mt-replay" data-testid="fork-banner">{t('Shared game', 'Копия партии')} · {p.partyCode}</span> : null}
        {(p.isReplay || p.replayOfHandId) ? <span className="mt-replay">↻ {t('REPLAY', 'ПОВТОР')} · {p.replayCode}</span> : null}
        <div className="mt-opponents">
          {opponents.map((seat, i) => <div className="mt-seat-anchor" key={seat.id} style={{ left: `${positions[i][0]}%`, top: `${positions[i][1]}%` }}>
            <PlayerSeat compact seat={seat} player={p} language={language} dealerId={props.dealerId} seconds={c.turnSeconds} />
          </div>)}
        </div>
        <section className="mt-board" aria-label={t('Community board', 'Общие карты')}>
          <span className="mt-street" title={runoutStage ? t(
            'The hand ended before these remaining board cards were dealt.',
            'Раздача закончилась до выхода оставшихся карт борда.',
          ) : undefined}>
            {runoutStage
              ? unplayedRunoutLabel(runoutStage, language)
              : stageLabel(p.stage, language)}
          </span>
          <div data-testid="mt-board-cards"><Cards cards={p.community} count={5} board language={language} /></div>
          <div className="mt-pot-summary">
            <div className="mt-pot-info">
              <button ref={potButton} className="mt-pot" type="button" onClick={() => setPotOpen(true)} aria-expanded={potOpen} aria-controls="mt-pot-details">
                <span>{t('Pot', 'Банк')}</span> <strong>{amount(p.potCoins)}</strong><i aria-hidden="true">›</i>
              </button>
              {result ? <PotSplit player={p} language={language} onOpen={() => setPotOpen(true)} />
                : <span className="mt-pot-caption">{t('Bet', 'Ставка')} {amount(p.currentBet)} · {t('Blinds', 'Блайнды')} {amount(p.blinds?.small)}/{amount(p.blinds?.big)}</span>}
            </div>
            {!showdown ? props.coach : null}
          </div>
        </section>
        <div className="mt-hero-anchor"><PlayerSeat compact hero seat={hero} player={p} language={language} dealerId={props.dealerId} seconds={c.turnSeconds} /></div>
        {!desktop ? hints : null}
        <div className="mt-personal-result" data-testid="mt-personal-result" style={!payout ? { visibility: 'hidden' } : undefined} aria-hidden={!payout || undefined}>
          <strong className={net > 0 ? 'mt-net--plus' : net < 0 ? 'mt-net--minus' : undefined}>{t('NET', 'ИТОГ')}: {net > 0 ? '+' : ''}{amount(net)}</strong>
          <span>{t('Contributed', 'Внесено')}: {amount(contributed)} · {t('Payout', 'Выплата')}: {amount(payout?.total)}</span>
        </div>
      </div>
      <div className={desktop ? 'dt-bottom-panel' : 'mt-bottom-panel'}>
        {desktop ? hints : null}
        <ActionDock props={props} language={language} finishedActions={finished ? <section className="mt-finished" role="status">
          {props.allHumansEliminated ? null : <strong>{props.winnerName
            ? `${t('Winner', 'Победитель')}: ${props.winnerName}`
            : t('Table ended by agreement', 'Стол завершён по соглашению')}</strong>}
          {props.isHost ? <div><button disabled={!c.connected} onClick={props.onRestart}>{t('Start a new game', 'Начать новую игру')}</button><button onClick={props.onExit}>{t('Exit to lobby', 'В лобби')}</button></div>
            : <p>{t('Waiting for the host', 'Ждём решения ведущего')}</p>}
          <button onClick={props.onStats}>{t('Final statistics', 'Итоговая статистика')}</button>
        </section> : undefined} />
      </div>
      <p className="mt-notice" role="status" aria-live="polite" aria-atomic="true" style={{ visibility: c.notice ? 'visible' : 'hidden' }}>
        {c.notice ?? '\u00a0'}
      </p>
      <PotDialog player={p} language={language} open={potOpen} onClose={closePot} />
    </div>
  </main>;
}
