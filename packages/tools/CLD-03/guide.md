## How to use

Paste a complete ARN. Switch to Build from fields to edit the parsed parts, then copy the resulting ARN.

## Worked example

In the sample, the Lambda function is `orders` and its alias is `prod`. Change the last part of Resource to `orders:staging` while retaining the `function:` prefix.

## Gotchas

[AWS ARN formats](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference-arns.html) allow empty fields. An S3 object such as `arn:aws:s3:::example-bucket/logs/day.csv` has two empty fields between the service and bucket. Keep the adjacent colons.

## FAQ

**Does a matching ARN prove that I have access?**
No. This tool checks the text locally. It does not contact AWS or evaluate a policy.
