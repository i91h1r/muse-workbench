import { useRef, type PointerEvent } from 'react';
import { crystalMobius, crystalWelcome, museSculptureHero } from '../utils/studioArtworks';
import './frameDeck.css';

interface FrameDeckProps {
  code: string;
  onClick: () => void;
  onFlip?: (step: number) => void;
  label: string;
  delivered?: boolean;
}

const frames = [museSculptureHero, crystalMobius, crystalWelcome];

function tiltDeck(event: PointerEvent<HTMLButtonElement>) {
  const button = event.currentTarget;
  const rect = button.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width - 0.5;
  const y = (event.clientY - rect.top) / rect.height - 0.5;
  button.style.setProperty('--fd-tilt', `rotateX(${-14 * y}deg) rotateY(${20 * x}deg)`);
  button.style.setProperty('--fd-light', `${x * 115}%`);
}

export function FrameDeck({ code, label, onClick, onFlip, delivered }: FrameDeckProps) {
  const first = [...code].reduce((n, c) => n + c.charCodeAt(0), 0) % frames.length;
  const start = useRef<number | null>(null);
  const dragged = useRef(false);
  const resetTilt = (button: HTMLButtonElement) => {
    button.style.removeProperty('--fd-tilt');
    button.style.removeProperty('--fd-light');
  };
  return (
    <button
      type="button"
      className="frame-deck app-no-drag"
      aria-label={label}
      title={label}
      data-flippable={!!onFlip}
      onClick={e => {
        if (dragged.current && e.detail) return;
        if (onFlip) onFlip(1);
        else onClick();
      }}
      onKeyDown={e => {
        if (!onFlip || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        onFlip(e.key === 'ArrowLeft' ? -1 : 1);
      }}
      onPointerDown={e => {
        dragged.current = false;
        if (!onFlip || e.button !== 0) return;
        start.current = e.clientX;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        tiltDeck(e);
        if (start.current === null) return;
        const dx = Math.max(-60, Math.min(60, e.clientX - start.current));
        e.currentTarget.style.setProperty('--fd-drag', `translateX(${dx}px) rotate(${dx / 5}deg)`);
      }}
      onPointerUp={e => {
        if (start.current === null) return;
        const dx = e.clientX - start.current;
        dragged.current = Math.abs(dx) > 24;
        if (dragged.current) onFlip?.(dx < 0 ? 1 : -1);
      }}
      onLostPointerCapture={e => {
        start.current = null;
        e.currentTarget.style.removeProperty('--fd-drag');
        resetTilt(e.currentTarget);
      }}
      onPointerLeave={e => resetTilt(e.currentTarget)}
    >
      <span className="frame-deck-stack" aria-hidden="true">
        {[2, 1, 0].map((depth) => (
          <span className="frame-deck-slide" key={depth}>
            <span className="frame-deck-film" key={depth ? depth : code}>
              <img src={frames[(first + depth) % frames.length]} alt="" draggable={false} />
              {depth === 0 && code && (
                <span className="frame-deck-code" data-delivered={delivered}>{code}</span>
              )}
            </span>
          </span>
        ))}
      </span>
    </button>
  );
}
