import type { Diagnostic, ToolResult } from '@dataopskit/core';
export const MAX_INPUT_BYTES = 2048;
export type EpochUnit =
  'seconds' | 'milliseconds' | 'microseconds' | 'nanoseconds';
export interface EpochInput {
  value: string;
}
export interface EpochOptions {
  direction: 'epoch-to-iso' | 'iso-to-epoch';
  unit: EpochUnit | 'auto';
}
export interface EpochOutput {
  isoUtc: string;
  seconds: string;
  milliseconds: string;
  microseconds: string;
  nanoseconds: string;
  resolvedUnit: EpochUnit | null;
  assumedUnit: boolean;
  withinSigned32BitSeconds: boolean;
}
const SECOND = 1_000_000_000n;
const factors: Record<EpochUnit, bigint> = {
  seconds: SECOND,
  milliseconds: 1_000_000n,
  microseconds: 1000n,
  nanoseconds: 1n,
};
export function floorDiv(n: bigint, d: bigint): bigint {
  const q = n / d;
  return n < 0n && n % d !== 0n ? q - 1n : q;
}
const minimum = BigInt(Date.parse('0000-01-01T00:00:00Z')) * 1_000_000n;
const maximum =
  BigInt(Date.parse('9999-12-31T23:59:59.999Z')) * 1_000_000n + 999_999n;
const error = (code: string, message: string): ToolResult<EpochOutput> => ({
  ok: false,
  diagnostics: [{ level: 'error', code, message }],
});
const leap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
export function detectUnit(value: bigint): EpochUnit {
  const n = value < 0n ? -value : value;
  return n < 100_000_000_000n
    ? 'seconds'
    : n < 100_000_000_000_000n
      ? 'milliseconds'
      : n < 100_000_000_000_000_000n
        ? 'microseconds'
        : 'nanoseconds';
}
/** BigInt arithmetic preserves nanoseconds; Date is used only for an exact, bounded integer millisecond calendar. */
export function convertEpoch(
  input: EpochInput,
  options: EpochOptions,
): ToolResult<EpochOutput> {
  if (
    input.value.length > MAX_INPUT_BYTES ||
    new TextEncoder().encode(input.value).byteLength > MAX_INPUT_BYTES
  )
    return error('INPUT_LIMIT', 'Input exceeds 2 KiB of UTF-8 text.');
  const text = input.value.trim();
  if (!text)
    return error('EMPTY_INPUT', 'Enter an integer epoch or an ISO instant.');
  if (
    !['epoch-to-iso', 'iso-to-epoch'].includes(options.direction) ||
    !['auto', ...Object.keys(factors)].includes(options.unit)
  )
    return error(
      'INVALID_OPTIONS',
      'Choose a conversion direction and epoch unit.',
    );
  let ns: bigint;
  let resolvedUnit: EpochUnit | null = null;
  const diagnostics: Diagnostic[] = [];
  if (options.direction === 'epoch-to-iso') {
    if (!/^[+-]?\d+$/.test(text))
      return error(
        'INVALID_EPOCH',
        'Epochs must be signed decimal integers. Fractions, scientific notation and hexadecimal are not accepted.',
      );
    const n = BigInt(text);
    resolvedUnit = options.unit === 'auto' ? detectUnit(n) : options.unit;
    ns = n * factors[resolvedUnit];
    if (options.unit === 'auto')
      diagnostics.push({
        level: 'warning',
        code: 'UNIT_ASSUMED',
        message: `Assumed ${resolvedUnit} by absolute magnitude: <10^11 seconds, <10^14 milliseconds, <10^17 microseconds, otherwise nanoseconds. Small or historical values are ambiguous; select a unit explicitly.`,
      });
  } else {
    const m =
      /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
        text,
      );
    if (!m)
      return error(
        'INVALID_ISO',
        'Use YYYY-MM-DDTHH:mm:ss[.up-to-9-digits]Z or an explicit ±HH:MM offset. Naive dates and expanded years are not supported.',
      );
    const [y, month, day, h, min, sec] = m.slice(1, 7).map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const days = [
      31,
      leap(y) ? 29 : 28,
      31,
      30,
      31,
      30,
      31,
      31,
      30,
      31,
      30,
      31,
    ];
    const oh = Number(m[10] ?? 0),
      om = Number(m[11] ?? 0);
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > days[month - 1]! ||
      h > 23 ||
      min > 59 ||
      sec > 59 ||
      oh > 23 ||
      om > 59
    )
      return error(
        'INVALID_CALENDAR',
        'Invalid calendar date, clock time or numeric offset. Leap seconds and 24:00 are not supported.',
      );
    if (m[8] === '-00:00')
      return error(
        'UNKNOWN_OFFSET',
        '-00:00 denotes an unknown local offset. Use Z or +00:00 for known UTC.',
      );
    const date = new Date(0);
    date.setUTCFullYear(y, month - 1, day);
    date.setUTCHours(h, min, sec, 0);
    const offset = BigInt((oh * 60 + om) * (m[9] === '-' ? -1 : 1));
    ns =
      BigInt(date.getTime()) * 1_000_000n +
      BigInt((m[7] ?? '').padEnd(9, '0')) -
      offset * 60n * SECOND;
  }
  if (ns < minimum || ns > maximum)
    return error(
      'OUT_OF_RANGE',
      'The normalized UTC instant must be within years 0000–9999. Choose the correct input unit.',
    );
  const ms = floorDiv(ns, 1_000_000n);
  const date = new Date(Number(ms));
  const fraction = (ns - floorDiv(ns, SECOND) * SECOND)
    .toString()
    .padStart(9, '0')
    .replace(/0+$/, '')
    .padEnd(3, '0');
  const seconds = floorDiv(ns, SECOND);
  const within = seconds >= -2147483648n && seconds <= 2147483647n;
  diagnostics.push({
    level: 'info',
    code: 'FLOOR_DIVISION',
    message:
      'Integer epoch columns use floor division toward negative infinity. Finer precision remains exact in nanoseconds and ISO UTC.',
  });
  if (!within)
    diagnostics.push({
      level: 'warning',
      code: 'SIGNED_32BIT_RANGE',
      message:
        'Seconds are outside the signed 32-bit range. Systems using 32-bit Unix seconds cannot represent this instant; this converter still can.',
    });
  return {
    ok: true,
    diagnostics,
    output: {
      isoUtc: date.toISOString().slice(0, 19) + '.' + fraction + 'Z',
      seconds: seconds.toString(),
      milliseconds: ms.toString(),
      microseconds: floorDiv(ns, 1000n).toString(),
      nanoseconds: ns.toString(),
      resolvedUnit,
      assumedUnit:
        options.direction === 'epoch-to-iso' && options.unit === 'auto',
      withinSigned32BitSeconds: within,
    },
  };
}
