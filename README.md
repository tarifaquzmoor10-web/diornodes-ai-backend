# DiorBot AI Agent Backend

Autonomous AI coding agent backend for DiorNodes. Powered by NVIDIA API with streaming WebSocket support.

## Features

- **Streaming AI Responses** - Real-time token-by-token streaming via WebSocket
- **Tool Execution** - File read/write/edit, terminal commands, git operations
- **Session Management** - Chat history persists across messages
- **Rate Limiting** - Built-in request throttling
- **API Key Authentication** - Optional backend API key protection
- **CORS Configuration** - Configurable allowed origins

## Quick Start

### Local Development

```bash
npm install
cp .env.example .env
# Edit .env with your NVIDIA API key
npm run dev
```

### Docker

```bash
cp .env.example .env
# Edit .env with your NVIDIA API key
docker compose up -d
```

### PM2 (Production)

```bash
npm install
npm run build
cp .env.example .env
# Edit .env with your NVIDIA API key
pm2 start ecosystem.config.cjs
```

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `NVIDIA_API_KEY` | Yes | - | Your NVIDIA API key |
| `AI_MODEL` | No | `zhipuai/glm-5.2` | AI model to use |
| `PORT` | No | `3001` | Server port |
| `PROJECT_ROOT` | No | `cwd` | Root directory for file operations |
| `BACKEND_API_KEY` | No | - | API key for backend authentication |
| `ALLOWED_ORIGINS` | No | `*` | Comma-separated CORS origins |
| `RATE_LIMIT_MAX` | No | `30` | Max requests per minute per IP |

## API Endpoints

### Health Check
```
GET /api/health
```

### Settings
```
GET /api/settings
POST /api/settings/model { "model": "zhipuai/glm-5.2" }
POST /api/settings/nvidia-key { "apiKey": "nvapi-..." }
```

### Chat (HTTP fallback)
```
POST /api/ai/chat { "content": "message", "history": [] }
```

### WebSocket
Connect to `ws://localhost:3001` for real-time streaming.

**Messages:**
- Send: `{ "type": "chat", "content": "message", "sessionId": "optional" }`
- Receive: `{ "type": "ai_response_chunk", "content": "token" }`
- Receive: `{ "type": "ai_response", "content": "full response" }`

## Available AI Tools

The AI agent can execute these tools:
- `read_file`, `write_file`, `edit_file`, `create_file`, `delete_file`, `rename_file`
- `search_code` - Full-text search across project
- `run_command` - Execute terminal commands
- `git_status`, `git_diff`, `git_commit`, `git_push`, `git_branch`
- `build`, `deploy`

## Railway Deployment

See [Railway section](#railway-deployment) below.

## License

MIT
