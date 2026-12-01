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
5. Make the corresponding source available to users of your own hosted AGPL deployment. Publish the repository or source archive matching the deployed version and expose its link to users.

For example, with a reverse proxy on the same Docker host:

```text
study.example.org {
    reverse_proxy 127.0.0.1:5173
}
```

Use your own hostname and set its DNS records for the proxy. Set `TRUST_PROXY_HOPS` to the count of trusted proxy hops when you want Express to attribute rate limits to the end-user address. An HTTP-only local preview uses `SECURE_COOKIES=false`. Connect users over HTTPS on a publicly reachable deployment.

Use API-key or privately hosted inference providers for a public instance. Hosted ChatGPT plan usage requires a separate provider integration. [OpenAI’s hosted partner interest form](https://openai.com/form/sign-in-with-chatgpt-interest/)

## Back up a Compose database

```sh
docker compose exec -T db pg_dump -U study_ai -Fc study_ai > study-ai.dump
```

Store backups securely because they contain account, conversation, and learning data. To verify a backup, restore it to a separate test database and check that accounts and representative learning artifacts are present. For managed PostgreSQL, use the host’s backups and export facilities.
