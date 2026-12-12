import { useEffect, useRef } from 'react';
import './resumeGameDialog.css';

type ResumeGameDialogProps = {
  language: 'en' | 'ru';
  onResume: () => void;
  onDismiss: () => void;
};

const COPY = {
  en: {
    eyebrow: 'ACTIVE TABLE',
    title: 'Your game is still in progress',
    description: 'It looks like you left the table or closed the page. Your seat is saved, so you can return now.',
    resume: 'Return to your last table',
    dismiss: 'Stay in the lobby',
  },
  ru: {
    eyebrow: 'АКТИВНЫЙ СТОЛ',
    title: 'Ваша игра ещё идёт',
    description: 'Похоже, вы вышли из игры или случайно закрыли страницу. Ваше место сохранено — можно вернуться за стол.',
    resume: 'Вернуться за последний стол',
    dismiss: 'Остаться в лобби',
  },
} as const;

export function ResumeGameDialog({ language, onResume, onDismiss }: ResumeGameDialogProps) {
  const resumeButtonRef = useRef<HTMLButtonElement>(null);
  const text = COPY[language];

  useEffect(() => {
    resumeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDismiss();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onDismiss]);

  return (
    <div className="resume-game-backdrop" role="presentation">
      <section
        className="resume-game-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="resume-game-title"
        aria-describedby="resume-game-description"
        data-testid="resume-game-dialog"
      >
        <span className="resume-game-dialog__icon" aria-hidden="true">♠</span>
        <span className="resume-game-dialog__eyebrow">{text.eyebrow}</span>
        <h2 id="resume-game-title">{text.title}</h2>
        <p id="resume-game-description">{text.description}</p>
        <div className="resume-game-dialog__actions">
          <button ref={resumeButtonRef} type="button" className="resume-game-dialog__resume" onClick={onResume}>
            {text.resume}
          </button>
          <button type="button" className="resume-game-dialog__dismiss" onClick={onDismiss}>
            {text.dismiss}
          </button>
        </div>
      </section>
    </div>
  );
}
