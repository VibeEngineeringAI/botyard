# Botyard AWS storage

Select `BOTYARD_DOCUMENTS=dynamodb` and `BOTYARD_OBJECTS=s3`. Install `@botyard/storage-aws` where the server's dynamic imports can resolve it. Each driver can also be selected independently.

| Environment variable | Use |
| --- | --- |
| `BOTYARD_DYNAMODB_TABLE` | Required for DynamoDB. Name of the document table. |
| `BOTYARD_DYNAMODB_CREATE_TABLE` | Set to `1` to create the table on demand, wait for it to become active, and configure TTL. |
| `BOTYARD_DYNAMODB_ENDPOINT` | Optional DynamoDB endpoint override. |
| `BOTYARD_S3_BUCKET` | Required for S3. Name of a general-purpose bucket. |
| `BOTYARD_S3_PREFIX` | Optional directory within the bucket. Dedicate this prefix to Botyard objects. |
| `BOTYARD_S3_ENDPOINT` | Optional S3 endpoint override. |
| `BOTYARD_S3_FORCE_PATH_STYLE` | Set to `1` for MinIO or path-style addressing. |
| `BOTYARD_S3_CREATE_BUCKET` | Set to `1` to create the bucket if it does not exist (needs `s3:CreateBucket`). |
| `AWS_REGION`, `AWS_PROFILE` | AWS region and optional profile. The SDK can also resolve the region from shared configuration. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | Optional process environment credentials. The SDK uses its default credential chain, including workload roles and shared profiles. |

The package exports `DynamoDocumentStore` and `S3ObjectStore` for direct use. Both accept an existing SDK client or client configuration and an optional millisecond clock. The caller owns the lifecycle of an injected client. For local development, `new S3ObjectStore({ bucket, createBucket: true, ...clientOptions })` creates a missing bucket on first access.

## Create production resources

Run with the AWS CLI and provisioning credentials. Supply a globally unique bucket name. This example creates both resources in us-east-1.

```bash
export AWS_REGION=us-east-1
export BOTYARD_DYNAMODB_TABLE=botyard-documents
export BOTYARD_S3_BUCKET=replace-with-your-unique-bucket-name
aws dynamodb create-table --region "$AWS_REGION" --table-name "$BOTYARD_DYNAMODB_TABLE" \
  --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE \
  --billing-mode PAY_PER_REQUEST
aws dynamodb wait table-exists --region "$AWS_REGION" --table-name "$BOTYARD_DYNAMODB_TABLE"
aws dynamodb update-time-to-live --region "$AWS_REGION" --table-name "$BOTYARD_DYNAMODB_TABLE" \
  --time-to-live-specification Enabled=true,AttributeName=ttl
aws s3api create-bucket --region "$AWS_REGION" --bucket "$BOTYARD_S3_BUCKET"
```

### IAM permissions

- On the table ARN, grant `dynamodb:GetItem`, `dynamodb:Query`, `dynamodb:UpdateItem`, `dynamodb:DeleteItem`, and `dynamodb:ConditionCheckItem`. Transactional puts use atomic updates. With table auto-creation enabled, also grant `dynamodb:DescribeTable`, `dynamodb:CreateTable`, `dynamodb:DescribeTimeToLive`, and `dynamodb:UpdateTimeToLive`. [AWS transaction permissions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html)
- On the bucket ARN, grant `s3:ListBucket`. On the managed object ARNs grant `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, and `s3:AbortMultipartUpload`. Presigned URLs use the signer's object permissions. Programmatic bucket creation also needs `s3:CreateBucket`. Supply the appropriate KMS key permissions if the bucket uses a customer-managed KMS key.

## Run the tests

From the repository root, with Docker and curl available for the emulator run:

```bash
packages/storage-aws/scripts/emulators.sh up
BOTYARD_TEST_AWS=1 pnpm --filter @botyard/storage-aws test
packages/storage-aws/scripts/emulators.sh down
pnpm --filter @botyard/storage-aws test
pnpm --filter @botyard/storage-aws typecheck
```

The script binds DynamoDB Local to loopback port 18000 and MinIO to loopback port 18001. It uses digest-pinned Amazon DynamoDB Local and a Parseable-hosted MinIO build. The tests use explicit local credentials. Both commands are repeatable. Teardown removes the two labeled containers and their anonymous volumes.

## AWS and emulator behavior

- Every document read requests strong consistency. Query pagination follows DynamoDB's evaluated keys across filtered pages and the 1 MiB response boundary. It returns a cursor only after finding a further live document.
- `expiresAt` is the authoritative millisecond deadline. Conditions and queries use the store clock. The `ttl` number rounds the deadline up to whole epoch seconds for eventual service cleanup. An expired row can remain physically present for days. Replacing it resets its version atomically. [DynamoDB TTL](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html)
- Botyard enforces 25 distinct keys in one partition. DynamoDB also limits aggregate transaction size to 4 MiB and individual items to 400 KiB. A single 256 KiB JSON document fits, while 25 near-limit documents exceed the AWS transaction limit. Such a transaction fails atomically. SDK and adapter retries cover throttling and transaction conflicts. [DynamoDB constraints](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html)
- `ifAbsent` sends `If-None-Match: *` on a single PUT or multipart completion. An HTTP 412 becomes a condition failure. Other compatible servers must support both conditional operations. For unknown-length streams, the SDK uploader uses up to two concurrent 16 MiB parts. The 10,000-part limit accommodates a 64 GiB snapshot in 4,096 parts. [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- Delete sends `If-Match: *`. AWS checks existence atomically in that request. Custom endpoints receive a preliminary HEAD. The tested MinIO build ignores it and acknowledges deletes of missing objects. The existence check handles sequential deletes there. Overlapping deletes can both report success on that MinIO build. [S3 conditional deletes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-deletes.html)
- S3 list requests use continuation tokens. A page contains keys, sizes, ETags and modification times from ListObjectsV2. Use head to obtain content type and user metadata. User metadata shares S3's 2 KiB user-metadata budget.
