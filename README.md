# Ai-learning with your own subscription

**Use your own ChatGPT subscription to power your AI study workspace.** Connect an eligible plan on your local install and turn a learning goal into guided lessons, flashcards, quizzes, or a study roadmap. [Connect your ChatGPT plan](#chatgpt-plan-usage)

Study AI uses Next.js, React, and TypeScript, with an Express API and PostgreSQL for accounts and learning data.

![The Study AI workspace](docs/workspace.png)

## Learning modes

| Mode | Use it to |
| --- | --- |
| Adaptive Study | Start with a goal and move through assessment, instruction, practice, and review as your learning progresses. |
| Personal Study | Work through a concept with explanations, examples, and questions. |
| Flashcards | Generate or import a deck, edit cards, rate your recall, and revisit due cards. |
| Plan | Build or edit a roadmap, track milestones, and launch learning activities from them. |
| Quiz | Answer one question at a time, get hints and feedback, and choose continuous practice or a fixed-length quiz with results. |

Projects group conversations, study materials, notes, and topic mastery. The workspace can display flashcards, roadmaps, quizzes, citation lists, concept maps, and adjustable graphs and simulations alongside the conversation.

Start Adaptive Study with a goal such as “Teach me to find the shortest path in an unweighted graph.” The tutor starts with a short check, then adjusts the next step based on your answer and the help you used. You can also ask directly for an explanation.

Use **Quiz options** in the composer to set the difficulty, question type, and length before starting a quiz. When a fixed-length quiz ends, open **View quiz results** for a breakdown of independent answers, assisted answers, partial answers, incorrect answers, and reveals. Quiz results are available when you reopen the final question.

In browsers that support on-device speech recognition, the microphone in the composer adds dictated text to your draft. Your browser may ask to prepare a local language pack or allow microphone access. Review your draft before sending it.

Use the pencil on a learner message or the retry icon on a tutor reply to branch from that point in the conversation. The branch opens with earlier turns and a prompt ready to send. Turn on **Temporary** before sending the first message to keep a session in history without using or updating the shared learning memory. Temporary decks stay out of the workspace revision queue.

In **Revision queue**, open a concept under **Knowledge progress** to see which assessments you answered independently, edit its learning note, or start targeted practice. Two independent answers on different questions, including an application in a new situation, schedule a retention check. Start it under **Due retention checks** when it’s ready. Flashcard ratings schedule recall for individual cards. **Settings → Learning** includes explanation length and a due-only default for flashcard decks.

## Run locally

Use Node.js 22 or newer and PostgreSQL 17.

```sh
createdb study_ai
cp .env.example .env
npm ci
npm run dev
```

Set `DATABASE_URL` in `.env` to match your PostgreSQL connection. For example, `postgresql://localhost:5432/study_ai` uses your local PostgreSQL defaults. The server creates the schema on startup. Open [http://127.0.0.1:5173](http://127.0.0.1:5173) and create an account. Next.js proxies API traffic to Express on port 3000 by default.

For a production build, run `npm run build` followed by `npm start`, then open [http://127.0.0.1:5173](http://127.0.0.1:5173). Set `WEB_PORT` to change the Next.js port and `PORT` to change the API port. If you change the API port, set `STUDY_API_ORIGIN` to its new origin before running the build.

## Connect an AI provider

Open Settings and choose a provider and model. A learner can supply their own API key for the built-in cloud providers. Server-managed keys and endpoints require a registered-account grant on a public installation. When a provider offers free API usage, its terms and model availability apply. [Configure inference access](docs/deployment.md#instance-funded-inference)

| Provider | Instance configuration |
| --- | --- |
| ChatGPT plan | Available by default on native loopback installations. The learner authorizes the connection. |
| OpenAI API | `OPENAI_API_KEY`, `OPENAI_MODEL` |
| Anthropic Claude API | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` |
| Google Gemini API | `GEMINI_API_KEY`, `GEMINI_MODEL` |
| DeepSeek API | `DEEPSEEK_API_KEY`, `DEEPSEEK_MODEL` |
| OpenRouter | `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` |
| Ollama | `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, optional `OLLAMA_API_KEY` |
| LM Studio | `LMSTUDIO_BASE_URL`, `LMSTUDIO_MODEL`, optional `LMSTUDIO_API_KEY` |
| OpenAI-compatible server | `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_MODEL`, optional `OPENAI_COMPATIBLE_API_KEY` |

For Ollama on the same machine, pull a model your machine can run and set the URL and model explicitly. For example:

```sh
ollama pull gemma3:4b
```

```dotenv
OLLAMA_BASE_URL=http://127.0.0.1:11434/v1
OLLAMA_MODEL=gemma3:4b
STUDY_TRUSTED_LOCAL_INFERENCE=true
```

For LM Studio, start its local API server and configure its URL, such as `http://127.0.0.1:1234/v1`, with the installed model ID. Trusted-local mode is for a native loopback installation. When Study AI runs in Docker, grant a registered account access and use a URL that resolves from inside the container. On Docker Desktop, a host service reachable by containers can use `host.docker.internal`. An inference service in the same private Compose network can use its service name.

Personal Study uses guided questions, layered explanations, and checks for understanding. Its references are the product brief and OpenAI’s public Study Mode documentation. Access to the private @Study experience was unavailable. [Using Study Mode in ChatGPT](https://help.openai.com/en/articles/11780217-using-study-mode-in-chatgpt)

### ChatGPT plan usage

Open Study AI at `http://127.0.0.1:5173` and choose **Continue with ChatGPT** on the sign-in page. Study AI links your sign-in automatically. The same authorization connects your plan and selects an eligible ChatGPT model as your default when available. **Allow ChatGPT study requests** starts checked and approves sharing relevant study context with OpenAI when you complete sign-in. Clear the checkbox before continuing to skip granting approval during sign-in.

To keep an existing email-and-password workspace, sign into Study AI with your email and open **Settings → Account & data → Link ChatGPT sign-in**. After linking, both sign-in methods open the same workspace and study history. If ChatGPT already opens a separate workspace with no study content, you can confirm moving its sign-in and closing the empty workspace.

Study AI creates a private `.env.siwc-key` file for local connections. Keep this file so Study AI can decrypt saved connections after a restart. If your installation already uses `SIWC_TOKEN_KEY`, keep that value in `.env`.

Sign-in requires `HOST` and `WEB_HOST` to bind to `127.0.0.1` and `TRUST_PROXY_HOPS=0`. If you set `APP_ORIGIN`, use the loopback URL with the configured `WEB_PORT`. Set `SIWC_ENABLED=false` if you expose the app through a proxy, tunnel, or port forward.

Study context approval is saved per ChatGPT connection. Existing connections ask for approval on their next use. You can pause study requests in **Settings → AI providers**. Requests with **ChatGPT plan** selected draw from the connected plan or eligible credits. Use **Manage usage** to check usage and limits. OpenAI has a separate process for remotely hosted apps. [Local client guide](https://developers.openai.com/siwc/token-sharing-open-source) · [Hosted partner interest form](https://openai.com/form/sign-in-with-chatgpt-interest/)

## Manage decks and roadmaps

In the Study Library, choose a UTF-8 TSV file with one card per line and two tab-separated fields for front and back. A header with `Front` and `Back` is optional. Each import supports up to 24 cards and creates a saved flashcard session.

Open a deck or roadmap and use the pencil in the activity panel to edit its title and entries. Reordering unchanged cards preserves their review schedules. Editing a card resets its schedule. Renaming or reordering an otherwise unchanged milestone preserves completion. Decks can also be exported as TSV.

## Study materials and search

Use **Attach** in a session or **Add files** in the Study Library. Each file can be up to 5 MiB, and Study AI saves up to 240,000 characters of extracted text per file.

| Format | Text extracted |
| --- | --- |
| UTF-8 text, Markdown, CSV, TSV, JSON | File text |
| PDF | Text from the first 80 pages and local English OCR on up to eight pages without extractable text |
| PNG, JPEG, WebP | Local English OCR on images up to 16 megapixels |
| Word (`.docx`) | Main document text |
| PowerPoint (`.pptx`) | Text on the first 80 slides |

References can include PDF page or PowerPoint slide numbers. The tutor receives relevant text excerpts from these uploads. For longer scans, split the file into smaller PDFs.

Set `SEARXNG_URL` to the base URL of a trusted SearXNG instance with JSON search enabled, or set `STUDY_SEARCH_PROVIDER=wikimedia` for keyless Wikipedia article research. Wikipedia defaults to English. Set `STUDY_WIKIMEDIA_LANGUAGE` to select an edition and `STUDY_WIKIMEDIA_CONTACT` to provide a public operator contact in the API User-Agent. Wikipedia results link to their articles and carry Wikipedia's applicable content licenses. [MediaWiki search API](https://www.mediawiki.org/wiki/API:Search) · [Wikimedia User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy)

The configured search service receives a search query when you enable research for a turn. Its URLs are stored as clickable references. Search is disabled until an operator configures a backend.

## Host with Docker Compose

```sh
cp .env.example .env
openssl rand -hex 24
```

Set `POSTGRES_PASSWORD` in `.env` to the generated hexadecimal value, configure any instance-managed providers, then start the stack.

```sh
docker compose up -d --build
docker compose logs -f app
```

The app listens on [http://127.0.0.1:5173](http://127.0.0.1:5173) by default. Set `STUDY_AI_PORT` to change the host port and set `APP_ORIGIN` to the matching browser URL, such as `http://localhost:8181`. PostgreSQL stores its data in the `postgres_data` volume. See the [deployment guide](docs/deployment.md) for TLS, backups, database setup, and a public deployment.

## Development

- Read the [architecture guide](docs/architecture.md) for the learner model, provider adapters, and component protocol.
- See [contributing](CONTRIBUTING.md) for build and test commands.
- Follow the [security reporting guidance](SECURITY.md) when reporting a vulnerability.

Study AI is licensed under the [MIT License](LICENSE). Third-party libraries, fonts, and inference models retain their own licenses and usage terms.
