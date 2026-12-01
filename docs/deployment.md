# Deployment

The production Next.js server proxies same-origin API requests to Express. The Express process needs PostgreSQL, plus network access to any provider or SearXNG service you configure. A single deployment shares accounts, sessions, and learning progress across users’ signed-in devices.

## Self-hosted instance

Use the Compose setup in the [README](../README.md). The container serves Next.js on port 5173, and Compose publishes it on the host loopback interface by default. Express listens inside the container at port 3000. On Docker hosts, configure local inference URLs so they are reachable inside the app container. A provider in the same Compose network can remain private and addressable by service name. Use a private network or authenticated encrypted connection for remote inference.

For a host installation without Docker, create a PostgreSQL database and matching database login, configure `DATABASE_URL`, then run:

```sh
npm ci
npm run build
npm start
```

The application takes a PostgreSQL advisory lock and applies the idempotent schema in `server/schema.sql` when starting. The configured database account needs schema creation permissions. Keep an up-to-date backup before upgrading schema or application versions.

The ChatGPT plan connection requires a native installation with both processes bound to `127.0.0.1` and the browser running on the same machine. Follow the [local setup](../README.md#chatgpt-plan-usage). Keep the installation's `SIWC_TOKEN_KEY` in protected storage and back it up separately from the database so restored connections can be decrypted. Compose instances use the API-key and inference endpoint options in the [provider table](../README.md#connect-an-ai-provider).

## Public instance

1. Put the app behind an HTTPS reverse proxy and set `SECURE_COOKIES=true`. Set `APP_ORIGIN` to the public HTTPS origin.
2. Keep the database and any inference or search services on private networks. Configure the proxy to restrict public traffic, allow 7 MB request bodies for study-material uploads, and allow streamed responses to pass without buffering.
3. Configure strong application and database credentials through an environment secret store. Configure provider credentials only for usage you intend to sponsor and set spending limits at the provider.
4. Set up PostgreSQL backups, restore verification, and monitoring. Allow for outbound network access to the specific providers you enable.
5. Include the [MIT license and copyright notice](../LICENSE) when distributing the application.

For example, with a reverse proxy on the same Docker host:

```text
study.example.org {
    reverse_proxy 127.0.0.1:5173
}
```

Use your own hostname and set its DNS records for the proxy. Set `TRUST_PROXY_HOPS` to the count of trusted proxy hops when you want Express to attribute rate limits to the end-user address. An HTTP-only local preview uses `SECURE_COOKIES=false`. Connect users over HTTPS on a publicly reachable deployment.

Use API-key or privately hosted inference providers for a public instance. Hosted ChatGPT plan usage requires a separate provider integration. [OpenAI’s hosted partner interest form](https://openai.com/form/sign-in-with-chatgpt-interest/)

### Guest workspaces and storage limits

Guest creation is disabled by default. Set `STUDY_ALLOW_GUESTS=true` to show **Continue as guest** on the sign-in screen. Existing guests can continue using, exporting, or claiming their workspace while their session is valid. A guest session lasts up to 30 days. The application removes expired unclaimed guest workspaces and their study data in batches. Claiming a guest workspace by creating an account preserves its data.

PostgreSQL enforces shared storage limits across API workers. The defaults are 10,000 study records and 128 MiB of logical study content per workspace, 200,000 records and 2 GiB across the instance, and 5,000 guest and registered accounts combined. Existing workspaces at or above a limit can sign in, export, and remove data. A separate limit keeps up to 10 login sessions per account.

To inspect or adjust the limits, use the database's `storage_quota_limits` table. For example, an operator can raise the instance's logical study-content limit to 4 GiB with `UPDATE storage_quota_limits SET instance_bytes = 4294967296 WHERE singleton;`. Account for PostgreSQL indexes, WAL, and backups when sizing disk storage.

Pause all API workers during the first upgrade that adds these limits. The startup migration counts existing study data before the upgraded API serves requests. The time this takes depends on the volume of existing content.

### Instance-funded inference

Public instances require an operator grant before an account can use an instance API key or a server-managed endpoint, including keyless loopback Ollama and LM Studio. A local endpoint can forward work to a paid service. Guests can connect their own keys for the built-in cloud providers. An OpenAI-compatible endpoint needs a grant even when the learner supplies a key, since the endpoint operator controls how it authenticates and pays for requests.

Approve an existing registered account by its UUID after verifying its owner. Study AI does not verify email ownership at signup, so use a verified account UUID for the grant. Run the following statements as the database operator, substituting the approved UUID. To revoke access, run the second statement.

```sql
INSERT INTO shared_inference_grants (user_id)
SELECT id FROM users WHERE id = '<approved-account-uuid>' AND email IS NOT NULL
ON CONFLICT DO NOTHING;

DELETE FROM shared_inference_grants WHERE user_id = '<approved-account-uuid>';
```

A registered account and a public session cookie do not confer a grant. Approved users can choose **Use instance access** in AI provider settings. A request that uses a learner’s own key stays with that key, and the key must be re-entered after the tab reloads. Existing saved cloud or compatible provider preferences without an access choice may need to be saved again.

For a trusted native installation, set `STUDY_TRUSTED_LOCAL_INFERENCE=true` with both `HOST` and `WEB_HOST` set to `127.0.0.1` and `TRUST_PROXY_HOPS=0`. Leave `APP_ORIGIN` unset or use `http://127.0.0.1:5173` with the configured web port. Keep this switch off when the app is reachable through a proxy, tunnel, port forward, or container web binding. On Compose, use registered-account grants for instance-funded providers. In trusted-native mode, keyless loopback inference is unmetered. Point it at a dedicated local daemon and disable the daemon's cloud services if the installation must stay local.

With Ollama, configure `OLLAMA_NO_CLOUD=1` on the Ollama process and restart it for an offline runtime. The accountless quality-check CLI can invoke a keyless loopback runtime with explicit live execution. Use a dedicated local model with cloud features disabled when running it without the paid-inference opt-in. [Ollama local configuration](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)

Shared inference limits are enforced across workers connected to the same PostgreSQL database and schema. Configure the same six `STUDY_INFERENCE_*` values on every worker. Defaults allow 40 requests, 500,000 estimated tokens and two simultaneous generations per account, with 400 requests, 4,000,000 estimated tokens and eight simultaneous generations across the instance. Set a limit to zero to block all instance-funded generation. Daily budgets reset at midnight UTC.

Each admitted upstream attempt reserves estimated input and maximum output tokens. A completed attempt with reported token usage replaces its estimate with the measured count. An attempt without usable usage data, including a failed or cancelled call, keeps its estimate because provider processing may already have started. Completion, failure, and cancellation release the concurrency slot. If a worker exits or loses the database connection before releasing its slot, the slot expires after five minutes. Usage rows record the account UUID and quota data, and admission prunes rows older than the previous UTC day.

Token budgets are approximate admission controls. Configure provider-side spending limits where available, since provider billing, token accounting, and rate limits can differ. The startup schema migration creates the grant and quota tables. Apply the migration before directing traffic to upgraded workers.

## Back up a Compose database

```sh
docker compose exec -T db pg_dump -U study_ai -Fc study_ai > study-ai.dump
```

Store backups securely because they contain account, conversation, and learning data. To verify a backup, restore it to a separate test database and check that accounts and representative learning artifacts are present. For managed PostgreSQL, use the host’s backups and export facilities.
