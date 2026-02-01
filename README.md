# Codex Chat Timeline

Local-first viewer for Codex CLI session logs (JSONL) rendered as a left-to-right horizontal timeline.

This project runs a local web server that:

- scans `~/.codex/sessions/**/**/*.jsonl`
- exposes a small JSON API
- serves a static web UI for quick review

## Quick Start

Requirements: Node.js 20+.

Run:

```bash
npm run dev
```

Then open:

`http://127.0.0.1:5179`

No dependencies are required right now (pure Node + static files).

## Configuration

- `CODEX_SESSIONS_DIR` (default: `~/.codex/sessions`)
- `HOST` (default: `127.0.0.1`)
- `PORT` (default: `5179`)

Example:

```bash
CODEX_SESSIONS_DIR="$HOME/.codex/sessions" PORT=5180 npm run dev
```

## API

- `GET /api/health`
- `GET /api/sessions?limit=200&order=asc&q=...&date=YYYY-MM-DD`
- `GET /api/sessions/:id`
- `GET /api/sessions/:id/summary` (currently heuristic; hook for future AI summarization)

## Notes

- The UI intentionally ignores most debug/harness events and focuses on `message` + tool call/output.
- Some sessions may not have a meaningful first user message; those cards fall back to the filename.
