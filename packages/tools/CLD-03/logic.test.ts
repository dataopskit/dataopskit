import { readFileSync } from 'node:fs';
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

it.each([
  'arn:aws:iam::aws:policy/ReadOnlyAccess',
  'arn:aws-cn:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
])('round trips managed policy %s', (arn) => {
  const r = parse(arn);
  expect(r).toMatchObject({ ok: true, output: { account: 'aws', resourceType: 'policy' } });
  if (r.ok) expect(run({ ...r.output, arn: '' }, { mode: 'build' })).toEqual(r);
});
it.each([
  'arn:aws:iam::aws:role/admin',
  'arn:aws:iam::aws:root',
  'arn:aws:sqs:us-east-1:aws:policy/foo',
  'arn:aws:iam::aws:policy/',
])('rejects invalid use of the managed account field %s', (arn) => expect(parse(arn).ok).toBe(false));

it('trims leading and trailing whitespace around a pasted ARN while still rejecting embedded newlines', () => {
  const r = parse('  \t arn:aws:iam::001234567890:role/team/reader \r\n ');
  expect(r).toMatchObject({
    ok: true,
    output: {
      arn: 'arn:aws:iam::001234567890:role/team/reader',
      partition: 'aws',
      service: 'iam',
      account: '001234567890',
      resource: 'role/team/reader',
      resourceType: 'role',
      identifier: 'team/reader',
    },
  });
  expect(parse('arn:aws:s3:::bucket\narn:aws:s3:::other').ok).toBe(false);
});

// AWS's own list of ARN formats, with each ${Placeholder} filled in.
const formats = readFileSync(new URL('./fixtures/aws-arn-formats.txt', import.meta.url), 'utf8')
  .split('\n')
  .filter((line) => line && !line.startsWith('#'));
const accountFields = /^\$\{(?:Account|AccountId|AccountOrOrganizationId|VpcOwnerAccount|ManagementAccountId)\}$/;
function fill(format: string): string {
  const fields = format.split(':');
  if (accountFields.test(fields[4]!)) fields[4] = '123456789012';
  return fields
    .join(':')
    .replace('${Partition}', 'aws')
    .replaceAll('${Region}', 'us-east-1')
    .replaceAll(/\$\{[^}]+\}/g, 'name1');
}
// AWS lists MediaConnect offerings with one field too few: "offering" stands where the account goes.
const missingField = 'arn:${Partition}:mediaconnect:${Region}:offering:${OfferingId}';
it('has a list of AWS formats to check', () => {
  expect(formats.length).toBeGreaterThan(200);
  expect(formats).toContain(missingField);
});
it.each(formats.filter((format) => format !== missingField))('accepts and rebuilds the AWS format %s', (format) => {
  const arn = fill(format);
  const r = parse(arn);
  expect(r).toMatchObject({ ok: true, output: { arn } });
  if (!r.ok) return;
  const { resource, resourceType, separator, identifier } = r.output;
  expect(resourceType + separator + identifier).toBe(resource);
  expect(run({ ...r.output, arn: '' }, { mode: 'build' })).toEqual(r);
});

it.each([
  ['arn:aws:apigateway:us-east-1::/restapis/abc123/stages/prod', '', '/restapis/abc123/stages/prod'],
  ['arn:aws:apigateway:us-east-1::/*', '', '/*'],
  ['arn:aws:eks::aws:cluster-access-policy/AmazonEKSViewPolicy', 'cluster-access-policy', 'AmazonEKSViewPolicy'],
  ['arn:aws:imagebuilder:us-east-1:aws-marketplace:component/x/1.0.0', 'component', 'x/1.0.0'],
  ['arn:aws:iam::cloudfront:user/CloudFront Origin Access Identity E1EXAMPLE', 'user', 'CloudFront Origin Access Identity E1EXAMPLE'],
  ['arn:aws:lambda:us-east-1::runtime:07a48df2', 'runtime', '07a48df2'],
  ['arn:aws:s3:us-east-1:123456789012:access-grants/default/grant/a1', 'access-grants', 'default/grant/a1'],
  ['arn:aws:s3::123456789012:accesspoint/example.mrap/object/a', 'accesspoint', 'example.mrap/object/a'],
  // Without a region and account it is a bucket, even when the bucket is called "job".
  ['arn:aws:s3:::job/2026/a.csv', '', 'job/2026/a.csv'],
])('reads %s', (arn, resourceType, identifier) =>
  expect(parse(arn)).toMatchObject({ ok: true, output: { resourceType, identifier } }));

it.each([
  ['arn:aws:apigateway:us-east-1::/', 'RESOURCE_TYPE'],
  ['arn:aws:dynamodb:us-east-1:123456789012::x', 'RESOURCE_TYPE'],
  ['arn:aws:iam::123456789012:/role/reader', 'IAM_PATH'],
  ['arn:aws:lambda:us-east-1:123456789012:/function:x', 'LAMBDA_PATH'],
  ['arn:aws:lambda:us-east-1:123456789012:function/x', 'LAMBDA_PATH'],
  ['arn:aws:lambda:us-east-1:aws:function:x', 'ACCOUNT'],
  ['arn:aws:s3:us-east-1:aws:accesspoint/x', 'ACCOUNT'],
  ['arn:aws:iam::cloudfront:role/x', 'ACCOUNT'],
  ['arn:aws:eks::amazon:cluster-access-policy/x', 'ACCOUNT'],
  ['arn:aws:s3:us-east-1:123456789012:my-bucket/a.csv', 'S3_SCOPE'],
])('still refuses %s with %s', (arn, code) =>
  expect(parse(arn)).toMatchObject({ ok: false, diagnostics: [{ code }] }));
