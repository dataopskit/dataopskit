/**
 * The home heading's rolling role: "data analysts", then "data engineers", then "data platform
 * engineers", one at a time. The roles and the full sentence are in pages/index.astro, and home.css
 * shows this only where animations are welcome. It never stops by itself, so the button beside it
 * does that (WCAG 2.2.2). It is a button, not a checkbox: a focused input turns off paste and "/".
 */

/** How long each role stays, and how long the roll to the next one takes. */
const HOLD_MS = 2000;
const ROLL_MS = 350;
const STEP_MS = HOLD_MS + ROLL_MS;

export function initHomeTitle() {
  const track = document.getElementById('home-roll-track');
  const stop = document.getElementById('home-roll-stop');
  if (!track || !(stop instanceof HTMLButtonElement)) return;

  // The first role is repeated at the end, so the last roll lands on it and the loop has no jump.
  const roles = (track.dataset.roles ?? '').split('\n').length - 1;
  if (roles < 2) return;

  const duration = roles * STEP_MS;
  const at = (line: number) => `translateY(${-100 * line}%)`;
  const frames: Keyframe[] = [];
  for (let i = 0; i < roles; i++) {
    frames.push(
      { offset: (i * STEP_MS) / duration, transform: at(i) },
      { offset: (i * STEP_MS + HOLD_MS) / duration, transform: at(i), easing: 'cubic-bezier(0.65, 0, 0.35, 1)' },
    );
  }
  frames.push({ offset: 1, transform: at(roles) });
  const roll = track.animate(frames, { duration, iterations: Infinity });

  stop.addEventListener('click', () => {
    const stopping = stop.getAttribute('aria-pressed') !== 'true';
    stop.setAttribute('aria-pressed', String(stopping));
    if (!stopping) {
      roll.play();
      return;
    }
    roll.pause();
    // Stopped halfway through a roll: finish it, so a whole word stays in view.
    const time = Number(roll.currentTime ?? 0);
    if (time % STEP_MS > HOLD_MS) roll.currentTime = Math.ceil(time / STEP_MS) * STEP_MS;
  });
  stop.hidden = false;
}
