import { describe, expect, it } from 'vitest';
import { engineOwner } from './logic.ts';

const fake = () => {
  const engine = { closed: 0, close: async () => void (engine.closed += 1) };
  return engine;
};

describe('engineOwner (#5)', () => {
  it('closes the adopted engine when the page goes', () => {
    const owner = engineOwner();
    const engine = fake();
    owner.open();
    expect(owner.adopt(engine)).toBe(true);
    expect(engine.closed).toBe(0);
    owner.close();
    expect(engine.closed).toBe(1);
    owner.close(); // closing twice closes nothing more
    expect(engine.closed).toBe(1);
  });

  it('closes an engine that arrives after the page has gone, and says so', () => {
    const owner = engineOwner();
    owner.close();
    const late = fake();
    expect(owner.adopt(late)).toBe(false);
    expect(late.closed).toBe(1);
  });

  it('a replacement engine closes the one before it', () => {
    const owner = engineOwner();
    const first = fake();
    const second = fake();
    owner.adopt(first);
    owner.adopt(second);
    owner.adopt(second);
    expect([first.closed, second.closed]).toEqual([1, 0]);
  });

  it('opens again after a StrictMode remount', () => {
    const owner = engineOwner();
    owner.close();
    owner.open();
    const engine = fake();
    expect(owner.adopt(engine)).toBe(true);
    expect(engine.closed).toBe(0);
  });

  it('skips engines without close() and survives a close() that throws or rejects', async () => {
    const owner = engineOwner();
    owner.adopt({});
    expect(() => owner.close()).not.toThrow();
    const throwing = engineOwner();
    throwing.adopt({ close: () => { throw new Error('boom'); } });
    expect(() => throwing.close()).not.toThrow();
    const rejecting = engineOwner();
    rejecting.adopt({ close: () => Promise.reject(new Error('boom')) });
    expect(() => rejecting.close()).not.toThrow();
    await Promise.resolve();
  });
});
