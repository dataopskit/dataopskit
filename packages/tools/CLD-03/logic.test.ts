import { expect, it } from 'vitest';
import { blank, partitions, run } from './logic.ts';
const parse = (arn: string) => run({ ...blank, arn }, { mode: 'parse' });
it.each(partitions)('round trips %s with a global role', (p) => {
  const arn = 'arn:' + p + ':iam::001234567890:role/team/reader';
  const r = parse(arn);
  expect(r).toMatchObject({ ok: true, output: { resourceType: 'role', identifier: 'team/reader' } });
  if (r.ok) expect(run(r.output, { mode: 'build' })).toEqual(r);
});
it('keeps the entire path and wildcard qualifiers', () => {
  expect(parse('arn:aws:s3:::bucket/a:b/c d')).toMatchObject({
    ok: true,
    output: { identifier: 'bucket/a:b/c d' },
  });
  expect(parse('arn:aws:lambda:*:123456789012:function:job:*')).toMatchObject({
    ok: true,
    output: { identifier: 'job:*' },
    diagnostics: [{ code: 'WILDCARD' }],
  });
});
it.each([
  'arn:aws',
  'arn:x:iam::123456789012:root',
  'arn:aws:s3:us-east-1::bucket',
  'arn:aws:iam:us-east-1:123456789012:root',
  'arn:aws:iam::123:role/test',
  'arn:aws:lambda:cn-north-1:123456789012:function:x',
  'arn:aws:lambda:*:*:fun*:id',
  'arn:aws:iam::123456789012:role/',
])('rejects %s', (arn) => expect(parse(arn).ok).toBe(false));
it('rejects a shifted field', () =>
  expect(run({ ...blank, service: 'iam:', resource: 'role/x' }, { mode: 'build' }).ok).toBe(false));
