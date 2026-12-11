# Study AI

Study AI is a self-hosted study workspace that turns a learning goal or your own materials into guided lessons, flashcards, quizzes, and study plans. On a native local install, you can power it with an eligible ChatGPT plan. You can also use an API key or run a model through Ollama, LM Studio, or another OpenAI-compatible endpoint.

[Run locally](#run-locally) · [Connect a ChatGPT plan](#chatgpt-plan-usage) · [Run with Docker Compose](#run-with-docker-compose)

![The Study AI workspace](docs/workspace.png)

## How you can study

| Mode | What you can do |
| --- | --- |
| **Adaptive Study** | Start with a goal, learn through worked examples, and practice applying what you learned. The tutor adjusts the next step based on your answers and the help you used. |
| **Personal Study** | Ask a focused question and work through an explanation, example, or guided discussion. |
| **Flashcards** | Generate a deck from a topic or your materials, or import one as TSV. Edit cards, rate your recall, and review them when they’re due. |
| **Plan** | Build a roadmap around your goal, pace, and starting point. Edit milestones, mark them complete, and launch study activities from them. |
| **Quiz** | Practice one question at a time with hints and feedback. Use **Quiz options** to set the difficulty, question type, and length. After a fixed-length quiz, choose **View quiz results** to see the saved breakdown. |

Try **Adaptive Study** with “Teach me binary search from scratch.” A broad goal starts with a short roadmap and a worked example. When you’re ready, choose **Try one question**. As you practice, Study AI records whether you answered independently or used help. Two independent passes on different questions, including one that applies the concept in a new situation, schedule a retention check in the **Revision queue**.

Use projects to keep conversations, materials, notes, and learning progress together. Open a deck, roadmap, concept map, or interactive graph beside the conversation. Edit a learner message or retry a tutor reply to branch from an earlier turn. Turn on **Temporary** before sending the first message to save the session in history while keeping it out of shared learning memory and its cards out of the revision queue.

## Run locally

Install Node.js 22 or newer and start PostgreSQL 17. Create a database with a PostgreSQL role that can create tables in it.

```sh
git clone https://github.com/RahulRex0/AI-learning-with-your-own-subscription.git
cd AI-learning-with-your-own-subscription
createdb study_ai
cp .env.example .env
```

In `.env`, point `DATABASE_URL` at your PostgreSQL role and database. The example uses `postgresql://localhost:5432/study_ai`. Add your database username and password if your PostgreSQL setup requires them.

```sh
npm ci
npm run dev
```

Open <http://127.0.0.1:5173>. The API creates the database schema on startup. Choose **Continue with ChatGPT** or create an email-and-password account and configure an AI provider in **Settings → AI providers**.

For a production build on the same machine, run `npm run build` and then `npm start`. Next.js serves the UI on port `5173` and proxies `/api` to Express on port `3000` by default. If you change `PORT`, set `STUDY_API_ORIGIN` to the matching API origin before building. Use `WEB_PORT` to change the web port.

## Connect an AI provider

| Option | Setup |
| --- | --- |
| **ChatGPT plan** | Authorize an eligible plan from a native local install. See [ChatGPT plan usage](#chatgpt-plan-usage). |
| **Cloud APIs** | Use your own API key for OpenAI, Anthropic Claude, Google Gemini, DeepSeek, or OpenRouter in **Settings → AI providers**. The key stays in the current tab and must be re-entered after a reload. Usage follows your provider’s billing and limits. |
| **Ollama, LM Studio, or an OpenAI-compatible endpoint** | Configure the endpoint URL and model in `.env`, then select it in Settings. Docker needs an endpoint reachable from inside the app container. |

For Ollama on the same machine, pull a model such as `gemma3:4b`, set `OLLAMA_BASE_URL=http://127.0.0.1:11434/v1` and `OLLAMA_MODEL=gemma3:4b`, and enable `STUDY_TRUSTED_LOCAL_INFERENCE=true` on your native loopback install. Docker and public installations use account grants for server-managed keys and endpoints. See [`.env.example`](.env.example) for provider variables and [the deployment guide](docs/deployment.md#instance-funded-inference) for grants and usage limits.

### ChatGPT plan usage

Run Study AI directly on the machine where you’re using your browser. Keep `HOST` and `WEB_HOST` set to `127.0.0.1` and `TRUST_PROXY_HOPS=0`. If you set `APP_ORIGIN`, match the exact `http://127.0.0.1` URL and web port. For Docker or public hosting, use an API key or a configured inference endpoint. Set `SIWC_ENABLED=false` if you expose a native installation through a proxy, tunnel, or port forward.

Choose **Continue with ChatGPT** at sign-in. To keep an existing email-and-password workspace, sign in first and choose **Settings → Account & data → Link ChatGPT sign-in**.

**Allow ChatGPT study requests** is checked by default during sign-in. Clear it to skip approving the sharing of relevant study context with OpenAI. You can change approval in **Settings → AI providers**. Eligible requests use your connected plan or credits. Keep the generated `.env.siwc-key` file or your existing `SIWC_TOKEN_KEY` so saved connections can be decrypted after a restart. [Manage ChatGPT usage](https://chatgpt.com/settings/usage) · [OpenAI’s local client guide](https://developers.openai.com/siwc/token-sharing-open-source)

## Study with your own materials

Use **Attach** in the composer or **Add files** in the Study Library. Choose **Materials only** to ground the tutor’s reply in your study materials. Study AI supports PDFs, PNG/JPEG/WebP images, Word (`.docx`), PowerPoint (`.pptx`), and text formats including Markdown, CSV, TSV, and JSON. Each file can be up to 5 MiB. Images and selected scanned PDF pages use local English OCR. Citations can point to PDF pages and PowerPoint slides.

The Study Library also holds Markdown notes, decks, and roadmaps. Import up to 24 cards per UTF-8 TSV file with two tab-separated fields per line, front and back. Decks can also be exported as TSV. The **Revision queue** brings together due cards and retention checks. Under **Knowledge progress**, you can inspect the evidence for a concept, edit its note, or start targeted practice.

PostgreSQL stores workspace data and extracted text. You can export your workspace from **Settings → Account & data**. The selected AI provider receives the prompt and relevant study context, which can include excerpts from uploads. If you configure SearXNG or Wikipedia search, enabling **Web search** sends a query to that service for the turn. See [data handling](docs/architecture.md#data-handling) and [`.env.example`](.env.example).

## Run with Docker Compose

For a fresh setup, copy `.env.example` to `.env` and generate a PostgreSQL password.

```sh
cp .env.example .env
openssl rand -hex 24
```

Set `POSTGRES_PASSWORD` in `.env` to the generated value, then start the app and PostgreSQL.

```sh
docker compose up -d --build
```

Open <http://127.0.0.1:5173>. Compose binds the web port to loopback and keeps database data in the `postgres_data` volume. To change the host port, set `STUDY_AI_PORT` and set `APP_ORIGIN` to the browser URL you’ll use. For HTTPS, backups, and provider configuration on hosted instances, see the [deployment guide](docs/deployment.md).

## Development

Study AI uses Next.js, React, and TypeScript for the workspace, with an Express API and PostgreSQL. The shared Zod protocol validates tutor output before the app saves learning activities.

- [Contributing](CONTRIBUTING.md) covers type checks, unit tests, and PostgreSQL-backed browser tests.
- [Architecture](docs/architecture.md) explains the learner model, provider adapters, and study data flow.
- [Tutor quality](docs/tutor-quality.md) and [provider output](docs/provider-output.md) document evaluation fixtures and model compatibility.
- [Security policy](SECURITY.md) explains how to report a vulnerability.

Study AI is released under the [MIT License](LICENSE).
