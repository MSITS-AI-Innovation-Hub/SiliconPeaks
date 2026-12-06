# Public HTTPS with CloudFront

CloudFront serves DeepTrace on one HTTPS domain. It sends requests to the EC2 host by path:

```text
browser ──HTTPS──▶ CloudFront (deeptrace.example.gov, ACM certificate)
                     ├── /v1/*, /health   ──HTTP──▶ EC2 :8000  (FastAPI, never cached)
                     ├── /_next/static/*  ──HTTP──▶ EC2 :3000  (hashed build assets, cached)
                     └── everything else  ──HTTP──▶ EC2 :3000  (Next.js, not cached)
```

Because the site and the API share one origin, the browser makes no cross-origin calls. Cognito callback and logout URLs are on that same domain.

The template is [`infra/cloudfront/cloudfront.yaml`](../../infra/cloudfront/cloudfront.yaml). Replace `deeptrace.example.gov` with a domain you control; `example.gov` is a placeholder.

## Before you start: request duration

`POST /v1/analyze` runs every detector before it responds. CloudFront waits **60 seconds** for an origin response by default, and returns `504` after that.

1. **Measure:** run an analysis through the SSH tunnel and read `processing.elapsed_seconds` in the response.
2. **Up to about 50 s:** the defaults work.
3. **Up to 180 s:** request a quota increase. In *Service Quotas → CloudFront → Response timeout per origin*, ask for 180 seconds, then deploy with `OriginReadTimeout=180`.
4. **Longer than 180 s:** CloudFront cannot carry the request. The analyze call would have to become asynchronous (submit, then poll), which is an application change.

## 1. Give the host a stable name

CloudFront needs a DNS name for its origin, and an instance's public name changes when it stops. Attach an Elastic IP:

```bash
REGION=us-east-1
ALLOC=$(aws ec2 allocate-address --region $REGION --query AllocationId --output text)
aws ec2 associate-address --region $REGION --instance-id <instance-id> --allocation-id $ALLOC
aws ec2 describe-instances --region $REGION --instance-ids <instance-id> \
  --query 'Reservations[0].Instances[0].PublicDnsName' --output text
# → ec2-x-x-x-x.compute-1.amazonaws.com   (this is OriginDomainName)
```

## 2. Let only CloudFront reach the host

AWS maintains a managed prefix list of CloudFront's origin-facing addresses. It counts as about 55 rules against the security group quota (60 by default). For that reason, use **one** rule covering ports 3000–8000 rather than two separate rules. Docker publishes only 3000 and 8000 in that range.

```bash
PL=$(aws ec2 describe-managed-prefix-lists --region $REGION \
  --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
  --query 'PrefixLists[0].PrefixListId' --output text)
aws ec2 authorize-security-group-ingress --region $REGION --group-id <instance-sg> \
  --ip-permissions "IpProtocol=tcp,FromPort=3000,ToPort=8000,PrefixListIds=[{PrefixListId=$PL}]"
```

Leave SSH closed to the world. Use SSM, or port 22 from your own IP only. Do not add any other rule for 3000–8000.

## 3. Deploy the distribution

The stack must be in **us-east-1**, because CloudFront only uses certificates from there. That holds even if the instance runs elsewhere.

**If the domain's DNS is in Route 53:** the certificate validates itself and the `A`/`AAAA` alias records are created for you.

```bash
aws cloudformation deploy --region us-east-1 --stack-name deeptrace-cdn \
  --template-file infra/cloudfront/cloudfront.yaml \
  --parameter-overrides DomainName=deeptrace.example.gov \
    OriginDomainName=ec2-x-x-x-x.compute-1.amazonaws.com \
    HostedZoneId=<route53-zone-id> OriginReadTimeout=60
```

**If DNS is elsewhere:** leave out `HostedZoneId`. The stack then waits at the certificate step until the domain is validated.

1. Start the deploy.
2. While it waits, open *ACM (us-east-1) → the pending certificate*, and add the CNAME it shows at your DNS provider.
3. After the stack finishes, add a CNAME from `deeptrace.example.gov` to the `DistributionDomainName` output.

A first deploy usually takes 5–15 minutes.

## 4. Point DeepTrace at the domain

In `infra/ec2/.env` on the server (already filled in [`.env.example`](../../infra/ec2/.env.example)):

```bash
DEEPTRACE_BIND_ADDRESS=0.0.0.0
NEXT_PUBLIC_API_BASE_URL=https://deeptrace.example.gov
DEEPTRACE_FRONTEND_ORIGINS=["https://deeptrace.example.gov"]
DEEPTRACE_APP_URL=https://deeptrace.example.gov
DEEPTRACE_COGNITO_REDIRECT_URI=https://deeptrace.example.gov/auth/callback/
DEEPTRACE_COGNITO_LOGOUT_URI=https://deeptrace.example.gov/signin/
```

`NEXT_PUBLIC_API_BASE_URL` is compiled into the frontend, so rebuild it:

```bash
docker compose up -d              # in ~/infra on the host; recreates with the new .env
```

Add the HTTPS URLs to the Cognito app client. The update replaces its whole configuration, so repeat the OAuth settings:

```bash
aws cognito-idp update-user-pool-client --user-pool-id <pool> --client-id <client> \
  --allowed-o-auth-flows-user-pool-client --allowed-o-auth-flows code \
  --allowed-o-auth-scopes openid email profile --supported-identity-providers COGNITO \
  --explicit-auth-flows ALLOW_REFRESH_TOKEN_AUTH \
  --callback-urls https://deeptrace.example.gov/auth/callback/ http://localhost:3000/auth/callback/ \
  --logout-urls https://deeptrace.example.gov/signin/ http://localhost:3000/signin/
```

## 5. Verify

1. **API health:** `curl -fsS https://deeptrace.example.gov/health` returns the health JSON.
2. **Host not exposed:** `curl -m 5 http://<elastic-ip>:8000/health` from your laptop **times out**, because only CloudFront can reach the host.
3. **Sign-in:** open `https://deeptrace.example.gov`. Sign-in goes to Cognito and comes back to `/auth/callback/`.
4. **Uploads and playback:** upload a recording and open the case. Playback works, and the analysis finishes without a `504`.

## Notes

- **Traffic from CloudFront to EC2 is plain HTTP.** It travels on the AWS network, but it is not encrypted end to end. For end-to-end TLS, put an ALB with its own ACM certificate in front of the instance and use the ALB as the origin with `https-only`.
- **Any CloudFront distribution can use the managed prefix list.** It therefore limits *which network* can reach the host, not *which distribution*. The API still requires a valid token on every request. For stricter origin locking, add a secret custom origin header and reject requests without it at a reverse proxy, or move the instance to a private subnet and use a CloudFront VPC origin.
- **Uploads go through CloudFront unchanged.** The 100 MB limit (`DEEPTRACE_MAX_UPLOAD_MB`) is still enforced by the API. If you add AWS WAF, its body inspection only reads the first part of a request, so keep size limits in the API.
