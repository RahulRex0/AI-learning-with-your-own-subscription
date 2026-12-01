# Architecture

The React workspace calls an Express API through the Next.js same-origin rewrite. PostgreSQL holds application state. AI adapters transform a limited context into provider-specific API requests, and a shared Zod protocol validates the structured reply before it can create persistent artifacts.

## Data and study flow

1. An authenticated session identifies the learner. Workspace APIs scope projects, sessions, materials, and artifacts to that account.
2. A study session keeps the chosen mode, project, linked parent session, and message history. The server assembles relevant recent messages, project knowledge, and selected material excerpts for a tutor request.
3. The selected provider streams a response. The tutor treats documents and search results as quoted source data and gives the provider a bounded set of structured learning components.
4. The validated reply can create saved artifacts. Artifact interactions update state in PostgreSQL so the learner can reopen a deck, roadmap, quiz, or simulation.
5. Finalized quiz evaluation and card recall add evidence to the learner’s concept model when memory is enabled.

An edit or retry creates a linked session with a snapshot of messages before the chosen learner prompt. The prompt opens as an editable draft. Artifact state and assessment evidence belong to the sessions where they were recorded. Temporary sessions preserve their own transcript and activity state. They skip shared knowledge retrieval and mastery updates, and their decks stay out of the global revision queue.

See [tutor policy and evaluation](tutor-quality.md) for input limits, intent, grading, and diagnostics. See [provider output and completion](provider-output.md) for endpoint capabilities.

## Learner model

The model keys concepts by learner, project, and normalized concept name. A concept record tracks mastery estimate, evidence count, a recent misconception, and when the concept is due for review. Evidence records identify the source and its assessment score. A weighted update uses new evidence to adjust mastery estimates. The concept detail screen shows the latest 100 records and allows editing the learning note, removing the concept, or launching targeted practice.

Card ratings use a modified SM-2 schedule with four recall grades and a short relearning interval. Reviews record repetitions, ease, interval, and due time independently of the model provider. Answer keys stay on the server until a question has been resolved. The tutor prompt adapts to previous activity and recent evidence, then the model proposes the next activity.

Quiz artifacts retain the study source scope across questions. Configured runs also save their format, difficulty, and question order. The server links advances to the next saved question and computes fixed-length results from the recorded outcomes. Results can be reopened without calling the model.

Deck and roadmap edits lock the artifact and increment its content revision. The same database transaction remaps saved schedules and completion state to the updated content. Unchanged cards retain their schedules. Otherwise unchanged milestones retain completion through reorders and renames. The revision check prevents an outdated browser tab from applying a review or state change to a reordered item.

Progress writes also compare and increment an independent state version in PostgreSQL. The startup migration adds version zero to existing rows without changing their saved state. Any state or content mutation advances this version, including reviews and grading. A stale progress save returns `artifact_state_conflict` with the latest authorized snapshot. The browser sends progress changes in order per activity and can replay a milestone toggle against newer progress while the content revision matches. Changes addressed to edited content must be reapplied against that content. Refresh older open tabs after deploying this version so they send the required state version.

## Add a provider

1. Add the provider identifier and capability types in `shared/protocol.ts`.
2. Register its endpoint and environment variables in `server/providers.ts`. For a distinct API protocol, add request serialization and streaming parsing there.
3. Expose supported capabilities and test authentication failures, cancellation, token streaming, and a structured reply. Update `.env.example` and the provider table.

The browser can choose provider and model. Operators configure the server URLs for custom or local providers. Cloud adapter origins come from configuration in source, and providers never receive credentials belonging to another adapter.

## ChatGPT plan connection

`server/siwc.ts` enables the local provider when the web and API processes are configured for loopback. It persists a stable installation UUID and creates a short-lived listener on `127.0.0.1` for each authorization. `server/siwc-oauth.ts` uses PKCE, single-use state, an OIDC nonce, and OpenAI’s published signing keys. Each issued client registration is retained with its verified account identity. Encrypted profiles are stored per learner in PostgreSQL and a row lock serializes refresh for each active connection. Plan scopes gate model discovery and inference. [Registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) · [Accounts and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)

The connected account’s catalog comes from the public Models API. The ChatGPT plan adapter sends OAuth requests to the public Responses API with `store: false` and `stream: true`, and waits for `response.completed` before committing the turn. Plan requests use the selected connection and surface sign-in or usage errors from that connection. [Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

## Add a learning component

1. Define a bounded schema and extend the shared discriminated union in `shared/protocol.ts`.
2. Update the tutor’s structured reply instructions and validate new server-side state or grading rules.
3. Add a renderer and an inline preview in `src/LearningWorkspace.tsx`. Add stable state keys for any interaction that should resume after a refresh.
4. Add a test that a valid instance renders and malformed payloads are rejected. Include a keyboard interaction where applicable.

Charts, simulations, and concept displays render through application-owned components. Simulation calculations are TypeScript functions with bounded numeric inputs. Generated data never runs as HTML or executable JavaScript.

## Data handling

PostgreSQL stores material metadata, extracted text, and learning data for the signed-in account. A bounded local worker handles PDF, image, and Office file extraction. For image files and selected scanned PDF pages, Tesseract uses bundled English OCR data. Page and slide markers support citations. The selected inference endpoint receives the current message and relevant context for that turn, including extracted excerpts. Research uses the administrator-configured search service. Export account data through Settings before deleting an account or migrating personal content.

## Workspace illustration

The built-in ImageGen tool generated the open-book illustration in [public/study-book.webp](../public/study-book.webp). The brief for the image was an elegant open book with ginkgo and fern rising from its pages, sparse orbital arcs and stars, aubergine engraving lines, lavender washes, and a transparent background for the right side of the Study AI welcome card. The asset contains no text and is decorative.
