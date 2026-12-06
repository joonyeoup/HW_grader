# HW Grader

HW Grader proposes rubric selections for handwritten STEM homework and multi-page reports inside Gradescope. You choose the vision model and review each proposal before the extension applies it.

## Chrome extension setup

1. Clone this repository or unpack `hw-grader-extension.zip`.
2. Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked**, and choose `chrome-extension/`.
3. Open the extension settings and select **Cloud API** or **Local / Self-hosted**.
4. Enter your model and server details, then select **Test connection and vision**. The test sends a built-in synthetic handwriting image. Cloud tests may incur provider charges.
5. Optionally paste a rubric or upload reference answer-key pages as PNG or JPEG. Save, then refresh your Gradescope grading tab.

### Cloud API

Choose OpenAI, Gemini, or Claude and enter your own provider key. To use hosted Qwen or a similar service, choose **OpenAI-compatible**, enter the provider's HTTPS base URL (including its API version path, before `/chat/completions`), its exact vision model ID, and its API key. Allow Chrome access to the server when prompted. Your provider handles inference and may charge per request or token. Your machine needs no inference GPU.

### Local / Self-hosted

| Server | Example base URL | Model |
| --- | --- | --- |
| Ollama | `http://localhost:11434` | A locally installed vision model such as `qwen2.5vl:3b` |
| vLLM or compatible server | `http://localhost:8000/v1` | The exact name advertised by the server |

For Ollama, install the model with `ollama pull qwen2.5vl:3b`. Run Ollama with cloud features disabled. If requests from Chrome return HTTP 403, copy the extension ID from `chrome://extensions` and start Ollama with that extension origin allowed:

```bash
OLLAMA_NO_CLOUD=1 OLLAMA_ORIGINS=chrome-extension://YOUR_EXTENSION_ID ollama serve
```

Stop any existing Ollama server before starting it with new settings. For an existing app or service, use its platform-specific environment settings and restart it. [Ollama configuration](https://docs.ollama.com/faq)

For a remote GPU server, bind the inference server on the GPU host to loopback and forward its port over SSH. For example:

```bash
ssh -N -L 8000:127.0.0.1:8000 user@gpu-host
```

Use `http://127.0.0.1:8000/v1` in the extension and enter an API key only if your server requires one. On a cluster, follow its SSH forwarding rules and use the correct compute-node route. Configure the server to accept the number of images you send, including answer-key pages. [vLLM multimodal serving](https://docs.vllm.ai/en/latest/features/multimodal_inputs/)

Local inference has no provider API charge when you run the model yourself. Compute, electricity, or remote GPU access may still cost money. Smaller quantized models are easier to fit on a laptop. Larger models and long multi-image submissions require more memory, particularly for the vision encoder and context. CPU runs can be slow. Measure agreement and failure rates on representative work before choosing a model for complex grading.

## Review workflow

1. Open a Gradescope question and click **AI Grade All**.
2. Inspect the proposed rubric items, reasoning, and any student-facing comment.
3. Choose **Approve and apply**, **Skip submission**, or **Stop**. Each approval applies to the current submission only.
4. Flagged results require manual review. Invalid model output and failed page captures stop the grading run before applying a grade for that submission. A capture failure does not become a missing-submission deduction.

If a model fails the connection test, check that it accepts images and returns JSON, the model is installed or served under the exact name, and the target port is reachable. If an Ollama request takes too long, warm the model before using the extension or use a smaller model. If a multi-page request fails, check the server's context and image limits. The connection test uses one image and does not check grading accuracy.

## Where data goes

| Data | Destination |
| --- | --- |
| Submission images, question and rubric text, reference images | Exactly the selected inference endpoint. Gradescope or its image host supplies the source pages. |
| API keys and grading settings | Local Chrome extension storage for the current profile. A request sends only the selected provider's key. Existing synced keys and settings migrate to local storage on upgrade. |
| Grading response | Shown in the Gradescope tab. Approved selections and comments are entered into Gradescope. |

Local mode accepts loopback addresses and does not fall back to cloud services or follow inference redirects. With SSH forwarding, the remote server processes the data. Verify that a self-hosted server or proxy does not forward content to another service. Chrome's local extension storage is not a dedicated secrets vault. The extension does not log keys, student work, or model responses. Use approved infrastructure for real student records and synthetic work for demonstrations and testing.

## Compare models on fictional handwriting

The evaluation uses the same prompts, adapters, and validation as the extension. It reports exact rubric agreement, mean absolute score error, request latency, estimated token charges, and how many cases required review or failed. Agreement and error use scored cases, so check coverage alongside both. The bundled three arithmetic samples are a smoke test, not an accuracy benchmark.

Create `model-configs.json`:

```json
[
  {"provider": "ollama", "model": "qwen2.5vl:3b"},
  {"provider": "openai", "model": "gpt-4o-mini", "apiKeyEnv": "OPENAI_API_KEY"}
]
```

Run with Node.js 22+ and a key set in the environment, or use your existing local `.env`:

```bash
node --env-file=.env scripts/evaluate-models.mjs model-configs.json
```

Run the deterministic provider and grading checks with `node --test scripts/inference.test.mjs`.

Optionally supply `inputUsdPerMillion` and `outputUsdPerMillion` for each provider using its current token rates. Missing cloud rates or token counts are reported as unknown. A local estimate of zero refers only to provider token charges.

## Python and hosted backend

The Python batch grader (`test_grader.py` and `enhanced_math_grader.py`) and Gradescope CSV workflow (`gradescope_integration.py`) remain available. They use the existing OpenAI integration. Set up a virtual environment with `requirements.txt` and provide `OPENAI_API_KEY` through a local `.env`. Review batch output before importing grades.

The separate hosted-server deployment and server-side extension are documented in [README_SERVERSIDE.md](README_SERVERSIDE.md). The provider settings and approval workflow described above apply to `chrome-extension/`.
