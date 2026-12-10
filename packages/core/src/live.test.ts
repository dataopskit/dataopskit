import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A minimal stand-in for React's useState, useRef and useEffect, so useLiveRun can be driven
 * through render, rerender and unmount in Node without a DOM. Effects run after each render in
 * order, an effect re-runs when one of its deps changes (Object.is), and unmount runs every cleanup.
 */
const fakeReact = vi.hoisted(() => {
  type Effect = { deps?: readonly unknown[]; cleanup?: () => void };
  const slots: unknown[] = [];
  let cursor = 0;
  let queued: (() => void)[] = [];

  function changed(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((value, i) => !Object.is(value, prev[i]));
  }

  const api = {
    useRef<T>(initial: T) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i] as { current: T };
    },
    useState<T>(initial: T) {
      const i = cursor++;
      if (!(i in slots)) {
        const cell: [T, (next: T) => void] = [initial, (next) => void (cell[0] = next)];
        slots[i] = cell;
      }
      return slots[i] as [T, (next: T) => void];
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const i = cursor++;
      const prev = slots[i] as Effect | undefined;
      if (prev && !changed(prev.deps, deps)) return;
      queued.push(() => {
        prev?.cleanup?.();
        slots[i] = { deps, cleanup: effect() ?? undefined } satisfies Effect;
      });
    },
  };

  return {
    api,
    render<T>(component: () => T): T {
      cursor = 0;
      const out = component();
      const run = queued;
      queued = [];
      for (const effect of run) effect();
      return out;
    },
    unmount() {
      for (const slot of slots) (slot as Effect | undefined)?.cleanup?.();
      slots.length = 0;
    },
    reset() {
      slots.length = 0;
      queued = [];
    },
  };
});

vi.mock('react', () => fakeReact.api);

const { createDebouncer, useLiveRun, LIVE_RUN_DELAY_MS } = await import('./live.ts');

beforeEach(() => {
  vi.useFakeTimers();
  fakeReact.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createDebouncer (#6)', () => {
  it('waits about 200 ms by default', () => {
    expect(LIVE_RUN_DELAY_MS).toBe(200);
  });

  it('never runs for the first values it sees', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['10.0.0.0/8']);
    d.update(['10.0.0.0/8']);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    expect(d.pending).toBe(false);
  });

  it('runs once after the pause', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['a']);
    d.update(['ab']);
    expect(d.pending).toBe(true);
    vi.advanceTimersByTime(199);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(d.pending).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('restarts the wait on each new value', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['']);
    d.update(['1']);
    vi.advanceTimersByTime(150);
    d.update(['10']);
    vi.advanceTimersByTime(150);
    d.update(['10.']);
    vi.advanceTimersByTime(199);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not restart the wait when the same values are reported again', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['a', false]);
    d.update(['b', false]);
    vi.advanceTimersByTime(150);
    d.update(['b', false]);
    vi.advanceTimersByTime(50);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('compares each value, so a changed option schedules a run too', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['a', false]);
    d.update(['a', true]);
    vi.advanceTimersByTime(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('cancel drops the waiting run', () => {
    const run = vi.fn();
    const pending: boolean[] = [];
    const d = createDebouncer(run, { onPendingChange: (p) => pending.push(p) });
    d.update(['a']);
    d.update(['b']);
    d.cancel();
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    expect(pending).toEqual([true, false]);
  });

  it('while disabled, records changes without running them, even after it is enabled again', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['sample']);
    d.update(['from a link'], false);
    vi.advanceTimersByTime(1000);
    d.update(['from a link'], true);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    d.update(['edited'], true);
    vi.advanceTimersByTime(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('disabling cancels a waiting run', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['a']);
    d.update(['b']);
    d.update(['b'], false);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    expect(d.pending).toBe(false);
  });

  it('pause() holds live runs, records what arrives meanwhile, and handled() ends it', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['sample']);
    d.pause();
    d.update(['from a link']);
    vi.advanceTimersByTime(1000);
    d.update(['edited before the first run']);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    expect(d.paused).toBe(true);
    d.handled(['edited before the first run']);
    d.update(['edited before the first run']);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    expect(d.paused).toBe(false);
    d.update(['edited after']);
    vi.advanceTimersByTime(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('pause() drops a waiting run', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['a']);
    d.update(['b']);
    d.pause();
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
  });

  it('handled() keeps values run by hand from running again, once', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['typed']);
    d.update(['typ']);
    d.handled(['sample']); // Try a sample: drops the waiting run, runs the sample by hand.
    d.update(['sample']);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    d.update(['sample!']);
    d.update(['sample']); // Typed back to the sample: a real edit, so it runs.
    vi.advanceTimersByTime(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('handled() for values that do not change is forgotten at the next update', () => {
    const run = vi.fn();
    const d = createDebouncer(run);
    d.update(['a']);
    d.handled(['a']); // The primary button, with no edit since the last render.
    d.update(['ab']);
    vi.advanceTimersByTime(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('takes a custom delay', () => {
    const run = vi.fn();
    const d = createDebouncer(run, { delay: 50 });
    d.update([1]);
    d.update([2]);
    vi.advanceTimersByTime(50);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('useLiveRun (#6)', () => {
  function mount(initial: { value: string; enabled?: boolean }) {
    const runs: string[] = [];
    let props = initial;
    const render = () =>
      fakeReact.render(() => useLiveRun(() => runs.push(props.value), [props.value], { enabled: props.enabled }));
    let live = render();
    return {
      runs,
      get live() {
        return live;
      },
      rerender(next: { value: string; enabled?: boolean }) {
        props = next;
        live = render();
      },
      unmount: () => fakeReact.unmount(),
    };
  }

  it('never runs for the initial value', () => {
    const t = mount({ value: 'sample' });
    t.rerender({ value: 'sample' });
    vi.advanceTimersByTime(1000);
    expect(t.runs).toEqual([]);
  });

  it('runs once with the latest value after the pause, and a new value resets the timer', () => {
    const t = mount({ value: '' });
    t.rerender({ value: '1' });
    vi.advanceTimersByTime(150);
    t.rerender({ value: '10' });
    vi.advanceTimersByTime(150);
    expect(t.runs).toEqual([]);
    t.rerender({ value: '10' }); // A render with no change does not restart the wait.
    expect(t.live.pending).toBe(true);
    vi.advanceTimersByTime(50);
    expect(t.runs).toEqual(['10']);
    t.rerender({ value: '10' });
    expect(t.live.pending).toBe(false);
  });

  it('cancels a waiting run on unmount', () => {
    const t = mount({ value: 'a' });
    t.rerender({ value: 'ab' });
    t.unmount();
    vi.advanceTimersByTime(1000);
    expect(t.runs).toEqual([]);
  });

  it('cancel() drops the waiting run, for a manual run', () => {
    const t = mount({ value: 'a' });
    t.rerender({ value: 'ab' });
    t.live.cancel();
    vi.advanceTimersByTime(1000);
    expect(t.runs).toEqual([]);
  });

  it('a #state= link fills the form while paused and waits for one explicit run (D-012)', () => {
    const t = mount({ value: 'sample' });
    t.live.pause();
    t.rerender({ value: 'from link' });
    vi.advanceTimersByTime(1000);
    expect(t.runs).toEqual([]);
    t.live.handled(['from link']); // The primary button runs the link's values by hand.
    t.rerender({ value: 'from link' });
    vi.advanceTimersByTime(1000);
    expect(t.runs).toEqual([]);
    t.rerender({ value: 'edited' });
    vi.advanceTimersByTime(200);
    expect(t.runs).toEqual(['edited']);
  });

  it('does not run a value that arrives while disabled (DAT-02 over 64 KiB)', () => {
    const t = mount({ value: 'sample' });
    t.rerender({ value: 'from link', enabled: false });
    vi.advanceTimersByTime(1000);
    t.rerender({ value: 'from link', enabled: true });
    vi.advanceTimersByTime(1000);
    expect(t.runs).toEqual([]);
    t.rerender({ value: 'edited', enabled: true });
    vi.advanceTimersByTime(200);
    expect(t.runs).toEqual(['edited']);
  });
});
