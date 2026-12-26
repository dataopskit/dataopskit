## How to use

1. Leave **Mode** on **Parse an ARN** and paste a complete ARN in **AWS ARN**, or click **Try a sample**.
2. Read the parts in **Local result**. If the ARN is refused, the message says which part to check.
3. To change a part, switch **Mode** to **Build from fields**. The parsed parts are already filled in.
4. Copy the ARN from **Local result**. **Copy share link** leaves the ARN out unless you tick **Include input in link**.

## Worked examples

**Change a Lambda alias.** In the sample (`arn:aws:lambda:us-east-1:123456789012:function:orders:prod`), the Lambda function is `orders` and its alias is `prod`. Switch **Mode** to **Build from fields** and change **Resource** to `function:orders:staging` (keeping the `function:` prefix). The tool builds `arn:aws:lambda:us-east-1:123456789012:function:orders:staging`, with **Resource type** `function (separator :)` and **Resource ID or path** `orders:staging`.

**Parse a global IAM role ARN.** Paste `arn:aws:iam::123456789012:role/data/reader` in **Parse an ARN**. The tool shows **Partition** `aws`, **Service** `iam`, **Region** `Empty`, **Account ID** `123456789012`, **Resource type** `role (separator /)` and **Resource ID or path** `data/reader`. Adding a region such as `us-east-1` fails with `IAM_SCOPE`, because IAM ARNs leave the region empty.

## Gotchas

- **Empty fields keep their colons.** [AWS ARN formats](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference-arns.html) allow empty fields. An S3 object such as `arn:aws:s3:::example-bucket/logs/day.csv` has two empty fields between the service and bucket.
- **Some resources start with a slash.** An API Gateway stage is `arn:aws:apigateway:us-east-1::/restapis/abc123/stages/prod` ([API Gateway ARN reference](https://docs.aws.amazon.com/apigateway/latest/developerguide/arn-format-reference.html)). The tool shows the whole path, with no separate resource type.
- **Only some services get detailed checks.** IAM, Lambda, SQS, SNS and S3 buckets do. For the rest, a note asks you to verify the format in the [Service Authorization Reference](https://docs.aws.amazon.com/service-authorization/latest/reference/reference_policies_actions-resources-contextkeys.html).

## FAQ

**Does a matching ARN prove that I have access?**
No. This tool checks the text locally. It does not contact AWS or evaluate a policy.

**Why does an ARN have aws in the account field?**
An [AWS-managed IAM policy](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ReadOnlyAccess.html) such as `arn:aws:iam::aws:policy/ReadOnlyAccess` uses `aws` there, because AWS owns it. So do some resources in other services, such as an EKS access policy (`arn:aws:eks::aws:cluster-access-policy/AmazonEKSViewPolicy`). A customer-managed policy uses an account ID.
