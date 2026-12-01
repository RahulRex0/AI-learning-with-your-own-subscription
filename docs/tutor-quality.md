# Tutor policy and evaluation

The current tutor policy version is `2026-12-01.1`. Completed assistant messages record the policy version and the server-selected interaction intent. Older messages can have empty values.

| Intent | Operation |
| --- | --- |
| `explain` | Answer the learner's question and adapt to their level. Study modes can still offer relevant learning components. |
| `worked_example` | Show the essential derivation and result, with units when applicable. |
| `practice` | Present one new question with a private answer key. Active quiz controls provide hints, reveal the answer, or skip. |
| `grade` | Evaluate the submitted answer against the stored question and rubric. Report feedback for that question alone. |

Selected quiz settings and quiz action IDs take precedence. Straightforward requests are interpreted by application rules. The written grading contract returns a rubric outcome, which the app maps to a score. Exact quantities in the same units, exact fill-in answers, and selected choice indexes can be graded directly. Assistance changes the mastery weight of a passing answer. A hint, skip, or reveal by itself adds no mastery evidence. An incorrect or partial answer contributes evidence when a question reaches its final graded state. Existing saved quiz indexes and outcomes remain usable.

Tutor and grade responses require complete, schema-validated JSON. The parser supports one complete JSON code fence for prompt-guided adapters. A streaming text prefix is a preview and disappears when a failed turn ends. Results, conversations, and mastery update together after validation. Request IDs replay a committed turn without saving it twice. See [provider completion and format support](provider-output.md).

## Input and context

The API and composer enforce a 16,000-character hard limit, measured in UTF-16 code units. Written quiz answers have a separate 2,000-character limit. They preserve the original accepted text. The selected model can have a smaller effective input limit after system instructions, the active rubric, output space, and a safety margin are reserved. History and optional references are trimmed first. When the native schema cannot fit, the same runtime contract can be used through the provider's JSON fallback. If required input still cannot fit, the API returns `context_too_large` and the composer preserves the draft. Large references can be attached as study materials, where the tutor selects relevant excerpts.

For model context limits unavailable from the adapter, the application assumes 8,192 tokens for operator-run endpoints or 16,384 for official hosted services. Set `STUDY_CONTEXT_WINDOW_TOKENS` to the smallest effective window your installation needs to enforce, especially when a local runtime has a lower configured context. For known model limits it acts as a ceiling. The application estimates tokens using up to three ASCII alphanumeric characters per token, one token per other UTF-8 byte, message framing, and a safety margin. The estimate is conservative for ordinary prose and JSON but can differ from the provider's tokenizer.

Quote validation in materials-only explanations checks that cited text exists in the supplied excerpts. Citation fidelity and factual support still require human review. No additional summarization call runs when context is assembled.

## Reproduce the checks

Run the automated checks with mocked provider transports and a dedicated PostgreSQL test connection:

```sh
npm run typecheck
TEST_DATABASE_URL=postgresql://127.0.0.1:5432/study_ai_test npm test
TEST_DATABASE_URL=postgresql://127.0.0.1:5432/study_ai_test npm run test:browser
```

The existing quality script can list fixtures or produce a dry-run report without a model:

```sh
node --import tsx scripts/check-tutor-quality.ts --list
node --import tsx scripts/check-tutor-quality.ts --case source --format ndjson --output quality-dry-run.ndjson
```

For a live local run, start the local runtime and use an installed model:

```sh
OLLAMA_BASE_URL=http://127.0.0.1:11434/v1 \
  node --import tsx scripts/check-tutor-quality.ts --live \
  --provider ollama --model qwen3:4b --prompt-version 2026-12-01.1 \
  --fixtures 2026-12-01.1 --case worked --timeout-ms 90000 \
  --max-output-tokens 2048 --concurrency 1 --format json --output quality-local.json
```

Use a dedicated local daemon with cloud routing disabled for local runs. For external or potentially billed inference, both `--live` and `--allow-paid` are required. Built-in cloud adapters can read a learner-owned key from the environment using `--api-key-env NAME`. Instance access uses the normal PostgreSQL-backed grant and quota checks. An existing local ChatGPT plan connection uses its OAuth account and approved connection with `--account-id` and `--connection-id`. These options take internal UUIDs, and plan execution can use the subscriber's credits. For ChatGPT plan requests, `--max-output-tokens` sets the context reserve. The plan service controls the upstream limit.

The report includes provider and model, prompt and fixture versions, execution settings, and separate passed, failed, skipped, and errored counts. It includes elapsed time when a case runs and token counts when the adapter supplies them. Pattern checks only verify the stated observable condition, such as whether an expected number appears. Subjective quality remains pending human review against each fixture's rubric. The script runs no model judge. CI uses the mocked tests and makes no live evaluation calls.

## Diagnostics

Set `STUDY_DIAGNOSTICS=true` to emit JSON events for tutor turns and artifact saves through the server logger. Fields include the request correlation ID, policy version, provider/model, intent, context fit, model completion, validation, latency, retries, available usage, and save conflicts. Stable error codes include `provider_incomplete`, `provider_error`, `response_schema_invalid`, `context_too_large`, `artifact_state_conflict`, `inference_not_authorized`, and `usage_limit_exceeded`. The events exclude credentials, prompts, documents, learner answers, and raw upstream errors.

The prior local Ollama repair behavior can be enabled for a trusted native HTTP installation with `STUDY_LOCAL_TUTOR_RETRIES=true`. It can repeat a calculation or a duplicate quiz continuation at most once for a keyless loopback model. Hosted and grant-funded routes use their adapter's documented retry behavior.
