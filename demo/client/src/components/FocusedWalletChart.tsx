import React, { useEffect, useId, useRef, useState } from 'react';
import { niceWalletScale, type PartyBoundaryMarker, type ReplayMarker, type WalletHistorySeries } from '../partyStatistics';
import { playerSeriesStyle } from './playerSeriesStyles';

export function FocusedWalletChart({ series, selectedPlayerId, playerName, formatValue, durationMinutes, replayMarkers = [], partyBoundaryMarkers = [], t }: {
  series: WalletHistorySeries[];
  selectedPlayerId: string;
  playerName: (id: string) => string;
  formatValue: (value: number) => string;
  durationMinutes?: number;
  replayMarkers?: ReplayMarker[];
  partyBoundaryMarkers?: PartyBoundaryMarker[];
  t: (en: string, ru: string) => string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const gradientId = useId().replace(/:/g, '');
  const [width, setWidth] = useState(900);
  const [inspectedHand, setInspectedHand] = useState<number | null>(null);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const points = series.flatMap(item => item.points);
  const selected = series.find(item => item.playerId === selectedPlayerId);
  if (!points.length || !selected?.points.length) return null;
  const hands = [...new Set(points.map(point => point.handNumber))].sort((a, b) => a - b);
  const minHand = hands[0];
  const maxHand = hands[hands.length - 1];
  const wallets = points.map(point => point.wallet);
  const walletScale = niceWalletScale(wallets);
  const minWallet = walletScale.min;
  const maxWallet = walletScale.max;
  const height = 270;
  const left = 64;
  const right = 18;
  const top = 18;
  const bottom = 44;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const x = (hand: number) => left + (hand - minHand) / Math.max(1, maxHand - minHand) * plotWidth;
  const y = (wallet: number) => top + (maxWallet - wallet) / Math.max(1, maxWallet - minWallet) * plotHeight;
  const tickStep = Math.max(1, Math.ceil(hands.length / Math.max(2, Math.floor(plotWidth / 75))));
  const xTicks = hands.filter((_, index) => index % tickStep === 0 && index < hands.length - Math.max(1, tickStep / 2));
  xTicks.push(maxHand);
  const point = selected.points.find(item => item.handNumber === inspectedHand) ?? selected.points[selected.points.length - 1];
  const selectedIndex = series.findIndex(item => item.playerId === selectedPlayerId);
  const selectedColor = playerSeriesStyle(selectedIndex).color;
  const selectedPoints = selected.points;
  const firstPoint = selectedPoints[0];
  const lastPoint = selectedPoints[selectedPoints.length - 1];
  const changes = selectedPoints.slice(1).map((entry, index) => ({
    handNumber: entry.handNumber,
    change: entry.wallet - selectedPoints[index].wallet,
  }));
  const bestJump = changes.reduce((best, entry) => entry.change > best.change ? entry : best,
    { handNumber: firstPoint.handNumber, change: 0 });
  const hardestHit = changes.reduce((worst, entry) => entry.change < worst.change ? entry : worst,
    { handNumber: firstPoint.handNumber, change: 0 });
  const peak = selectedPoints.reduce((best, entry) => entry.wallet > best.wallet ? entry : best, firstPoint);
  const handsPlayed = Math.max(0, selectedPoints.length - 1);
  const roundedMinutes = durationMinutes && durationMinutes > 0 ? Math.max(1, Math.round(durationMinutes)) : 0;
  const lifeSpent = roundedMinutes >= 60
    ? `${Math.floor(roundedMinutes / 60)} ${t('h', 'ч')} ${roundedMinutes % 60 ? `${roundedMinutes % 60} ${t('min', 'мин')}` : ''}`.trim()
    : roundedMinutes > 0 ? `${roundedMinutes} ${t('min', 'мин')}` : t('Not recorded', 'Нет данных');
  const selectedLine = selectedPoints.map((entry, index) => `${index ? 'L' : 'M'} ${x(entry.handNumber)} ${y(entry.wallet)}`).join(' ');
  const selectedArea = `${selectedLine} L ${x(lastPoint.handNumber)} ${height - bottom} L ${x(firstPoint.handNumber)} ${height - bottom} Z`;
  const netResult = lastPoint.wallet - firstPoint.wallet;
  const signedValue = (value: number) => `${value > 0 ? '+' : ''}${formatValue(value)}`;
  // Draw the selected player last; keep original indexes so colors never change.
  const ordered = series.map((item, index) => ({ item, index }))
    .sort((a, b) => Number(a.item.playerId === selectedPlayerId) - Number(b.item.playerId === selectedPlayerId));
  const inspectPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const relativeX = (event.clientX - bounds.left) * width / bounds.width;
    const hand = minHand + Math.max(0, Math.min(1, (relativeX - left) / plotWidth)) * (maxHand - minHand);
    setInspectedHand(hands.reduce((nearest, candidate) => Math.abs(candidate - hand) < Math.abs(nearest - hand) ? candidate : nearest));
  };

  return (
    <div className="statistics-chart" ref={container} data-testid="wallet-history-chart">
      <div className="statistics-chart-summary">
        <div>
          <span>{t('Net result', 'Итог')}</span>
          <strong className={netResult >= 0 ? 'statistics-positive' : 'statistics-negative'}>{signedValue(netResult)}</strong>
        </div>
        <div className="statistics-chart-readout" data-testid="statistics-chart-readout" aria-live="polite">
          <span>{playerName(selectedPlayerId)}</span>
          <span>{t('Hand', 'Раздача')} {point.handNumber}</span>
          <strong>{t('Stack', 'Стек')}: {formatValue(point.wallet)}</strong>
        </div>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={t('Wallet history', 'История стека')}
        onPointerMove={inspectPointer} onPointerDown={inspectPointer}>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={selectedColor} stopOpacity=".3" />
            <stop offset="100%" stopColor={selectedColor} stopOpacity=".02" />
          </linearGradient>
          <filter id={`${gradientId}-glow`} x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation="3" result="blur" />
            <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
        </defs>
        <rect x={left} y={top} width={plotWidth} height={plotHeight} rx="12" className="statistics-chart-plot" />
        {walletScale.ticks.map(tick => (
          <g key={tick}>
            <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} className="statistics-chart-grid" />
            <text x={left - 10} y={y(tick) + 4} textAnchor="end">{formatValue(tick)}</text>
          </g>
        ))}
        <line x1={left} x2={width - right} y1={y(firstPoint.wallet)} y2={y(firstPoint.wallet)} className="statistics-chart-baseline" />
        {xTicks.map(hand => <text key={hand} x={x(hand)} y={height - bottom + 22} textAnchor="middle">{hand}</text>)}
        <text x={left + plotWidth / 2} y={height - 3} textAnchor="middle">{t('Hand', 'Раздача')}</text>
        {partyBoundaryMarkers.filter(marker => marker.handNumber >= minHand && marker.handNumber <= maxHand).map(marker => (
          <g key={`party-${marker.handNumber}`} className="statistics-party-boundary" data-testid="statistics-party-boundary">
            <title>{t(`New party at hand ${marker.handNumber}`, `Новая партия в раздаче ${marker.handNumber}`)}</title>
            <line x1={x(marker.handNumber)} x2={x(marker.handNumber)} y1={top} y2={height - bottom} />
            <rect x={x(marker.handNumber) - 23} y={top + 30} width="46" height="22" rx="11" />
            <text x={x(marker.handNumber)} y={top + 45} textAnchor="middle">{t('NEW', 'НОВАЯ')}</text>
          </g>
        ))}
        {replayMarkers.filter(marker => marker.handNumber >= minHand && marker.handNumber <= maxHand).map(marker => (
          <g key={`${marker.handNumber}-${marker.life}`} className="statistics-replay-marker"
            data-testid={`replay-life-${marker.life}`}>
            <title>{t(`Replay life ${marker.life} spent at hand ${marker.handNumber}`, `Жизнь ${marker.life} потрачена в раздаче ${marker.handNumber}`)}</title>
            <line x1={x(marker.handNumber)} x2={x(marker.handNumber)} y1={top} y2={height - bottom} />
            <rect x={x(marker.handNumber) - 18} y={top + 4} width="36" height="22" rx="11" />
            <text x={x(marker.handNumber)} y={top + 19} textAnchor="middle">♥ {marker.life}</text>
          </g>
        ))}
        <path d={selectedArea} fill={`url(#${gradientId})`} pointerEvents="none" />
        {ordered.map(({ item, index }) => {
          const active = item.playerId === selectedPlayerId;
          const style = playerSeriesStyle(index);
          const last = item.points[item.points.length - 1];
          return <g key={item.playerId} data-testid={`wallet-series-${item.playerId}`} data-selected={active} opacity={active ? 1 : .42}>
            <title>{playerName(item.playerId)}</title>
            <path d={item.points.map((entry, pointIndex) => `${pointIndex ? 'L' : 'M'} ${x(entry.handNumber)} ${y(entry.wallet)}`).join(' ')}
              fill="none" stroke={style.color} strokeWidth={active ? 4 : 1.5} strokeDasharray={style.dash}
              strokeLinejoin="round" strokeLinecap="round" />
            {last ? <circle cx={x(last.handNumber)} cy={y(last.wallet)} r={active ? 4 : 3} fill={style.color} /> : null}
          </g>;
        })}
        <line x1={x(point.handNumber)} x2={x(point.handNumber)} y1={top} y2={height - bottom} stroke={selectedColor} strokeDasharray="3 5" opacity=".35" />
        <circle cx={x(point.handNumber)} cy={y(point.wallet)} r="6" fill={selectedColor} stroke="white" strokeWidth="3"
          filter={`url(#${gradientId}-glow)`} />
      </svg>
      <label className="statistics-chart-control">
        <span>{t('Explore hands', 'Просмотреть раздачи')}</span>
        <input type="range" min={0} max={selected.points.length - 1}
          value={selected.points.indexOf(point)}
          aria-valuetext={`${t('Hand', 'Раздача')} ${point.handNumber}, ${t('Stack', 'Стек')} ${formatValue(point.wallet)}`}
          onChange={event => setInspectedHand(selected.points[Number(event.target.value)].handNumber)} />
      </label>
      {replayMarkers.length ? <div className="statistics-replay-key">
        <span aria-hidden="true">♥</span>
        {t('Replay lives spent', 'Потрачено жизней на повтор')}
      </div> : null}
      <div className="statistics-chart-facts" aria-label={t('Party facts', 'Факты партии')}>
        <div data-testid="statistics-life-spent">
          <span>{t('Life spent · active time', 'Жизни потрачено · активное время')}</span>
          <strong>{lifeSpent}</strong>
          <small>{handsPlayed} {t(handsPlayed === 1 ? 'hand lived through' : 'hands lived through', 'раздач прожито')}</small>
        </div>
        <div>
          <span>{t('Peak stack', 'Пик стека')}</span>
          <strong>{formatValue(peak.wallet)}</strong>
          <small>{t('Hand', 'Раздача')} {peak.handNumber}</small>
        </div>
        <div>
          <span>{t('Best surge', 'Лучший взлёт')}</span>
          <strong className="statistics-positive">{signedValue(bestJump.change)}</strong>
          <small>{t('Hand', 'Раздача')} {bestJump.handNumber}</small>
        </div>
        <div>
          <span>{t('Hardest hit', 'Больнее всего')}</span>
          <strong className="statistics-negative">{signedValue(hardestHit.change)}</strong>
          <small>{t('Hand', 'Раздача')} {hardestHit.handNumber}</small>
        </div>
      </div>
    </div>
  );
}
