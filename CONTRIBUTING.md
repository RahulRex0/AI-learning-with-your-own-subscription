# Contributing

Start with the local setup in the [README](README.md). Run the checks from the repository root:

```sh
npm ci
npm test
npm run typecheck
npm run build
```

Run `TEST_DATABASE_URL=postgresql://localhost:5432/study_ai npm test` to include the database-backed workflows. The connection needs permission to create and remove a temporary schema. Tests exercise provider transport with a labeled local fixture and make no model calls.

Run the production browser regressions with the same test database connection:

```sh
npx playwright install chromium webkit
TEST_DATABASE_URL=postgresql://localhost:5432/study_ai npm run test:browser
```

The browser suite builds a temporary copy of Study AI and starts its own PostgreSQL schema, fixture model, API on port 33300, and Next.js on port 35173. It exercises the same-origin proxy without sending study content to any cloud provider. Set `STUDY_BROWSER_API_PORT` and `STUDY_BROWSER_WEB_PORT` to use different free ports. CI runs the database-backed tests and both browser engines on every pull request.

Use the [tutor quality guide](docs/tutor-quality.md) to list versioned fixtures, generate a dry-run report, or opt in to a live run. The automated unit and browser suites use fixture transports.

Include verification for any change that affects persisted data, learning behavior, authorization, or provider integration. Use explicit fixtures for automated tests and account-owned credentials for live verification. When adding an integration, document its environment variables, supported capabilities, and funding model.

Keep changes focused, preserve backward compatibility for saved learning artifacts, and use [the architecture guide](docs/architecture.md) as a map of the codebase.
