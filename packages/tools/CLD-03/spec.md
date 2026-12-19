# ARN checks

Checked 2026-12-19. [IAM ARN reference](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference-arns.html) defines the six fields, slash and colon forms, S3 object paths and resource type wildcard restrictions. Keep everything after the fifth colon. Check a pattern separately from its use in a particular policy.

The [AWS SDK partition metadata](https://github.com/boto/botocore/blob/develop/botocore/data/partitions.json) lists aws, aws-cn, aws-us-gov, aws-eusc, aws-iso, aws-iso-b, aws-iso-e and aws-iso-f. Region prefixes are a consistency check. Region existence and service availability are unverified.

Use [IAM identifiers](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html) for global role paths, [Lambda resource types](https://docs.aws.amazon.com/service-authorization/latest/reference/list_lambda.html) for colon-separated function names and [SNS and SQS examples](https://docs.aws.amazon.com/sns/latest/dg/subscribe-sqs-queue-to-sns-topic.html) for regional topics and queues. Special S3 resources and other services receive generic checks. Service-specific naming limits and policy semantics remain unverified.

[AWS ReadOnlyAccess](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ReadOnlyAccess.html) documents the literal account field `aws` for AWS-managed IAM policies. Accept that field only for IAM resources beginning with `policy/` and an empty region. A syntactic match does not establish policy availability in a partition.
