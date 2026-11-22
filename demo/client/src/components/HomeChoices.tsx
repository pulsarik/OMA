import React from 'react';
import { type Language } from '../seo/content';

export type HomeChoice = 'bots' | 'friends' | 'guests' | 'archive';

const choices = (language: Language) => [
  { target: 'bots', href: '/?start=bots', icon: '♠', title: 'Play with bots', hint: 'Explore the game with hand hints.' },
  { target: 'friends', href: '/?start=friends', icon: '♧', title: 'Play with friends', hint: 'Invite friends to a private table with a PIN.' },
  { target: 'guests', href: '/?start=guests', icon: '♣', title: 'Play with guests', hint: 'Join an open table. No PIN needed.' },
  { target: 'rules', href: '/rules', icon: '?', title: language === 'ru' ? 'Правила' : 'Hand rankings & rules', hint: language === 'ru' ? 'PLO8 в картинках: карты, блайнды и размеры ставок.' : 'Omaha high and low rankings, cards, blinds and bet sizes.' },
  { target: 'practice', href: '/rules#practice-50', icon: '50', title: '50 practice situations', hint: 'Solve card puzzles and explore the explanations.' },
  { target: 'archive', href: '/statistics', icon: '▤', title: 'Statistics', hint: 'Browse the game archive.' },
] as const;

export function HomeChoices({ onChoose, children, language = 'en' }: { onChoose?: (choice: HomeChoice) => void; children?: React.ReactNode; language?: Language }) {
  const ru = language === 'ru';
  const allChoices = choices(language);
  return <div className="welcome-choice-layout">
    {children}
    {[
      {
        id: 'play',
        title: ru ? 'Играть' : 'Play',
        description: ru ? 'Выберите стол и присоединяйтесь к игре.' : 'Choose a table and join a game.',
        choices: allChoices.slice(0, 3),
      },
      {
        id: 'learn',
        title: ru ? 'Учиться' : 'Learn',
        description: ru ? 'Изучайте правила и разбирайте игровые ситуации.' : 'Explore the rules and practice game situations.',
        choices: allChoices.slice(3),
      },
    ].map(group => <section
      className={`welcome-choice-group welcome-choice-group--${group.id}`}
      aria-labelledby={`welcome-choice-title-${group.id}`}
      key={group.id}
    >
      <header className="welcome-choice-heading">
        <span className="welcome-choice-heading__eyebrow">{group.id === 'play'
          ? (ru ? 'ЗА СТОЛОМ' : 'AT THE TABLE')
          : (ru ? 'ТРЕНИРОВКА И СПРАВКА' : 'PRACTICE & REFERENCE')}</span>
        <div>
          <h2 id={`welcome-choice-title-${group.id}`}>{group.title}</h2>
          <p>{group.description}</p>
        </div>
      </header>
      <div className="welcome-choice-grid">
        {group.choices.map(({ target, href, icon, title, hint }) => {
          const props = {
            className: `welcome-choice-card${target === 'bots' ? ' welcome-choice-card--primary' : ''}`,
            style: { border: '1px solid #d8e2dc', borderRadius: 22, background: 'rgba(255,255,255,.96)', boxShadow: '0 24px 70px rgba(1,35,25,.22)', padding: 'clamp(18px, 4vw, 30px)', minHeight: 158, display: 'grid', gridTemplateColumns: '1fr', alignContent: 'start', justifyItems: 'center', gap: 14, textAlign: 'center', color: 'inherit', textDecoration: 'none', cursor: 'pointer' } as React.CSSProperties,
          };
          const content = <>
            <span aria-hidden="true" style={{ display: 'grid', placeItems: 'center', width: 52, height: 52, borderRadius: 16, background: '#e8f7ef', color: '#08734d', fontSize: 28, fontWeight: 800 }}>{icon}</span>
            <span><strong style={{ display: 'block', fontSize: 20 }}>{title}</strong><small style={{ display: 'block', marginTop: 6, color: '#65736a', fontSize: 14, lineHeight: 1.4 }}>{hint}</small></span>
          </>;
          return onChoose && target !== 'practice' && target !== 'rules'
            ? <button key={target} {...props} onClick={() => onChoose(target)}>{content}</button>
            : <a key={target} href={href} {...props}>{content}</a>;
        })}
      </div>
    </section>)}
  </div>;
}
