import { expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool } from '@dataopskit/core';
import fixtures from './fixtures.json';
import {
  burnCurves,
  calculateSlo,
  ninesComparison,
  visibleShareInput,
  decimal,
  duration,
  type SloInput,
  type SloOptions,
} from './logic.ts';
import { obs03Tool } from './tool.ts';
const sample: SloInput = {
  target: '99.9',
  customDays: '30',
  totalEvents: '1000000',
  burnRate: '',
};
const run = (
  patch: Partial<SloInput> = {},
  window: SloOptions['window'] = '30d',
) => calculateSlo({ ...sample, ...patch }, { window });
for (const f of fixtures)
  it(f.name, () => {
    const r = run({ target: f.target, customDays: f.days }, 'custom');
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.output.allowedDowntime.totalMilliseconds).toBe(f.ms);
    expect(r.output.allowedDowntime.human).toBe(f.human);
    expect(r.output.allowedBadEvents).toBe(f.events);
    expect(r.output.allowedDowntime.approximate).toBe(false);
  });
it.each([
  '0',
  '100',
  '101',
  '-1',
  '99.9999999999',
  '99.9%',
  'NaN',
  'Infinity',
  '1e2',
  '',
  '.9',
  '<img src=x>',
])('rejects invalid target %j', (target) =>
  expect(run({ target }).diagnostics[0]?.code).toBe('INVALID_TARGET'),
);
it.each(['0', '3651', '-1', '1.5', 'NaN', ''])(
  'rejects custom days %j',
  (customDays) =>
    expect(run({ customDays }, 'custom').diagnostics[0]?.code).toBe(
      'INVALID_WINDOW',
    ),
);
it.each(['7d', '28d', '30d', '90d', '365d'] as const)(
  'uses preset %s',
  (window) => {
    const r = run({}, window);
    expect(r.ok && r.output.windowDays).toBe(window.slice(0, -1));
  },
);
it('does exact decimal and component formatting', () => {
  const r = run();
  expect(r.ok && r.output.errorBudgetPercent).toBe('0.1');
  expect(r.ok && r.output.errorBudgetFraction).toBe('0.001');
  if (r.ok)
    expect([
      r.output.allowedDowntime.days,
      r.output.allowedDowntime.hours,
      r.output.allowedDowntime.minutes,
      r.output.allowedDowntime.seconds,
      r.output.allowedDowntime.milliseconds,
    ]).toEqual(['0', '0', '43', '12', '0']);
  expect(decimal(1n, 100000000000n)).toEqual({
    text: '0.00000000001',
    exact: true,
  });
  expect(duration(1001n).human).toBe('1.001s');
});
it('floors event counts exactly including values beyond JS safe integers', () => {
  const count = '900719925474099300000000000000000000000000000000';
  const r = run({ totalEvents: count });
  expect(r.ok && r.output.allowedBadEvents).toBe(
    (BigInt(count) / 1000n).toString(),
  );
  expect(run({ totalEvents: '1' }).ok).toBe(true);
  const zero = run({ totalEvents: '0' });
  expect(zero.ok && zero.output.allowedBadEvents).toBe('0');
  const absent = run({ totalEvents: '' });
  expect(absent.ok && absent.output.allowedBadEvents).toBeNull();
  for (const totalEvents of ['1.5', '-1', '1e6', '9'.repeat(61)])
    expect(run({ totalEvents }).diagnostics[0]?.code).toBe(
      'INVALID_EVENT_COUNT',
    );
});
it('models full-budget burn, zero burn and repeating rational durations', () => {
  const r = run({ burnRate: '2' });
  expect(r.ok && r.output.timeToExhaustion?.human).toBe('15d');
  const rate = run({ burnRate: '14.4' });
  expect(rate.ok && rate.output.timeToExhaustion?.human).toBe('2d 2h');
  const zero = run({ burnRate: '0' });
  expect(zero.ok && zero.output.zeroBurn).toBe(true);
  expect(zero.ok && zero.output.timeToExhaustion).toBeNull();
  const repeating = run({ burnRate: '3.7' });
  expect(repeating.ok && repeating.output.timeToExhaustion?.approximate).toBe(
    true,
  );
  if (repeating.ok) {
    const d = repeating.output.timeToExhaustion!;
    expect(BigInt(d.numerator) * 37n).toBe(
      BigInt(d.denominator) * 2592000000n * 10n,
    );
    expect(d.totalMilliseconds).toBe('700540540.54054');
  }
});
it('matches 30-day references and scales all lookbacks with the window', () => {
  const r = run(),
    week = run({}, '7d');
  expect(r.ok && week.ok).toBe(true);
  if (!r.ok || !week.ok) return;
  expect(
    r.output.references.map((x) => [
      x.rate,
      x.budgetPercent,
      x.longWindow.human,
      x.shortWindow?.human ?? null,
    ]),
  ).toEqual([
    ['14.4', '2', '1h', '5m'],
    ['6', '5', '6h', '30m'],
    ['3', '10', '1d', '2h'],
    ['1', '10', '3d', '6h'],
    ['1', '100', '30d', null],
  ]);
  expect(week.output.references[0]?.longWindow.human).toBe('14m');
  for (let i = 0; i < 5; i++) {
    const a = r.output.references[i]!.longWindow,
      b = week.output.references[i]!.longWindow;
    expect(BigInt(b.totalMilliseconds) * 30n).toBe(
      BigInt(a.totalMilliseconds) * 7n,
    );
  }
});
it('marks impossible reference rows and refuses impossible input rates', () => {
  const r = run({ target: '1' });
  expect(r.ok && r.output.references[0]?.feasible).toBe(false);
  expect(r.diagnostics[0]?.code).toBe('INFEASIBLE_REFERENCE');
  expect(run({ target: '99', burnRate: '101' }).diagnostics[0]?.code).toBe(
    'IMPOSSIBLE_BURN_RATE',
  );
  for (const burnRate of ['-1', '1e2', '1.0000000001', '1000000000001'])
    expect(run({ burnRate }).diagnostics[0]?.code).toBe('INVALID_BURN_RATE');
});
it('asks about a target written as a fraction, without refusing it', () => {
  const r = run({ target: '0.999', burnRate: '' });
  expect(r.ok && r.output.errorBudgetPercent).toBe('99.001');
  expect(r.diagnostics[0]).toMatchObject({ level: 'warning', code: 'TARGET_BELOW_ONE' });
  expect(r.diagnostics[0]?.message).toContain('If you meant 99.9%, enter 99.9.');
  const refused = run({ target: '0.999', burnRate: '2' });
  expect(refused.diagnostics.map((d) => d.code)).toEqual(['IMPOSSIBLE_BURN_RATE']);
  expect(refused.diagnostics[0]?.message).toContain('enter 99.9.');
  for (const target of ['1', '99.9'])
    expect(run({ target, burnRate: '' }).diagnostics.map((d) => d.code)).not.toContain('TARGET_BELOW_ONE');
});
it('bounds input and validates the tool contract', async () => {
  expect(run({ target: 'x'.repeat(2049) }).diagnostics[0]?.code).toBe(
    'INPUT_LIMIT',
  );
  expect(
    (await executeTool(obs03Tool, sample, { window: 'bad' })).diagnostics[0]
      ?.code,
  ).toBe('INVALID_OPTIONS');
});

it('burn curves reach zero at window / rate, and 1× lasts exactly the window (#140)', () => {
  const c = burnCurves(30);
  expect(c.map((x) => x.label)).toEqual(['1×', '2×', '6×', '14.4×']);
  expect(c.map((x) => x.exhaustedAtDays)).toEqual([30, 15, 5, 2.083]);
  expect(c[3]!.points).toEqual([{ x: 0, y: 100 }, { x: 2.083, y: 0 }]);
  expect(c[0]!.points[1]).toEqual({ x: 30, y: 0 });
});

it('burn curves add your own rate, and a slow rate leaves budget at the window end', () => {
  const c = burnCurves(28, 0.5);
  expect(c.map((x) => x.key)).toEqual(['user', 'r1', 'r2', 'r6', 'r14.4']);
  expect(c[0]!.exhaustedAtDays).toBeNull();
  expect(c[0]!.points[1]).toEqual({ x: 28, y: 50 });
  expect(burnCurves(30, 6).map((x) => x.key)).toEqual(['r1', 'r2', 'r6', 'r14.4']);
  expect(burnCurves(30, 0)).toHaveLength(4);
  expect(burnCurves(0)).toEqual([]);
});

it('nines comparison marks the current target and adds an uncommon one', () => {
  const rows = ninesComparison('99.9');
  expect(rows.map((r) => [r.label, r.minutes, r.current])).toEqual([
    ['99%', 432, false],
    ['99.5%', 216, false],
    ['99.9%', 43.2, true],
    ['99.95%', 21.6, false],
    ['99.99%', 4.32, false],
  ]);
  const odd = ninesComparison('99.999');
  expect(odd).toHaveLength(6);
  expect(odd.at(-1)).toEqual({ key: '99.999', label: '99.999%', minutes: 0.432, current: true });
  expect(ninesComparison('nonsense').some((r) => r.current)).toBe(false);
  // The strictest target it accepts: 0.0259 ms per 30 days, not 0.
  expect(ninesComparison('99.999999999').at(-1)).toMatchObject({ minutes: 0.000000432, current: true });
  expect(ninesComparison('99.9999995').at(-1)!.minutes).toBe(0.000216);
});

it('omits hidden customDays on preset windows in opt-in links and retains it on custom windows', () => {
  const filled: SloInput = { target: '99.95', customDays: '2718', totalEvents: '500000', burnRate: '3' };
  for (const window of ['7d', '28d', '30d', '90d', '365d'] as const) {
    const visible = visibleShareInput(filled, { window });
    expect(visible).toEqual({ target: '99.95', customDays: '', totalEvents: '500000', burnRate: '3' });
    const encoded = encodeToolHash(obs03Tool, { input: visible, options: { window } }, { includeInput: true });
    expect(encoded.ok).toBe(true);
    if (encoded.ok) {
      const decoded = decodeToolHash(obs03Tool, encoded.hash);
      expect(decoded).toEqual({ ok: true, input: visible, options: { window } });
    }
  }
  const customVisible = visibleShareInput(filled, { window: 'custom' });
  expect(customVisible).toEqual(filled);
  const defaultLink = encodeToolHash(obs03Tool, { input: filled, options: { window: '30d' } });
  expect(defaultLink.ok).toBe(true);
  if (defaultLink.ok) {
    expect(decodeToolHash(obs03Tool, defaultLink.hash)).toEqual({ ok: true, input: undefined, options: { window: '30d' } });
  }
});
