import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const partitions = [
  'aws',
  'aws-cn',
  'aws-us-gov',
  'aws-eusc',
  'aws-iso',
  'aws-iso-b',
  'aws-iso-e',
  'aws-iso-f',
];
export const parts = ['partition', 'service', 'region', 'account', 'resource'] as const;
export type Fields = Record<(typeof parts)[number], string>;
export type Input = { arn: string } & Fields;
export type Options = { mode: 'parse' | 'build' };
export type Output = Input & { resourceType: string; identifier: string; separator: string };
export const blank: Input = { arn: '', partition: 'aws', service: '', region: '', account: '', resource: '' };

export function run(input: Input, { mode }: Options): ToolResult<Output> {
  const arn =
    mode === 'parse'
      ? input.arn.trim()
      : 'arn:' + parts.map((k) => input[k].trim()).join(':');
  const diagnostics: Diagnostic[] = [];
  function error(code: string, message: string): ToolResult<Output> {
    return { ok: false, diagnostics: [{ level: 'error', code, message }] };
  }
  if (arn.length > 4096 || /[\u0000-\u001f\u007f]/.test(arn))
    return error('ARN_SIZE', 'Use one ARN of up to 4,096 characters without control characters.');
  if (mode === 'build' && parts.some((k) => k !== 'resource' && input[k].includes(':')))
    return error('FIELD_SEPARATOR', 'Only Resource may contain a colon.');
  const match = /^arn:([^:]*):([^:]*):([^:]*):([^:]*):(.*)$/su.exec(arn);
  if (!match)
    return error(
      'ARN_FORMAT',
      'Start with arn: and include all five fields, keeping the colons around empty fields.',
    );
  const [, partition = '', service = '', region = '', account = '', resource = ''] = match;
  if (!partitions.includes(partition)) return error('PARTITION', 'Choose a supported AWS partition.');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(service))
    return error('SERVICE', 'Enter a lowercase service prefix such as iam or lambda.');
  if (region && !/^(?:\*|[a-z]{2,4}(?:-[a-z0-9]+)+-\d+)$/.test(region))
    return error('REGION', 'Use a region such as us-east-1, a wildcard or an empty field.');
  const managedPolicy = service === 'iam' && account === 'aws' && resource.startsWith('policy/');
  if (account && !managedPolicy && !/^(?:\d{12}|\*)$/.test(account))
    return error(
      'ACCOUNT',
      'Use 12 digits, a wildcard or an empty account field. Only AWS-managed IAM policies use aws.',
    );
  if (!resource.trim()) return error('RESOURCE', 'Enter the resource path or identifier.');
  if (service === 'iam' && (region || !account))
    return error('IAM_SCOPE', 'Leave Region empty and supply the account ID, * or aws for a managed policy.');
  const bucket =
    service === 's3' &&
    !/^(accesspoint|job|storagelensconfiguration|storage-lens-group|accessgrantsinstance|accessgrantslocation|accessgrant)[/:]/.test(
      resource,
    );
  if (bucket && (region || account))
    return error('S3_SCOPE', 'Leave Region and Account empty for S3 buckets and objects.');
  if (['lambda', 'sqs', 'sns'].includes(service) && (!region || !account))
    return error('MISSING_SCOPE', 'Supply both Region and Account for this service.');
  if (region && region !== '*') {
    const special = Object.entries({
      'cn-': 'aws-cn',
      'us-gov-': 'aws-us-gov',
      'eusc-': 'aws-eusc',
      'us-iso-': 'aws-iso',
      'us-isob-': 'aws-iso-b',
      'eu-isoe-': 'aws-iso-e',
      'us-isof-': 'aws-iso-f',
    });
    if ((special.find(([prefix]) => region.startsWith(prefix))?.[1] ?? 'aws') !== partition)
      return error('PARTITION_REGION', 'Check that the partition matches the region prefix.');
  }
  const split = bucket || service === 'sns' || service === 'sqs' ? -1 : resource.search(/[/:]/);
  const resourceType = split < 0 ? '' : resource.slice(0, split);
  const identifier = resource.slice(split + 1);
  const separator = split < 0 ? '' : resource.charAt(split);
  if (split === 0 || !identifier || /[*?]/.test(resourceType))
    return error('RESOURCE_TYPE', 'Use a fixed resource type and a nonempty ID after the separator.');
  if (service === 'iam' && resource !== '*' && resource !== 'root' && separator !== '/')
    return error('IAM_PATH', 'Use an IAM path such as role/team/reader or user/alex.');
  if (service === 'lambda' && resource !== '*' && separator !== ':')
    return error('LAMBDA_PATH', 'Use a colon after the Lambda resource type.');
  if (/[*?]/.test(arn))
    diagnostics.push({
      level: 'warning',
      code: 'WILDCARD',
      message: 'This is a pattern. Check which wildcards the policy element permits.',
    });
  if (!['lambda', 'iam', 'sqs', 'sns'].includes(service) && !bucket)
    diagnostics.push({
      level: 'info',
      code: 'GENERIC',
      message: 'Generic ARN checks only. Verify the service-specific resource format.',
    });
  return {
    ok: true,
    output: { arn, partition, service, region, account, resource, resourceType, identifier, separator },
    diagnostics,
  };
}
