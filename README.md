<div align="center">

# Code Monster

**A code reviewer monster: TS + Rust + Playwright + verified auto-fix. BYOK, OpenAI-compatible.**

[![Version](https://img.shields.io/github/package-json/v/sieralabs/code-monster?color=blue&label=version)](https://github.com/sieralabs/code-monster)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Last Commit](https://img.shields.io/github/last-commit/sieralabs/code-monster?color=orange&label=live)](https://github.com/sieralabs/code-monster/commits/main)

</div>

## About

Code Monster is a code-review agent built on a fork of
[Shippie](https://github.com/mattzcarey/code-review-gpt) (formerly Code Review GPT). It keeps the
proven review core — diff parsing, file filtering, and the review workflow skeleton — and rewires
everything else around a single principle: **bring your own key, any OpenAI-compatible endpoint**.

The project is currently at the **foundation stage**: the base review core and the BYOK model
router are in place, and the remaining modules (specialist reviewers, judge, verified auto-fix,
and Playwright/Rust runtime checks) are being built on top of it.

## Model routing (BYOK)

There is no bundled provider and no vendor lock-in. One OpenAI-compatible client routes three
model roles, all configurable through environment variables (`src/monster/config.ts`):

| Role       | Env var                 | Default            |
| ---------- | ----------------------- | ------------------ |
| Base URL   | `MONSTER_BASE_URL`      | DeepSeek API `/v1` |
| API key    | `MONSTER_API_KEY`       | — (required)       |
| Fast       | `MONSTER_MODEL_FAST`    | `deepseek-chat`    |
| Reasoning  | `MONSTER_MODEL_REASONING` | `deepseek-reasoner` |
| Vision     | `MONSTER_MODEL_VISION`  | `deepseek-flash`   |

Any endpoint that speaks the OpenAI chat-completions API (DeepSeek, OpenRouter, OpenAI, vLLM,
Ollama, LM Studio, …) works by setting `MONSTER_BASE_URL` and `MONSTER_API_KEY`.

## REST API

Run Code Monster as a service and any agent can request reviews over HTTP with an API key —
no install, no own model key. See [docs/API.md](docs/API.md) for endpoints, auth, examples,
and deployment.

## Review thresholds

Behavior is driven by a small, explicit config:

- `minSeverityToReport: 7` — only report findings at or above this severity
- `minSeverityToAutoFix: 8` — only auto-fix findings at or above this severity
- `maxFixRetries: 2` — retry budget for fix attempts
- `devServerPort: 3099` — port for local runtime checks

## Development

```bash
npm install
npm run check:types   # type-check (tsc --noEmit)
npm run check        # lint + format check
npm test             # vitest
npm run build        # build
```

Requires Node >= 22.19.

## Project structure

```
src/
  monster/       # Code Monster core (foundation: config.ts — BYOK model router + thresholds)
  review/       # Review core inherited from the base: diff parser, file filter, prompts
  agents/        # Reviewer agent skeleton
  workflows/     # One-shot review workflow
  github/        # Review reporting (inline comments + summary)
src/monster/config.ts   # single entry point other modules build on
```

## Credits

Based on [Shippie / Code Review GPT](https://github.com/mattzcarey/code-review-gpt) by
Matt Carey, MIT licensed.

## License

[MIT](LICENSE)
