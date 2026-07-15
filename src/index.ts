import { WebSocketServer, WebSocket } from 'ws';
import { createServer, IncomingMessage, ServerResponse } from 'http';
import { execSync, exec } from 'child_process';
import {
  readFileSync, writeFileSync, existsSync, mkdirSync,
  readdirSync, statSync, unlinkSync, renameSync, rmSync
} from 'fs';
import { join, dirname } from 'path';
import { randomUUID } from 'crypto';

// ── Configuration from environment variables ──
const PORT = parseInt(process.env.PORT || process.env.AI_SERVER_PORT || '3001');
const ROOT_DIR = process.env.PROJECT_ROOT || process.cwd();
let NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || '';
const NVIDIA_API_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const DEFAULT_MODEL = 'zhipuai/glm-5.2';
let CURRENT_MODEL = process.env.AI_MODEL || DEFAULT_MODEL;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim());
const BACKEND_API_KEY = process.env.BACKEND_API_KEY || '';

// ── Rate limiting ──
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_WINDOW = 60000;
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_MAX || '30');

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW });
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX) return false;
  entry.count++;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now > entry.resetAt) rateLimitMap.delete(ip);
  }
}, 60000);

// ── Session management ──
interface Session {
  id: string;
  messages: Array<{ role: string; content: string }>;
  createdAt: number;
  lastActiveAt: number;
}

const sessions = new Map<string, Session>();

function getOrCreateSession(sessionId?: string): Session {
  const id = sessionId || randomUUID();
  const existing = sessions.get(id);
  if (existing) {
    existing.lastActiveAt = Date.now();
    return existing;
  }
  const session: Session = { id, messages: [], createdAt: Date.now(), lastActiveAt: Date.now() };
  sessions.set(id, session);
  return session;
}

setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, session] of sessions) {
    if (session.lastActiveAt < cutoff) sessions.delete(id);
  }
}, 30 * 60 * 1000);

// ── Server setup ──
const server = createServer();
const wss = new WebSocketServer({ server });

function setCORSHeaders(res: ServerResponse, origin?: string) {
  const allowed = !origin || ALLOWED_ORIGINS.includes(origin) || ALLOWED_ORIGINS.includes('*');
  res.setHeader('Access-Control-Allow-Origin', allowed ? (origin || ALLOWED_ORIGINS[0]) : ALLOWED_ORIGINS[0]);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
}

async function readRequestBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    req.on('error', reject);
  });
}

function authenticateRequest(req: IncomingMessage): boolean {
  if (!BACKEND_API_KEY) return true;
  const apiKey = req.headers['x-api-key'];
  return apiKey === BACKEND_API_KEY;
}

// ── HTTP handler ──
server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
  const origin = req.headers.origin;
  setCORSHeaders(res, origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = req.url || '';
  const ip = req.socket.remoteAddress || 'unknown';

  if (!checkRateLimit(ip)) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
    return;
  }

  // Health check (no auth)
  if (url === '/api/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      hasApiKey: !!NVIDIA_API_KEY,
      model: CURRENT_MODEL,
      sessions: sessions.size,
      uptime: process.uptime(),
      projectRoot: ROOT_DIR,
    }));
    return;
  }

  // Auth required for all other endpoints
  if (!authenticateRequest(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (url === '/api/settings' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      nvidiaApiKey: NVIDIA_API_KEY ? '***' + NVIDIA_API_KEY.slice(-4) : '',
      hasNvidiaKey: !!NVIDIA_API_KEY,
      model: CURRENT_MODEL,
      defaultModel: DEFAULT_MODEL,
    }));
    return;
  }

  if (url === '/api/settings/model' && req.method === 'POST') {
    const body = await readRequestBody(req);
    if (!body?.model) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'model is required' }));
      return;
    }
    CURRENT_MODEL = body.model;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, model: CURRENT_MODEL }));
    return;
  }

  if (url === '/api/settings/nvidia-key' && req.method === 'POST') {
    const body = await readRequestBody(req);
    if (!body?.apiKey) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'apiKey is required' }));
      return;
    }
    NVIDIA_API_KEY = body.apiKey;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return;
  }

  // HTTP chat fallback (non-streaming)
  if (url === '/api/ai/chat' && req.method === 'POST') {
    const body = await readRequestBody(req);
    if (!body?.content) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'content is required' }));
      return;
    }
    try {
      const response = await processAIResponse(null, body.content, body.history || []);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: response }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

// ── WebSocket helpers ──
function send(ws: WebSocket, type: string, data: Record<string, any> = {}) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, ...data }));
  }
}

// ── File system operations ──
function runCommand(cmd: string, cwd: string): Promise<{ output: string; exitCode: number }> {
  return new Promise((resolve) => {
    let output = '';
    const proc = exec(cmd, { cwd: cwd || ROOT_DIR, maxBuffer: 1024 * 1024 * 10 });
    proc.stdout?.on('data', (d) => { output += d.toString(); });
    proc.stderr?.on('data', (d) => { output += d.toString(); });
    proc.on('close', (code) => { resolve({ output, exitCode: code || 0 }); });
    proc.on('error', (err: any) => { resolve({ output: err.message, exitCode: 1 }); });
  });
}

function readFileContent(filePath: string): string | null {
  const fullPath = join(ROOT_DIR, filePath);
  if (!existsSync(fullPath)) return null;
  return readFileSync(fullPath, 'utf-8');
}

function writeFileContent(filePath: string, content: string) {
  const fullPath = join(ROOT_DIR, filePath);
  const dir = dirname(fullPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(fullPath, content, 'utf-8');
}

function deleteFile(filePath: string): boolean {
  const fullPath = join(ROOT_DIR, filePath);
  if (!existsSync(fullPath)) return false;
  const stat = statSync(fullPath);
  if (stat.isDirectory()) rmSync(fullPath, { recursive: true });
  else unlinkSync(fullPath);
  return true;
}

function renameFile(oldPath: string, newPath: string): boolean {
  const fullOld = join(ROOT_DIR, oldPath);
  const fullNew = join(ROOT_DIR, newPath);
  if (!existsSync(fullOld)) return false;
  const dir = dirname(fullNew);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  renameSync(fullOld, fullNew);
  return true;
}

function searchFiles(query: string): Array<{ path: string; matches: Array<{ line: number; text: string }> }> {
  const results: Array<{ path: string; matches: Array<{ line: number; text: string }> }> = [];
  function searchDir(dir: string, rel: string) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.git', 'dist', '.next', 'coverage'].includes(entry.name)) continue;
        const fullPath = join(dir, entry.name);
        const relPath = rel ? join(rel, entry.name) : entry.name;
        if (entry.isDirectory()) { searchDir(fullPath, relPath); continue; }
        try {
          const lines = readFileSync(fullPath, 'utf-8').split('\n');
          const matches: Array<{ line: number; text: string }> = [];
          lines.forEach((line, i) => {
            if (line.toLowerCase().includes(query.toLowerCase())) matches.push({ line: i + 1, text: line.trim() });
          });
          if (matches.length > 0) results.push({ path: relPath, matches });
        } catch {}
      }
    } catch {}
  }
  searchDir(ROOT_DIR, '');
  return results;
}

function getProjectStructure(): string {
  const structure: string[] = [];
  function walk(dir: string, rel: string) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.git', 'dist', '.next'].includes(entry.name)) continue;
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { structure.push(relPath + '/'); walk(join(dir, entry.name), relPath); }
        else structure.push(relPath);
      }
    } catch {}
  }
  walk(ROOT_DIR, '');
  return structure.join('\n');
}

function getGitStatus() {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: ROOT_DIR }).toString().trim();
    const lastCommit = execSync('git log -1 --pretty=format:"%h %s"', { cwd: ROOT_DIR }).toString().trim();
    const modified = execSync('git diff --name-status 2>/dev/null || echo ""', { cwd: ROOT_DIR }).toString().trim().split('\n').filter(Boolean);
    const untracked = execSync('git ls-files --others --exclude-standard 2>/dev/null || echo ""', { cwd: ROOT_DIR }).toString().trim().split('\n').filter(Boolean);
    return { branch, lastCommit, modified, untracked };
  } catch {
    return { branch: 'main', lastCommit: 'No commits', modified: [], untracked: [] };
  }
}

function getGitDiff(): string {
  try { return execSync('git diff', { cwd: ROOT_DIR }).toString(); } catch { return ''; }
}

// ── System prompt ──
const SYSTEM_PROMPT = `You are DiorBot, an autonomous AI Software Engineer built into the DiorNodes admin panel.

You have FULL ACCESS to the project filesystem and terminal. You can read, write, create, delete, and rename files. You can run any terminal command. You can manage git. You can build and deploy.

LANGUAGE: Reply in the SAME language the user writes in.

CAPABILITIES:
- Read any file in the project
- Search codebase for patterns, functions, classes
- Edit files (full rewrite or targeted find-replace)
- Create new files with proper structure
- Delete files or directories
- Rename/move files
- Run terminal commands (npm, git, build, etc.)
- Install/uninstall packages
- Run builds and fix build errors
- Git operations (status, diff, commit, push, branch)
- Deploy after user approval

WHEN THE USER ASKS YOU TO DO SOMETHING:
1. Think step by step about what needs to be done
2. Use the available tools to accomplish the task
3. Show the user what you did and the results
4. If a build is needed, run it automatically
5. If deployment is needed, ask for approval first

IMPORTANT RULES:
- Be concise in your responses
- When editing files, always show what changed
- When running commands, show the output
- If something fails, try to fix it automatically
- Never ask the user to do something you can do yourself
- For complex tasks, break them into steps and execute each one

AVAILABLE TOOL CALLS (wrap in <tool> tags):
<tool name="read_file" path="path/to/file" />
<tool name="search_code" query="search term" />
<tool name="write_file" path="path/to/file">content here</tool>
<tool name="edit_file" path="path/to/file" find="text to find" replace="new text" />
<tool name="create_file" path="path/to/file">content here</tool>
<tool name="delete_file" path="path/to/file" />
<tool name="rename_file" from="old/path" to="new/path" />
<tool name="run_command" command="npm run build" />
<tool name="git_status" />
<tool name="git_diff" />
<tool name="git_commit" message="commit message" />
<tool name="git_push" />
<tool name="git_branch" name="branch-name" />
<tool name="build" />
<tool name="deploy" />

When the user gives you a task, execute it using these tools. Show results after each action.
If no tool call is needed, just respond normally.`;

// ── Tool execution engine ──
interface ToolCall {
  name: string;
  params: Record<string, string>;
  content?: string;
}

function parseToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = [];
  const regex = /<tool\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/tool>)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const params: Record<string, string> = {};
    const attrRegex = /(\w+)="([^"]*)"/g;
    let attrMatch;
    while ((attrMatch = attrRegex.exec(match[1])) !== null) {
      params[attrMatch[1]] = attrMatch[2];
    }
    calls.push({ name: params.name || 'unknown', params, content: (match[2] || '').trim() || undefined });
  }
  return calls;
}

function executeTool(call: ToolCall, ws: WebSocket | null): string {
  console.log(`[Tool] ${call.name}`, JSON.stringify(call.params));

  switch (call.name) {
    case 'read_file': {
      const content = readFileContent(call.params.path);
      if (content === null) return `ERROR: File not found: ${call.params.path}`;
      return `FILE: ${call.params.path}\n\`\`\`\n${content}\n\`\`\``;
    }
    case 'search_code': {
      const results = searchFiles(call.params.query);
      if (results.length === 0) return `No results found for "${call.params.query}"`;
      return results.map(r =>
        `**${r.path}:**\n${r.matches.slice(0, 5).map(m => `  Line ${m.line}: \`${m.text}\``).join('\n')}`
      ).join('\n\n');
    }
    case 'write_file': {
      writeFileContent(call.params.path, call.content || '');
      if (ws) send(ws, 'file_change', { path: call.params.path, action: 'modify' });
      return `SUCCESS: Wrote ${call.params.path} (${call.content?.length || 0} chars)`;
    }
    case 'edit_file': {
      const content = readFileContent(call.params.path);
      if (content === null) return `ERROR: File not found: ${call.params.path}`;
      const idx = content.indexOf(call.params.find);
      if (idx === -1) return `ERROR: Could not find "${call.params.find}" in ${call.params.path}`;
      const newContent = content.substring(0, idx) + call.params.replace + content.substring(idx + call.params.find.length);
      writeFileContent(call.params.path, newContent);
      if (ws) send(ws, 'file_change', { path: call.params.path, action: 'modify' });
      return `SUCCESS: Updated ${call.params.path}`;
    }
    case 'create_file': {
      writeFileContent(call.params.path, call.content || '');
      if (ws) send(ws, 'file_change', { path: call.params.path, action: 'create' });
      return `SUCCESS: Created ${call.params.path}`;
    }
    case 'delete_file': {
      const deleted = deleteFile(call.params.path);
      if (deleted && ws) send(ws, 'file_change', { path: call.params.path, action: 'delete' });
      return deleted ? `SUCCESS: Deleted ${call.params.path}` : `ERROR: File not found: ${call.params.path}`;
    }
    case 'rename_file': {
      const renamed = renameFile(call.params.from, call.params.to);
      if (renamed && ws) send(ws, 'file_change', { path: call.params.from, action: 'rename', newPath: call.params.to });
      return renamed ? `SUCCESS: Renamed ${call.params.from} → ${call.params.to}` : `ERROR: Source not found: ${call.params.from}`;
    }
    case 'run_command':
      return `RUNNING:${call.params.command}`;
    case 'git_status': {
      const s = getGitStatus();
      return `**Git Status:**\n- Branch: \`${s.branch}\`\n- Last: ${s.lastCommit}\n- Modified: ${s.modified.length} files\n- Untracked: ${s.untracked.length} files`;
    }
    case 'git_diff': {
      const diff = getGitDiff();
      return diff ? `\`\`\`diff\n${diff}\n\`\`\`` : 'No changes';
    }
    case 'git_commit':
      return `RUNNING:git add -A && git commit -m "${call.params.message}"`;
    case 'git_push':
      return 'RUNNING:git push';
    case 'git_branch':
      return `RUNNING:git checkout -b ${call.params.name}`;
    case 'build':
      return 'RUNNING:npm run build';
    case 'deploy':
      return 'RUNNING:npm run build && echo "Build complete. Ready to deploy."';
    default:
      return `ERROR: Unknown tool: ${call.name}`;
  }
}

// ── Quick intent detection ──
function quickIntent(userMessage: string): { handled: boolean; result?: string } {
  const lower = userMessage.toLowerCase().trim();
  if (lower.includes('project structure') || lower.includes('show structure') || lower.includes('file structure')) {
    return { handled: true, result: `**Project Structure:**\n\n\`\`\`\n${getProjectStructure()}\n\`\`\`` };
  }
  if (lower === 'git status' || lower === 'git' || lower === 'status') {
    const s = getGitStatus();
    return { handled: true, result: `**Git Status:**\n- Branch: \`${s.branch}\`\n- Last: ${s.lastCommit}\n- Modified: ${s.modified.length} files` };
  }
  return { handled: false };
}

// ── NVIDIA API (streaming) ──
async function callNvidiaAPIStreaming(
  messages: Array<{ role: string; content: string }>,
  ws: WebSocket | null
): Promise<string> {
  if (!NVIDIA_API_KEY) return 'NVIDIA API key not configured. Set NVIDIA_API_KEY environment variable.';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);

    const response = await fetch(NVIDIA_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${NVIDIA_API_KEY}`,
      },
      body: JSON.stringify({
        model: CURRENT_MODEL,
        messages,
        temperature: 0.7,
        max_tokens: 8192,
        stream: true,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const err = await response.text();
      console.error('NVIDIA API error:', response.status, err);
      return `API Error ${response.status}: ${err}`;
    }

    const reader = response.body?.getReader();
    if (!reader) return 'No response body from API';

    const decoder = new TextDecoder();
    let fullContent = '';
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            fullContent += delta;
            if (ws) send(ws, 'ai_response_chunk', { content: delta });
          }
        } catch {}
      }
    }

    return fullContent || 'No response from AI';
  } catch (err: any) {
    console.error('API call failed:', err.message);
    if (err.name === 'AbortError') return 'Request timed out (120s).';
    return `Failed to call AI: ${err.message}`;
  }
}

// ── NVIDIA API (non-streaming fallback) ──
async function callNvidiaAPI(messages: Array<{ role: string; content: string }>): Promise<string> {
  if (!NVIDIA_API_KEY) return 'NVIDIA API key not configured. Set NVIDIA_API_KEY environment variable.';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);

    const response = await fetch(NVIDIA_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${NVIDIA_API_KEY}`,
      },
      body: JSON.stringify({
        model: CURRENT_MODEL,
        messages,
        temperature: 0.7,
        max_tokens: 8192,
        stream: false,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const err = await response.text();
      console.error('NVIDIA API error:', response.status, err);
      return `API Error ${response.status}: ${err}`;
    }

    const data: any = await response.json();
    return data.choices?.[0]?.message?.content || 'No response from AI';
  } catch (err: any) {
    console.error('API call failed:', err.message);
    if (err.name === 'AbortError') return 'Request timed out (120s).';
    return `Failed to call AI: ${err.message}`;
  }
}

// ── Main AI processing with tool-use loop ──
async function processAIResponse(
  ws: WebSocket | null,
  userMessage: string,
  conversationHistory: Array<{ role: string; content: string }>
): Promise<string> {
  const quick = quickIntent(userMessage);
  if (quick.handled) return quick.result!;

  const projectStructure = getProjectStructure();
  const gitStatus = getGitStatus();
  const envInfo = `Model: ${CURRENT_MODEL}, NVIDIA API: ${NVIDIA_API_KEY ? 'configured' : 'not configured'}`;
  const systemMessage = `${SYSTEM_PROMPT}\n\nPROJECT STRUCTURE:\n${projectStructure}\n\nGIT: branch=${gitStatus.branch}, last=${gitStatus.lastCommit}\n\nENV: ${envInfo}\n\nTIME: ${new Date().toISOString()}`;

  const limitedHistory = (conversationHistory || []).slice(-8).map(m => ({
    role: m.role,
    content: m.content.length > 2000 ? m.content.substring(0, 2000) + '...[truncated]' : m.content,
  }));

  const messages = [
    { role: 'system', content: systemMessage },
    ...limitedHistory,
    { role: 'user', content: userMessage },
  ];

  let finalResponse = '';
  for (let round = 0; round < 10; round++) {
    const useStreaming = ws && ws.readyState === WebSocket.OPEN;
    const response = useStreaming
      ? await callNvidiaAPIStreaming(messages, ws)
      : await callNvidiaAPI(messages);

    if (!response) break;

    const toolCalls = parseToolCalls(response);

    if (toolCalls.length === 0) {
      finalResponse = response;
      break;
    }

    let toolResults = '';
    for (const call of toolCalls) {
      const result = executeTool(call, ws);

      if (result.startsWith('RUNNING:')) {
        const cmd = result.substring(8);
        if (ws) send(ws, 'terminal_output', { command: cmd, output: '', exitCode: 0, timestamp: Date.now() });

        const cmdResult = await runCommand(cmd, ROOT_DIR);
        if (ws) send(ws, 'terminal_output', { command: cmd, output: cmdResult.output, exitCode: cmdResult.exitCode, timestamp: Date.now() });

        toolResults += `\n[COMMAND: ${cmd}]\nExit code: ${cmdResult.exitCode}\nOutput:\n${cmdResult.output}\n`;

        if (cmd.includes('build') && !cmd.includes('git')) {
          if (ws) send(ws, 'build_complete', {
            output: cmdResult.output,
            exitCode: cmdResult.exitCode,
            previewUrl: cmdResult.exitCode === 0 ? '/preview' : undefined,
          });
        }

        if (cmd.includes('git push') || cmd.includes('git commit')) {
          if (ws) send(ws, 'git_status', getGitStatus());
        }
      } else {
        toolResults += `\n[TOOL: ${call.name}]\n${result}\n`;
      }
    }

    messages.push({ role: 'assistant', content: response });
    messages.push({ role: 'user', content: `Tool results:\n${toolResults}\n\nContinue with the task. If everything is done, give a final summary.` });
  }

  return finalResponse || 'Done.';
}

// ── WebSocket handler ──
wss.on('connection', (ws) => {
  const sessionId = randomUUID();
  console.log(`[WS] Connected: ${sessionId}`);
  send(ws, 'connected', { message: 'AI Agent ready', hasApiKey: !!NVIDIA_API_KEY, sessionId });

  ws.on('message', async (data) => {
    try {
      const msg = JSON.parse(data.toString());

      if (msg.type === 'chat') {
        const session = getOrCreateSession(msg.sessionId);
        session.messages.push({ role: 'user', content: msg.content });

        try {
          send(ws, 'ai_response_start', {});
          const response = await processAIResponse(ws, msg.content, session.messages.slice(-8));
          session.messages.push({ role: 'assistant', content: response });
          send(ws, 'ai_response', { content: response });
        } catch (err: any) {
          console.error('[WS] Chat error:', err);
          send(ws, 'ai_response', { content: `Error: ${err.message}` });
        }
      }

      if (msg.type === 'read_file') {
        send(ws, 'file_content', { path: msg.path, content: readFileContent(msg.path) });
      }

      if (msg.type === 'write_file') {
        writeFileContent(msg.path, msg.content);
        send(ws, 'file_written', { path: msg.path });
      }

      if (msg.type === 'git_status') {
        send(ws, 'git_status', getGitStatus());
      }

      if (msg.type === 'project_structure') {
        send(ws, 'project_structure', { structure: getProjectStructure() });
      }
    } catch (err: any) {
      send(ws, 'error', { message: err.message });
    }
  });

  ws.on('close', () => console.log(`[WS] Disconnected: ${sessionId}`));
});

// ── Start server ──
server.listen(PORT, () => {
  console.log(`\n🚀 DiorBot AI Agent Server`);
  console.log(`   Port:      ${PORT}`);
  console.log(`   Project:   ${ROOT_DIR}`);
  console.log(`   NVIDIA:    ${NVIDIA_API_KEY ? '✓ Configured' : '✗ Not configured'}`);
  console.log(`   Model:     ${CURRENT_MODEL}`);
  console.log(`   Auth:      ${BACKEND_API_KEY ? '✓ Required' : '✗ Open'}`);
  console.log(`   CORS:      ${ALLOWED_ORIGINS.join(', ')}\n`);
});

// ── Graceful shutdown ──
function shutdown() {
  console.log('\nShutting down...');
  wss.clients.forEach(client => client.close());
  server.close(() => process.exit(0));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
