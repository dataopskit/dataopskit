import type { ToolDef } from '@dataopskit/core';
import { z } from '@dataopskit/core/zod';
import { run, type Input, type Output, type Options } from './logic.ts';
import { blank } from './logic.ts';
export const cld03Tool: ToolDef<Input, Options, Output> = {
  id: 'CLD-03',
  slug: 'aws-arn-builder',
  name: 'AWS ARN Builder and Parser',
  category: 'cloud',
  status: 'beta',
  roles: ['P', 'S', 'D'],
  inputs: ['Text'],
  outputs: ['Text'],
  summary:
    'Check AWS partitions, regions, account IDs and resource paths in your browser. Build or parse an ARN without contacting AWS.',
  keywords: ['amazon resource name', 'aws arn', 'aws partition', 'lambda', 'iam role', 's3 bucket', 'policy'],
  network: 'assets-only',
  shareInput: 'opt-in',
  inputSchema: z.object({
    arn: z.string(),
    partition: z.string(),
    service: z.string(),
    region: z.string(),
    account: z.string(),
    resource: z.string(),
  }),
  optionsSchema: z.object({ mode: z.enum(['parse', 'build']) }),
  sample: {
    label: 'Lambda function with an alias',
    input: {
      ...blank,
      service: 'lambda',
      region: 'us-east-1',
      account: '123456789012',
      resource: 'function:orders:prod',
      arn: 'arn:aws:lambda:us-east-1:123456789012:function:orders:prod',
    },
    options: { mode: 'parse' },
  },
  limits: {
    notes: [
      'Up to 4,096 characters. Checks structure only. An ARN can be well formed and still refer to nothing. No AWS lookup or permission check runs.',
      'Checks the main IAM, Lambda, SQS, SNS and S3 bucket forms. Other resources get general checks only, so verify their format. Region availability is not checked.',
    ],
  },
  related: ['IDN-01', 'NET-01', 'DAT-02'],
  async run(input, options) {
    return run(input, options);
  },
};
