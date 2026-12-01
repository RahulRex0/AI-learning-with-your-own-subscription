# Provider output and completion

Study AI separates a provider's successful terminal signal from the tutor's response contract. The adapters return completed text and measured usage when the provider supplies it. The tutor validates the full response against the operation's Zod contract before saving a reply or learning data. Streaming preview can show the text field while it is arriving.

| Provider and route | Requested JSON mode | Successful completion |
| --- | --- | --- |
| OpenAI API Chat Completions | Strict JSON Schema for supported model families. JSON-object mode for selected older models. Prompt-guided JSON for unlisted models. | `finish_reason: "stop"` followed by `[DONE]`. |
| Claude API Messages | `output_config.format` with JSON Schema for supported Claude models. Prompt-guided JSON for unlisted models. | `message_delta` with `stop_reason: "end_turn"` or `"stop_sequence"`, followed by `message_stop`. |
| Gemini API OpenAI compatibility | JSON Schema for supported model families. Prompt-guided JSON for unlisted models. | Successful Chat Completions finish reason, followed by `[DONE]` or clean end of the body. |
| DeepSeek Chat Completions | JSON-object mode for known supported DeepSeek models. Prompt-guided JSON for unlisted models. | `finish_reason: "stop"` followed by `[DONE]`. |
| OpenRouter Chat Completions | Prompt-guided JSON. The selected route can serve models with different native capabilities. | `finish_reason: "stop"` followed by `[DONE]`. A repeated finish reason on the usage frame is accepted. |
| Ollama local Chat Completions | JSON Schema on the Ollama compatibility endpoint for local models. | `finish_reason: "stop"` followed by `[DONE]`. |
| LM Studio Chat Completions | Prompt-guided JSON by default. Enable `LMSTUDIO_STRUCTURED_OUTPUTS=true` for the model named in `LMSTUDIO_MODEL` after confirming that model and runtime support grammar output. | Successful Chat Completions finish reason, followed by `[DONE]` or clean end of the body. |
| Operator-configured OpenAI-compatible Chat Completions | Prompt-guided JSON. | Successful Chat Completions finish reason, followed by `[DONE]` or clean end of the body. |
| ChatGPT plan Responses | Prompt-guided JSON through the selected OAuth connection. The plan model list does not advertise JSON Schema support. | `response.completed` with assistant text. |

A complete non-streamed JSON body on Messages or Chat Completions must carry the same successful stop reason. An endpoint that sends text followed by EOF or a bare `[DONE]` without reporting successful generation is treated as incomplete. ChatGPT plan usage always requests and requires the Responses event stream. It reserves room for output when assembling context. The plan preview controls the upstream output limit and rejects the API-key Responses `max_output_tokens` request field.

Cloud schema payloads use a restricted grammar shape derived from the Zod contract. The validator retains application-level bounds, semantic constraints, and format checks. Strict Chat Completions payloads express optional fields as required fields with a nullable value. The adapter removes these placeholders from the corresponding optional fields for runtime validation.

Output limits, filtering, refusals, cancellation, and interrupted connections have distinct error categories. The Plan adapter can retry a disconnected stream once before it receives any tutor text. Other adapters leave retry decisions to the caller. Adapters never switch providers. Token usage is reported only from valid counters in the provider reply, with totals derived from provider-supplied input and output counts when both exist.

Provider documentation for these routes

- [OpenAI Chat Completions API](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) and [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=chat)
- [Claude streaming](https://platform.claude.com/docs/en/build-with-claude/streaming) and [Claude structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)
- [Gemini OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai)
- [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)
- [OpenRouter streaming](https://openrouter.ai/docs/api_reference/streaming)
- [Ollama OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility) and [Ollama's compatibility stream implementation](https://github.com/ollama/ollama/blob/main/middleware/openai.go)
- [LM Studio structured output](https://lmstudio.ai/docs/developer/openai-compat/structured-output)
- [Sign in with ChatGPT inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) and [ChatGPT plan preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations#responses-api-requirements)
