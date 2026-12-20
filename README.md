# Codex Chat Timeline

Local-first viewer for Codex CLI session logs (JSONL).

Current default view: `date -> topics` (because one Codex session file often contains multiple sub-topics).

This project runs a local web server that:

- scans `~/.codex/sessions/**/**/*.jsonl`
- exposes a small JSON API
- serves a static web UI for quick review

## Quick Start

Requirements: Node.js 20+.

Run:

```bash
npm install
npm run dev
```

Then open:

`http://127.0.0.1:5179`

The UI includes a Settings panel to configure an OpenAI-compatible gateway.

After setting `OPENAI_*`, use Settings -> Build / Update Index to generate `date -> topics`.

## Topic Indexing (Online)

Sessions are indexed using the OpenAI Responses API (via the Node `openai` SDK).

Indexing can be slow (and costs tokens). The app supports incremental indexing: unchanged session files are skipped.

Build/update topics index:

```bash
npm run build:topics
```

This writes `data/topics.json` (ignored by git).

## Configuration

- `CODEX_SESSIONS_DIR` (default: `~/.codex/sessions`)
- `CODEX_TOPICS_FILE` (default: `./data/topics.json`)
- `HOST` (default: `127.0.0.1`)
- `PORT` (default: `5179`)

OpenAI-compatible gateway (Responses API):

```bash
# Third-party OpenAI-compatible gateway (Responses API)
OPENAI_API_KEY=sk-xxxxxx
OPENAI_BASE_URL=https://www.right.codes/codex
OPENAI_MODEL=gpt-5.2-codex
OPENAI_TIMEOUT_MS=60000

# Optional: multiple keys (comma-separated)
# OPENAI_API_KEYS=sk-aaa,sk-bbb
```

`OPENAI_BASE_URL` should NOT include `/v1` (the server normalizes it if you accidentally include `/v1`).

Example:

```bash
CODEX_SESSIONS_DIR="$HOME/.codex/sessions" PORT=5180 npm run dev
```

## API

- `GET /api/health`
- `GET /api/config`
- `POST /api/config`
- `POST /api/config/test`
- `GET /api/index/status`
- `POST /api/index/build`
- `GET /api/topics?limit=500&q=...&date=YYYY-MM-DD`
- `GET /api/topics/:id`
- `GET /api/sessions?limit=200&order=asc&q=...&date=YYYY-MM-DD` (still available)
- `GET /api/sessions/:id`
- `GET /api/sessions/:id/summary` (currently heuristic; hook for future AI summarization)

## Notes

- Topic segmentation rule (default): start a new topic at each non-harness `user` message.
- Cross-day sessions: topic segments are split into per-day parts so you can browse `date -> topics` accurately.
- The UI intentionally ignores most debug/harness events and focuses on `message` + tool call/output.

---

> **License notice (2026-12-20):** this repository is licensed under the **MIT + NO CLAUDE License (MITNC-1.0)** — see [LICENSE](LICENSE). It supersedes earlier license statements in this README. Third-party components keep their original licenses. Upstream license: https://github.com/the-shop/mitnc
