# Cognito sign-in, Aurora database and SES email

On the Mac, DeepTrace runs with shared employee accounts, the bundled Postgres container and no email. On AWS, three settings groups in `infra/ec2/.env` switch to managed services. Each one is independent. All three are already listed in [`.env.example`](../../infra/ec2/.env.example).

| Concern | Mac default | AWS |
| --- | --- | --- |
| Sign-in | `DEEPTRACE_AUTH_MODE=employee` (passwords in `.env`) | `DEEPTRACE_AUTH_MODE=cognito` (Cognito Hosted UI) |
| Database | Postgres container in Compose | Amazon Aurora PostgreSQL Serverless v2 via `DEEPTRACE_DATABASE_URL` |
| Email | `disabled`, or `log` to print messages | `DEEPTRACE_EMAIL_BACKEND=ses` |

The FastAPI backend still enforces every permission. The frontend only obtains a token and shows or hides UI.

## Cognito sign-in

### How it works

1. **Sign-in starts:** `/signin/` sends the browser to the Cognito Hosted UI, using the authorization code flow with PKCE. The app client is public and has no secret.
2. **Callback:** Cognito redirects to `/auth/callback/`. The browser exchanges the code for tokens at `<domain>/oauth2/token` and keeps them in `sessionStorage`.
3. **API requests:** each request sends the access token. `auth.py` verifies it against the pool's JWKS and checks the issuer, the `client_id` and `token_use=access`.
4. **Role:** taken from `cognito:groups`. `administrator` wins over `investigator`. A user in none of these groups is an investigator (`analyst`).
5. **Identity:** DeepTrace uses the Cognito `username`. It owns cases, it is what `@mentions` match, and it is the name shown in the workspace.
6. **Expiry:** when the access token expires, the frontend renews it once with the refresh token, then returns to sign-in.
7. **Sign-out:** also ends the Hosted UI session, through `<domain>/logout`.

### Create the user pool

Use the same region as the API.

- **Sign-in identifier:** choose **username** sign-in, with email as a required attribute and alias. Usernames should look like `jsmith`: letters, digits, `.`, `_` and `-` only, which is what `@mentions` match. If email is the username, Cognito assigns UUID usernames, which makes mentions unusable.
- **Self sign-up:** off. Administrators create accounts, and Cognito emails the invitation.
- **MFA:** required (TOTP) is recommended for public-safety use.
- **Email delivery:** set the pool to send through SES (*Messaging → Email → Amazon SES*) with the verified sender below. Invitations and password resets then come from your agency domain. That covers account invites and resets; DeepTrace has no code for them.
- **Groups:** create `investigator` and `administrator`, then add each user to one group.
- **App client:** create a *public client* with no client secret. Allowed flow: *authorization code grant*. Scopes: `openid email profile`.
  - Callback URL: `https://<your-site>/auth/callback/` (for testing from the Mac, also `http://localhost:3000/auth/callback/`).
  - Sign-out URL: `https://<your-site>/signin/`.
- **Domain:** add a Cognito domain (`<prefix>.auth.<region>.amazoncognito.com`) or a custom domain.

```bash
DEEPTRACE_AUTH_MODE=cognito
DEEPTRACE_AWS_REGION=us-east-1
DEEPTRACE_COGNITO_USER_POOL_ID=us-east-1_AbCdEf123
DEEPTRACE_COGNITO_APP_CLIENT_ID=<app client id>
DEEPTRACE_COGNITO_DOMAIN=<prefix>.auth.us-east-1.amazoncognito.com
DEEPTRACE_COGNITO_REDIRECT_URI=https://<your-site>/auth/callback/
DEEPTRACE_COGNITO_LOGOUT_URI=https://<your-site>/signin/
```

In `sandbox` mode, startup fails if the pool, region or client is missing. Employee passwords and `DEEPTRACE_JWT_SECRET` are not needed in Cognito mode.

### Known gaps

- The admin **Users** page creates DeepTrace directory users with passwords. That applies to employee mode only. In Cognito mode, manage users and groups in Cognito.
- A user's stored role in the workflow DB is set on first use. Authorization always uses the role from the current token, so changing someone's group takes effect at their next sign-in.

## Amazon Aurora PostgreSQL (Serverless v2)

The backend uses SQLAlchemy with psycopg 3, so Aurora needs only a connection URL. On startup, tables are created with `create_all`, exactly as with the container.

The sandbox cluster uses these settings:

| Setting | Value |
| --- | --- |
| Engine | Aurora PostgreSQL 17.9 |
| Capacity | Serverless v2, one `db.serverless` instance, 0–4 ACU |
| Network | Private subnets in the API host's VPC; not publicly accessible; port 5432 |
| Encryption | Storage encrypted with KMS |
| Backups | Automated, 7-day retention |
| Parameter group | `default.aurora-postgresql17` |

1. **Create the cluster:** Aurora PostgreSQL with a Serverless v2 instance, in the API host's VPC.
   - The security group allows port 5432 only from the API host's security group.
   - Turn on storage encryption and automated backups. Add a reader instance in a second Availability Zone if you need failover.
   - A minimum capacity of 0 ACU lets the cluster pause when idle, which keeps sandbox cost low. The first request after a pause waits several seconds while it resumes. Set the minimum to 0.5 ACU or more to avoid that.
2. **Create a database and user:** for example, `deeptrace`/`deeptrace`. Keep the password out of Git: put it only in `infra/ec2/.env` on the host, or let RDS manage it in Secrets Manager.
3. **Set the URL:**

   ```bash
   DEEPTRACE_DATABASE_URL=postgresql+psycopg://deeptrace:<password>@<cluster-writer-endpoint>:5432/deeptrace?sslmode=require
   ```

   - URL-encode special characters in the password (`@` → `%40`, `/` → `%2F`, `:` → `%3A`).
   - `sslmode=require` encrypts the connection. To also verify the server certificate, download the [RDS CA bundle](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem) into the data volume and use `sslmode=verify-full&sslrootcert=/data/rds-ca.pem`.
4. **Connection handling:** pooled connections are checked before use (`pool_pre_ping`) and recycled every 30 minutes, so failovers and idle timeouts do not surface as request errors.

The Postgres container still starts under Compose, but nothing connects to it while `DEEPTRACE_DATABASE_URL` points at Aurora.

**Moving existing data:** run `pg_dump` from the container and `pg_restore` into Aurora before switching the URL:

```bash
docker compose exec -T postgres pg_dump -U deeptrace -Fc deeptrace > deeptrace.dump
pg_restore -h <cluster-writer-endpoint> -U deeptrace -d deeptrace --no-owner deeptrace.dump
```

Legacy report history stays in the `deeptrace-data` volume. Keep that volume and leave the S3 bucket and prefix in place when switching the workflow database.

## Amazon SES email

DeepTrace emails people in these cases. Creating a report sends no email, since there is no review step:

| Event | Recipients |
| --- | --- |
| Comment with `@username` | Each mentioned user |
| Analysis finishes (or fails) more than 30 s after the uploader left the page | The uploader |

The person who acted is never emailed about their own action.

**What an email contains:** a short plain-text message with a branded HTML version (logo from `DEEPTRACE_APP_URL/deeptrace-icon.png`), a link to the case (`DEEPTRACE_APP_URL/analyses/<id>/`) and the advisory notice. Filenames, findings, scores and comment text are never included; the recipient signs in to read them.

**When emails are sent:** only after the database commit succeeds. A rejected or rolled-back action sends nothing. SES errors are logged and never fail the request.

**Addresses:**
- In Cognito mode, the user's verified `email` attribute is used (`AdminGetUser`, cached for an hour).
- In employee mode, addresses come from `DEEPTRACE_EMAIL_ADDRESSES`, or from the username itself when it is an email address.
- Users without a known address are skipped, and the skip is logged.

### Set up SES

1. Verify the sending domain (DKIM) or the sender address in SES, in the same region.
2. Request production access. New SES accounts are in the sandbox and can only send to verified addresses.
3. Configure:

```bash
DEEPTRACE_EMAIL_BACKEND=ses
DEEPTRACE_EMAIL_FROM=DeepTrace <no-reply@example.gov>
DEEPTRACE_SES_REGION=us-east-1          # defaults to DEEPTRACE_AWS_REGION
DEEPTRACE_APP_URL=https://<your-site>   # defaults to the first DEEPTRACE_FRONTEND_ORIGINS entry
```

Startup fails if `ses` is chosen without `DEEPTRACE_EMAIL_FROM`. On the Mac, `DEEPTRACE_EMAIL_BACKEND=log` writes each message to the backend log instead of sending it.

## IAM for the API host role

Add these permissions to the instance role, alongside the S3 and Bedrock permissions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect": "Allow", "Action": ["ses:SendEmail"],
     "Resource": "arn:aws:ses:us-east-1:<account>:identity/example.gov"},
    {"Effect": "Allow", "Action": ["cognito-idp:AdminGetUser", "cognito-idp:ListUsersInGroup"],
     "Resource": "arn:aws:cognito-idp:us-east-1:<account>:userpool/<pool id>"}
  ]
}
```

Token verification needs no IAM permissions, because it reads the pool's public JWKS. Aurora uses the database password, not IAM database authentication.
