## How to use

Paste a complete ARN in **Parse an ARN**. Switch **Mode** to **Build from fields** to edit the parsed parts, then copy the resulting ARN.

## Worked examples

**Change a Lambda alias.** In the sample (`arn:aws:lambda:us-east-1:123456789012:function:orders:prod`), the Lambda function is `orders` and its alias is `prod`. Switch **Mode** to **Build from fields** and change **Resource** to `function:orders:staging` (keeping the `function:` prefix). The tool builds `arn:aws:lambda:us-east-1:123456789012:function:orders:staging`, with **Resource type** `function (separator :)` and **Resource ID or path** `orders:staging`.

**Parse a global IAM role ARN.** Paste `arn:aws:iam::123456789012:role/data/reader` in **Parse an ARN**. The tool shows **Partition** `aws`, **Service** `iam`, **Region** `Empty`, **Account ID** `123456789012`, **Resource type** `role (separator /)` and **Resource ID or path** `data/reader`. Adding a region such as `us-east-1` fails with `IAM_SCOPE`, because IAM ARNs leave the region empty.

## Gotchas

[AWS ARN formats](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference-arns.html) allow empty fields. An S3 object such as `arn:aws:s3:::example-bucket/logs/day.csv` has two empty fields between the service and bucket. Keep the adjacent colons.

## FAQ

**Does a matching ARN prove that I have access?**
No. This tool checks the text locally. It does not contact AWS or evaluate a policy.

**Why does a policy have aws in the account field?**
An [AWS-managed IAM policy](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ReadOnlyAccess.html) such as `arn:aws:iam::aws:policy/ReadOnlyAccess` uses `aws` there. A customer-managed policy uses an account ID.
