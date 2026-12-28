import { useSyncExternalStore } from 'react';

/** True on a Mac, iPhone or iPad, where the shortcut uses ⌘. */
export function isApple(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

const never = () => () => {};

/**
 * "Ctrl+Enter runs", or "⌘+Enter runs" on Apple devices, at the end of the run button's row in tools
 * whose text box runs on it. The page is built with Ctrl, so the key has a fixed width: nothing moves
 * when it changes. Hidden on touch screens.
 */
export function RunShortcut() {
  const apple = useSyncExternalStore(never, () => isApple(navigator.platform || navigator.userAgent), () => false);
  return (
    <span className="run-shortcut" data-field="run-shortcut">
      <kbd>{apple ? '⌘' : 'Ctrl'}</kbd>+<kbd>Enter</kbd> runs
    </span>
  );
}
