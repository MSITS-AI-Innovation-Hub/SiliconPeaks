# DeepTrace sandbox infrastructure (Terraform)

This Terraform describes the complete AWS sandbox that DeepTrace ran on. It was generated from the live sandbox account and checked with `terraform plan` until it matched what was deployed.

| File | Resources |
| --- | --- |
| `network.tf` | VPC, public subnet for the host, private database subnets, internet gateway, route tables |
| `security.tf` | Security groups: SSH, CloudFront-only access to ports 3000–8000, host-to-database pair |
| `compute.tf` | EC2 host (NVIDIA GPU; `g6.xlarge` default), Elastic IP, ECR repositories for the backend and frontend images |
| `database.tf` | Aurora PostgreSQL 17 Serverless v2 cluster (0–4 ACU), encrypted, 7-day backups |
| `storage.tf` | S3 media bucket: private, encrypted, versioned, 90-day retention of deleted recordings |
| `iam.tf` | Host role (ECR, S3 media prefix, Bedrock Case Assistant, SES), optional SSM role, GitHub Actions deploy role |
| `auth.tf` | Cognito user pool, hosted sign-in domain, web client, investigator and administrator groups |
| `email.tf` | SES domain identity with DKIM and custom MAIL FROM records |
| `edge.tf` | ACM certificate, CloudFront distribution, DNS records |

The hosted zone for your domain must already exist. Terraform reads it but does not create it.

## Deploy into a new account

Prerequisites: Terraform 1.6+, AWS credentials with administrator access to a sandbox account, a registered domain with a Route 53 hosted zone, and Bedrock model access to Amazon Nova Lite and Claude Haiku 4.5 in the region.

```sh
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars    # fill in your values
export TF_VAR_db_master_password='choose-a-strong-password'
terraform init
terraform plan
terraform apply
```

Then:

1. Copy the outputs (`terraform output`) into `infra/ec2/.env`, using [`.env.example`](../ec2/.env.example) as the template. The database URL is `postgresql+psycopg://deeptrace:<password>@<database_writer_endpoint>:5432/deeptrace?sslmode=require`.
2. Set up the host with [infra/ec2/README.md](../ec2/README.md) and [docs/deployment/aws-deployment.md](../../docs/deployment/aws-deployment.md).
3. Upload the model-asset bundle to `s3://<media_bucket>/ci/model-assets.tgz`. In GitHub, set the deploy workflow's role to `github_deploy_role_arn` and `MODEL_ASSETS_S3_URI` to that S3 path.
4. Create users in the Cognito pool and add each one to `investigator` or `administrator`.
5. A new account starts in the SES sandbox, which can only send to verified addresses. Request SES production access if the app must email anyone else.

## Things to know

- **State holds secrets.** `terraform.tfstate` contains IDs and the database password. It is ignored by Git and must never be committed. A team sharing the stack should move state to an S3 backend.
- **The host is not replaced on AMI changes.** `ami_id` is used only at creation.
- **CloudFront reaches the host over plain HTTP** on ports 3000 and 8000, restricted to CloudFront's address ranges. Viewers always use HTTPS. Putting TLS on the origin is recommended before any real use.
- **PoC settings:** a single host, no Multi-AZ database, and no final snapshot when the database is deleted. See [docs/limitations.md](../../docs/limitations.md).
- `infra/cloudfront/cloudfront.yaml` is the CloudFormation template that originally created the CloudFront distribution and certificate. `edge.tf` covers the same resources. Use one or the other, not both.

## Name overrides

Resource names default to `deeptrace-*`. The original sandbox was built by hand with other names (for example, console-created security groups). `resource_names` in `terraform.tfvars` overrides any default; the keys are in [`locals.tf`](locals.tf). Changing a security group's name or description, or the database names, replaces that resource.
