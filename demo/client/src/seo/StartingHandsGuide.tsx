import React, { useState } from 'react';
import type { Language } from './content';

const HANDS_STYLES = `
 .starting-hands-intro { margin:18px 0 0; padding:18px; border-radius:16px; background:#edf8f1; border-left:4px solid #08734d; }
 .starting-hands-intro strong { display:block; margin-bottom:6px; font-size:18px; }
 .starting-hands-checklist { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:8px; margin:18px 0 26px; padding:0; list-style:none; counter-reset:feature; }
 .starting-hands-checklist li { counter-increment:feature; padding:14px 10px; border:1px solid #d8e2dc; border-radius:13px; background:#f8faf7; color:#3f5148; font-size:13px; line-height:1.45; }
 .starting-hands-checklist li:before { content:counter(feature); display:grid; place-items:center; width:28px; height:28px; margin-bottom:9px; border-radius:50%; background:#075c40; color:#fff; font-weight:900; }
 .starting-hand-groups { display:grid; gap:14px; margin:18px 0 28px; }
 .starting-hand-group { padding:18px; border:1px solid #d8e2dc; border-radius:17px; background:#fff; }
 .starting-hand-group--premium { border-color:#c89730; background:#fff9e9; }
 .starting-hand-group--avoid { border-color:#d5aaa1; background:#fff7f5; }
 .starting-hand-group h3 { margin:0 0 6px; font-size:18px; }
 .starting-hand-group > p { margin:0 0 14px; font-size:14px; }
 .starting-hand-examples { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:10px; }
 .starting-hand-example { min-width:0; padding:13px; border-radius:12px; background:#f1f6f3; }
 .starting-hand-group--premium .starting-hand-example { background:#fff; }
 .starting-hand-group--avoid .starting-hand-example { background:#fff; }
 .starting-hand-cards { display:block; color:#075c40; font-size:19px; font-weight:900; letter-spacing:.02em; }
 .starting-hand-example small { display:block; margin-top:6px; color:#526159; line-height:1.4; }
 .starting-hands-note { padding:15px 17px; border-radius:14px; background:#f4f6f5; color:#526159; font-size:14px; line-height:1.55; }
 .starting-hands-quiz { margin:24px 0; padding:20px; border:1px solid #c9dcd0; border-radius:17px; background:#f6faf7; }
 .starting-hands-quiz h2 { margin-top:0; }
 .starting-hands-quiz-progress { color:#526159; font-size:14px; font-weight:700; }
 .starting-hands-quiz-cards { margin:14px 0; color:#075c40; font-size:clamp(23px,5vw,32px); font-weight:900; letter-spacing:.03em; }
 .starting-hands-quiz-options { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; }
 .starting-hands-quiz-option,.starting-hands-quiz-action { min-height:44px; padding:10px 12px; border:1px solid #b9cbc0; border-radius:10px; background:#fff; color:#17211b; font:inherit; font-weight:750; cursor:pointer; }
 .starting-hands-quiz-option[aria-pressed="true"] { border-color:#08734d; box-shadow:0 0 0 2px #08734d; }
 .starting-hands-quiz-option:focus-visible,.starting-hands-quiz-action:focus-visible { outline:3px solid #b58420; outline-offset:2px; }
 .starting-hands-quiz-action { margin-top:12px; border-color:#08734d; background:#08734d; color:#fff; }
 .starting-hands-quiz-action:disabled { opacity:.5; cursor:not-allowed; }
 .starting-hands-quiz-feedback { margin-top:14px; padding:13px; border-radius:10px; background:#e5f2e9; line-height:1.55; }
 .starting-hands-quiz-feedback--incorrect { background:#fff2e8; }
 @media(max-width:700px) { .starting-hands-checklist { grid-template-columns:1fr 1fr; } .starting-hand-examples { grid-template-columns:1fr; } }
 @media(max-width:560px) { .starting-hands-quiz-options { grid-template-columns:1fr; } }
 @media(max-width:420px) { .starting-hands-checklist { grid-template-columns:1fr; } }
`;

type HandExample = { cards: string; note: string };
type StartingHandTask = { cards: string; answer: number; explanation: string };

export function StartingHandsGuide({ language }: { language: Language }) {
  const ru = language === 'ru';
  const [taskIndex, setTaskIndex] = useState(0);
  const [selectedAnswer, setSelectedAnswer] = useState<number | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [score, setScore] = useState(0);
  const categories = ru
    ? ['Премиальная двухсторонняя', 'Сильная, зависит от ситуации', 'Проблемная структура']
    : ['Premium two-way structure', 'Strong, context-dependent', 'Problematic structure'];
  const tasks: StartingHandTask[] = ru ? [
    { cards: 'A♠ A♥ 2♠ 3♥', answer: 0, explanation: 'Пара тузов усиливает хай, A-2-3 дают лоу с запасной младшей картой, а две масти добавляют возможности для флеша.' },
    { cards: 'A♠ 2♠ 4♦ K♦', answer: 1, explanation: 'Есть A-2 с защитой и две масти, но нет пары тузов. Рука сильная, однако её ценность зависит от позиции и действий до вас.' },
    { cards: 'A♠ 3♠ K♥ K♦', answer: 1, explanation: 'Пара королей даёт путь к сильному хай, но без двойки лоу уязвимо. Это не премиальная двухсторонняя структура.' },
    { cards: 'A♠ 2♦ 7♣ K♥', answer: 2, explanation: 'Это «голое» A-2: нет третьей младшей карты для защиты, полезной масти или связного плана на хай.' },
    { cards: 'K♠ Q♠ J♦ 10♦', answer: 2, explanation: 'Карты связаны и могут собрать сильный хай, но обычно почти не борются за лоу. В PLO8 это существенный недостаток.' },
  ] : [
    { cards: 'A♠ A♥ 2♠ 3♥', answer: 0, explanation: 'The pair of aces supports high, A-2-3 gives low backup, and the two suits add flush possibilities.' },
    { cards: 'A♠ 2♠ 4♦ K♦', answer: 1, explanation: 'It has A-2 with backup and two suits, but no pair of aces. It is strong, though position and prior action matter.' },
    { cards: 'A♠ 3♠ K♥ K♦', answer: 1, explanation: 'The pair of kings offers a high route, but low is vulnerable without a deuce. This is not a premium two-way structure.' },
    { cards: 'A♠ 2♦ 7♣ K♥', answer: 2, explanation: 'This is naked A-2: no third low card for backup, useful suit or connected high plan.' },
    { cards: 'K♠ Q♠ J♦ 10♦', answer: 2, explanation: 'The cards connect well for high, but usually have little claim on low—an important weakness in PLO8.' },
  ];
  const restartTasks = () => {
    setTaskIndex(0);
    setSelectedAnswer(null);
    setSubmitted(false);
    setScore(0);
  };
  const submitTask = () => {
    if (selectedAnswer === null || submitted) return;
    if (selectedAnswer === tasks[taskIndex].answer) setScore(value => value + 1);
    setSubmitted(true);
  };
  const nextTask = () => {
    setTaskIndex(value => value + 1);
    setSelectedAnswer(null);
    setSubmitted(false);
  };
  const features = ru ? [
    'Натсовое лоу: прежде всего A-2, затем A-3 с поддержкой.',
    'Защита от counterfeiting: третья младшая карта, например A-2-3.',
    'Путь к сильному хай: пара тузов, связные старшие карты или натсовая масть.',
    'Мастевой туз: возможность собрать старший флеш, а не слабый флеш.',
    'Связность: карты работают вместе, а не преследуют четыре разные цели.',
  ] : [
    'Nut-low access: usually A-2 first, then supported A-3 combinations.',
    'Counterfeit protection: a third low card, as in A-2-3.',
    'Nut-high routes: aces, connected high cards or a nut suit.',
    'A suited ace: a route to the nut flush rather than a dominated flush.',
    'Cooperation: four cards that support shared plans instead of four separate ideas.',
  ];
  const groups: { className: string; title: string; body: string; examples: HandExample[] }[] = ru ? [
    {
      className: 'starting-hand-group--premium', title: 'Премиальные двухсторонние структуры',
      body: 'Они могут бороться за обе половины банка и часто имеют запасной вариант лоу.', examples: [
        { cards: 'A♠ A♥ 2♠ 3♥', note: 'Пара тузов, A-2-3 и две натсовые масти.' },
        { cards: 'A♠ 2♠ 3♥ 4♥', note: 'Сильное лоу с защитой и две мастевые возможности.' },
        { cards: 'A♠ A♦ 2♠ K♦', note: 'Тузы, A-2 и две сильные масти; нет третьей младшей карты.' },
      ],
    },
    {
      className: '', title: 'Сильные, но зависящие от ситуации',
      body: 'Их ценность заметно меняется из-за позиции, числа соперников и мастей.', examples: [
        { cards: 'A♠ 2♠ 4♦ K♦', note: 'A-2 с защитой и двумя мастями, но без пары тузов.' },
        { cards: 'A♠ 3♠ K♥ K♦', note: 'Сильный хай и A-3; лоу уязвимо без двойки.' },
        { cards: 'A♠ 2♦ Q♠ J♦', note: 'Два направления, но слабее связность и защита лоу.' },
      ],
    },
    {
      className: 'starting-hand-group--avoid', title: 'Проблемные руки и ловушки',
      body: 'Это не автоматический фолд в каждой ситуации, но такие руки часто борются лишь за половину банка или собирают вторые натсы.', examples: [
        { cards: 'A♠ 2♦ 7♣ K♥', note: '«Голое» A-2: нет защиты, масти и связного хай.' },
        { cards: '2♠ 3♦ 4♣ 5♥', note: 'Много младших карт, но без туза лоу часто будет вторым.' },
        { cards: 'K♠ Q♠ J♦ 10♦', note: 'Хорошая хай-структура, но обычно нет борьбы за лоу.' },
      ],
    },
  ] : [
    {
      className: 'starting-hand-group--premium', title: 'Premium two-way structures',
      body: 'These can contest both halves of the pot and often carry low backup.', examples: [
        { cards: 'A♠ A♥ 2♠ 3♥', note: 'Aces, A-2-3 and two nut-suit possibilities.' },
        { cards: 'A♠ 2♠ 3♥ 4♥', note: 'Strong low structure, counterfeit protection and two suits.' },
        { cards: 'A♠ A♦ 2♠ K♦', note: 'Aces, A-2 and two strong suits; no third low card.' },
      ],
    },
    {
      className: '', title: 'Strong but context-dependent',
      body: 'Position, opponent count and exact suits can change their value substantially.', examples: [
        { cards: 'A♠ 2♠ 4♦ K♦', note: 'A-2 with backup and two suits, but no pair of aces.' },
        { cards: 'A♠ 3♠ K♥ K♦', note: 'High strength and A-3; low is vulnerable without a deuce.' },
        { cards: 'A♠ 2♦ Q♠ J♦', note: 'Two-way potential, but weaker low protection and cooperation.' },
      ],
    },
    {
      className: 'starting-hand-group--avoid', title: 'Problem hands and common traps',
      body: 'These are not automatic folds in every spot, but they often chase only half the pot or make second-best hands.', examples: [
        { cards: 'A♠ 2♦ 7♣ K♥', note: 'Naked A-2: no backup low, useful suit or connected high plan.' },
        { cards: '2♠ 3♦ 4♣ 5♥', note: 'Many low cards, but without an ace the low is often second best.' },
        { cards: 'K♠ Q♠ J♦ 10♦', note: 'Coordinated for high, but usually has no claim on the low half.' },
      ],
    },
  ];

  return <section aria-labelledby="starting-hands-framework">
    <style dangerouslySetInnerHTML={{ __html: HANDS_STYLES }} />
    <div className="starting-hands-intro">
      <strong id="starting-hands-framework">{ru ? 'Короткий ответ: ищите руку для scoop, а не только A-2' : 'Short answer: look for a scoop hand, not merely A-2'}</strong>
      <span>{ru
        ? 'Лучшая стартовая рука PLO8 создаёт натсовое лоу, сильный хай и запасные варианты. Четыре красивые карты, которые не работают вместе, обычно хуже.'
        : 'The best PLO8 starting hands combine nut-low potential, a strong high route and backup plans. Four attractive cards that do not cooperate are usually weaker.'}</span>
    </div>
    <h2>{ru ? 'Проверка стартовой руки по пяти признакам' : 'The five-part starting-hand check'}</h2>
    <ol className="starting-hands-checklist">{features.map(feature => <li key={feature}>{feature}</li>)}</ol>
    <h2>{ru ? 'Примеры стартовых рук Omaha Hi-Lo' : 'Omaha Hi-Lo starting-hand examples'}</h2>
    <div className="starting-hand-groups">{groups.map(group => <section className={`starting-hand-group ${group.className}`} key={group.title}>
      <h3>{group.title}</h3><p>{group.body}</p>
      <div className="starting-hand-examples">{group.examples.map(example => <div className="starting-hand-example" key={example.cards}>
        <span className="starting-hand-cards">{example.cards}</span><small>{example.note}</small>
      </div>)}</div>
    </section>)}</div>
    <section className="starting-hands-quiz" aria-labelledby="starting-hands-quiz-title" data-testid="starting-hands-quiz">
      <h2 id="starting-hands-quiz-title">{ru ? 'Интерактивная задача: оцените структуру' : 'Interactive exercise: read the structure'}</h2>
      {taskIndex < tasks.length ? <>
        <p>{ru
          ? 'Выберите наиболее подходящую группу. Это оценка структуры руки, а не автоматическое решение «играть или сбросить».'
          : 'Choose the closest group. This evaluates the hand structure, not an automatic play-or-fold decision.'}</p>
        <p className="starting-hands-quiz-progress" aria-live="polite">
          {ru ? `Задача ${taskIndex + 1} из ${tasks.length} · Верно: ${score}` : `Question ${taskIndex + 1} of ${tasks.length} · Correct: ${score}`}
        </p>
        <div className="starting-hands-quiz-cards" aria-label={ru ? 'Стартовая рука' : 'Starting hand'}>{tasks[taskIndex].cards}</div>
        <div className="starting-hands-quiz-options" role="group" aria-label={ru ? 'Группа руки' : 'Hand category'}>
          {categories.map((category, index) => <button
            className="starting-hands-quiz-option"
            type="button"
            key={category}
            aria-pressed={selectedAnswer === index}
            onClick={() => !submitted && setSelectedAnswer(index)}
          >{category}</button>)}
        </div>
        {!submitted ? <button className="starting-hands-quiz-action" type="button" disabled={selectedAnswer === null} onClick={submitTask}>
          {ru ? 'Проверить ответ' : 'Check answer'}
        </button> : <>
          <div className={`starting-hands-quiz-feedback${selectedAnswer === tasks[taskIndex].answer ? '' : ' starting-hands-quiz-feedback--incorrect'}`} role="status">
            <strong>{selectedAnswer === tasks[taskIndex].answer
              ? (ru ? 'Верно. ' : 'Correct. ')
              : (ru ? `Не совсем. Подходящая группа: ${categories[tasks[taskIndex].answer]}. ` : `Not quite. Best fit: ${categories[tasks[taskIndex].answer]}. `)}</strong>
            {tasks[taskIndex].explanation}
          </div>
          <button className="starting-hands-quiz-action" type="button" onClick={nextTask}>
            {ru ? 'Следующая задача' : 'Next question'}
          </button>
        </>}
      </> : <>
        <p role="status">{ru
          ? `Готово: ${score} из ${tasks.length} правильных ответов. Используйте оценку руки как отправную точку — позиция, соперники и ставки всё равно важны.`
          : `Complete: ${score} of ${tasks.length} correct. Treat hand strength as a starting point—position, opponents and betting still matter.`}</p>
        <button className="starting-hands-quiz-action" type="button" onClick={restartTasks}>
          {ru ? 'Пройти ещё раз' : 'Try again'}
        </button>
      </>}
    </section>
    <p className="starting-hands-note">{ru
      ? 'Примеры показывают структуру, а не обещают фиксированный процент побед. Позиция, число игроков, размеры стеков и действия до вас меняют решение. В Omaha Hi-Lo масти также важны: одинаковые достоинства с другими мастями могут быть заметно слабее.'
      : 'These examples illustrate structure; they do not promise a fixed win rate. Position, player count, stack sizes and prior action change the decision. Suits also matter in Omaha Hi-Lo, so the same ranks with different suits can be materially weaker.'}</p>
  </section>;
}
