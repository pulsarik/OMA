import React from 'react';
import { niceWalletScale, type PartyBoundaryMarker, type ReplayMarker, type WalletHistorySeries } from '../partyStatistics';
import { playerSeriesStyle, type PlayerSeriesStyle } from './playerSeriesStyles';

// The dash and marker patterns make the series identifiable without relying on
// colour alone. This also keeps overlapping lines legible on small screens.
type SeriesStyle = PlayerSeriesStyle;

function SeriesMarker({ x, y, style, title }: {
  x: number;
  y: number;
  style: SeriesStyle;
  title?: string;
}) {
  const common = { fill: style.color, stroke: '#fff', strokeWidth: 2 };
  let shape: React.ReactNode;

  switch (style.marker) {
    case 'square':
      shape = <rect x={x - 5} y={y - 5} width="10" height="10" rx="1" {...common} />;
      break;
    case 'diamond':
      shape = <path d={`M ${x} ${y - 6} L ${x + 6} ${y} L ${x} ${y + 6} L ${x - 6} ${y} Z`} {...common} />;
      break;
    case 'triangle':
      shape = <path d={`M ${x} ${y - 6} L ${x + 6} ${y + 5} L ${x - 6} ${y + 5} Z`} {...common} />;
      break;
    case 'triangle-down':
      shape = <path d={`M ${x - 6} ${y - 5} L ${x + 6} ${y - 5} L ${x} ${y + 6} Z`} {...common} />;
      break;
    default:
      shape = <circle cx={x} cy={y} r="5" {...common} />;
  }

  return <g>{title ? <title>{title}</title> : null}{shape}</g>;
}

type Props = {
  series: WalletHistorySeries[];
  playerName: (playerId: string) => string;
  formatValue: (value: number) => string;
  title: string;
  handLabel: string;
  walletLabel: string;
  durationMinutes?: number;
  replayMarkers?: ReplayMarker[];
  partyBoundaryMarkers?: PartyBoundaryMarker[];
  t: (en: string, ru: string) => string;
};

export function WalletHistoryChart({
  series,
  playerName,
  formatValue,
  title,
  handLabel,
  walletLabel,
  durationMinutes,
  replayMarkers = [],
  partyBoundaryMarkers = [],
  t,
}: Props) {
  const gradientId = React.useId().replace(/:/g, '');
  const points = series.flatMap((item) => item.points);
  if (!points.length) return null;

  const width = 900;
  const height = 340;
  const margin = { top: 30, right: 28, bottom: 54, left: 82 };
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const handNumbers = points.map((point) => point.handNumber);
  const wallets = points.map((point) => point.wallet);
  const minHand = Math.min(...handNumbers);
  const maxHand = Math.max(...handNumbers);
  const walletScale = niceWalletScale(wallets);
  const minWallet = walletScale.min;
  const maxWallet = walletScale.max;
  const x = (handNumber: number) => margin.left + (
    ((handNumber - minHand) / Math.max(1, maxHand - minHand)) * plotWidth
  );
  const y = (wallet: number) => margin.top + (
    ((maxWallet - wallet) / Math.max(1, maxWallet - minWallet)) * plotHeight
  );
  const yTicks = walletScale.ticks;
  const distinctHands = [...new Set(handNumbers)].sort((a, b) => a - b);
  const xTickStep = Math.max(1, Math.ceil(distinctHands.length / 8));
  const xTicks = distinctHands.filter((_, index) => (
    index % xTickStep === 0 || index === distinctHands.length - 1
  ));
  const handsPlayed = Math.max(0, distinctHands.length - 1);
  const roundedMinutes = durationMinutes && durationMinutes > 0 ? Math.max(1, Math.round(durationMinutes)) : 0;
  const lifeSpent = roundedMinutes >= 60
    ? `${Math.floor(roundedMinutes / 60)} ${t('h', 'ч')} ${roundedMinutes % 60 ? `${roundedMinutes % 60} ${t('min', 'мин')}` : ''}`.trim()
    : roundedMinutes > 0 ? `${roundedMinutes} ${t('min', 'мин')}` : t('Not recorded', 'Нет данных');
  const peak = series.flatMap(item => item.points.map(point => ({ ...point, playerId: item.playerId })))
    .reduce((best, point) => point.wallet > best.wallet ? point : best);
  const swings = series.flatMap(item => item.points.slice(1).map((point, index) => ({
    playerId: item.playerId,
    handNumber: point.handNumber,
    change: point.wallet - item.points[index].wallet,
  })));
  const biggestSwing = swings.reduce((best, swing) => Math.abs(swing.change) > Math.abs(best.change) ? swing : best,
    { playerId: series[0].playerId, handNumber: minHand, change: 0 });

  return (
    <section className="wallet-history" data-testid="wallet-history-chart">
      <h3>{title}</h3>
      <div className="wallet-history-canvas">
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}>
          <defs>
            {series.map((item, index) => {
              const style = playerSeriesStyle(index);
              return (
                <linearGradient key={item.playerId} id={`${gradientId}-${index}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={style.color} stopOpacity=".22" />
                  <stop offset="100%" stopColor={style.color} stopOpacity=".015" />
                </linearGradient>
              );
            })}
          </defs>
          <rect x={margin.left} y={margin.top} width={plotWidth} height={plotHeight} rx="12" className="chart-plot" />
          {yTicks.map((tick) => (
            <g key={tick}>
              <line x1={margin.left} x2={width - margin.right} y1={y(tick)} y2={y(tick)} className="chart-grid chart-grid-y" />
              <text x={margin.left - 10} y={y(tick) + 4} textAnchor="end">{formatValue(tick)}</text>
            </g>
          ))}
          {xTicks.map((tick) => (
            <g key={tick}>
              <line x1={x(tick)} x2={x(tick)} y1={margin.top} y2={height - margin.bottom} className="chart-grid chart-grid-x" />
              <text x={x(tick)} y={height - margin.bottom + 20} textAnchor="middle">{tick}</text>
            </g>
          ))}
          <text className="chart-axis-title" x={margin.left + plotWidth / 2} y={height - 8} textAnchor="middle">{handLabel}</text>
          <text className="chart-axis-title" transform={`translate(17 ${margin.top + plotHeight / 2}) rotate(-90)`} textAnchor="middle">{walletLabel}</text>
          {series.map((item, index) => {
            if (item.points.length < 2) return null;
            const firstPoint = item.points[0];
            const lastPoint = item.points[item.points.length - 1];
            const path = item.points.map((point, pointIndex) => (
              `${pointIndex ? 'L' : 'M'} ${x(point.handNumber)} ${y(point.wallet)}`
            )).join(' ');
            const areaPath = `${path} L ${x(lastPoint.handNumber)} ${y(minWallet)} L ${x(firstPoint.handNumber)} ${y(minWallet)} Z`;
            return <path key={item.playerId} d={areaPath} fill={`url(#${gradientId}-${index})`} />;
          })}
          {partyBoundaryMarkers.filter(marker => marker.handNumber >= minHand && marker.handNumber <= maxHand).map(marker => (
            <g key={`party-${marker.handNumber}`} className="chart-party-boundary" data-testid="wallet-party-boundary">
              <title>{t(`New party at hand ${marker.handNumber}`, `Новая партия в раздаче ${marker.handNumber}`)}</title>
              <line x1={x(marker.handNumber)} x2={x(marker.handNumber)} y1={margin.top} y2={height - margin.bottom} />
              <rect x={x(marker.handNumber) - 23} y={margin.top + 30} width="46" height="22" rx="11" />
              <text x={x(marker.handNumber)} y={margin.top + 45} textAnchor="middle">{t('NEW', 'НОВАЯ')}</text>
            </g>
          ))}
          {replayMarkers.filter(marker => marker.handNumber >= minHand && marker.handNumber <= maxHand).map(marker => (
            <g key={`${marker.handNumber}-${marker.life}`} className="chart-replay-marker"
              data-testid={`replay-life-${marker.life}`}>
              <title>{t(`Replay life ${marker.life} spent at hand ${marker.handNumber}`, `Жизнь ${marker.life} потрачена в раздаче ${marker.handNumber}`)}</title>
              <line x1={x(marker.handNumber)} x2={x(marker.handNumber)} y1={margin.top} y2={height - margin.bottom} />
              <rect x={x(marker.handNumber) - 18} y={margin.top + 4} width="36" height="22" rx="11" />
              <text x={x(marker.handNumber)} y={margin.top + 19} textAnchor="middle">♥ {marker.life}</text>
            </g>
          ))}
          {series.map((item, index) => {
            const style = playerSeriesStyle(index);
            const path = item.points.map((point, pointIndex) => (
              `${pointIndex ? 'L' : 'M'} ${x(point.handNumber)} ${y(point.wallet)}`
            )).join(' ');
            return (
              <g key={item.playerId} data-testid={`wallet-series-${item.playerId}`}>
                <path
                  d={path}
                  className="chart-line-halo"
                  fill="none"
                  strokeDasharray={style.dash}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                <path
                  d={path}
                  className="chart-line"
                  fill="none"
                  stroke={style.color}
                  strokeDasharray={style.dash}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {item.points.map((point) => (
                  <SeriesMarker
                    key={point.handNumber}
                    x={x(point.handNumber)}
                    y={y(point.wallet)}
                    style={style}
                    title={`${playerName(item.playerId)} - ${handLabel} ${point.handNumber} - ${walletLabel} ${formatValue(point.wallet)}`}
                  />
                ))}
              </g>
            );
          })}
        </svg>
      </div>
      {replayMarkers.length ? <div className="wallet-replay-key">
        <span aria-hidden="true">♥</span>
        {t('Replay lives spent', 'Потрачено жизней на повтор')}
      </div> : null}
      <div className="wallet-history-facts" aria-label={t('Party facts', 'Факты партии')}>
        <div data-testid="wallet-life-spent">
          <span>{t('Life spent · active time', 'Жизни потрачено · активное время')}</span>
          <strong>{lifeSpent}</strong>
        </div>
        <div>
          <span>{t('Hands survived', 'Раздач прожито')}</span>
          <strong>{handsPlayed}</strong>
        </div>
        <div>
          <span>{t('Table peak', 'Пик за столом')}</span>
          <strong>{formatValue(peak.wallet)}</strong>
          <small>{playerName(peak.playerId)} · {handLabel} {peak.handNumber}</small>
        </div>
        <div>
          <span>{t('Wildest swing', 'Самый резкий поворот')}</span>
          <strong className={biggestSwing.change >= 0 ? 'wallet-fact-positive' : 'wallet-fact-negative'}>
            {biggestSwing.change > 0 ? '+' : ''}{formatValue(biggestSwing.change)}
          </strong>
          <small>{playerName(biggestSwing.playerId)} · {handLabel} {biggestSwing.handNumber}</small>
        </div>
      </div>
    </section>
  );
}
