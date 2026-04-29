/**
 * AgentPool — manages Claude Code CLI sessions for annotation queries.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { getAppDir } from '../util';

const LOG = '[AgentPool]';

interface AgentSession {
  id: string;
  busy: boolean;
  assignedTo: string | null;
  createdAt: number;
}

export class AgentPool {
  poolSize: number;
  storageRoot: string;
  private agents = new Map<string, AgentSession>();
  private warmed = false;

  constructor(poolSize = 3, storageRoot?: string) {
    this.poolSize = poolSize;
    this.storageRoot = storageRoot || path.join(getAppDir(), 'chats');
  }

  async warm(): Promise<void> {
    if (this.warmed) return;
    console.error(`${LOG} Warming agent pool (size=${this.poolSize})`);
    for (let i = 0; i < this.poolSize; i++) {
      const id = `agent-${i}`;
      this.agents.set(id, { id, busy: false, assignedTo: null, createdAt: Date.now() });
    }
    this.warmed = true;
  }

  acquire(clientId: string): AgentSession | null {
    for (const agent of this.agents.values()) {
      if (!agent.busy) {
        agent.busy = true;
        agent.assignedTo = clientId;
        return agent;
      }
    }
    return null;
  }

  release(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (agent) {
      agent.busy = false;
      agent.assignedTo = null;
    }
  }

  async executeQuery(agent: AgentSession, query: string, context: string, chatId: string): Promise<string> {
    const chatDir = path.join(this.storageRoot, chatId);
    fs.mkdirSync(chatDir, { recursive: true });

    const prompt = `You are analyzing a conversation from Claude.ai. Here is the chat context:

<chat_context>
${context}
</chat_context>

User's question about this conversation:
${query}`;

    try {
      const result = await new Promise<string>((resolve, reject) => {
        const proc = spawn('claude', ['--print', '--dangerously-skip-permissions'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];

        proc.stdout.on('data', (chunk) => stdout.push(chunk));
        proc.stderr.on('data', (chunk) => stderr.push(chunk));

        proc.on('close', (code) => {
          const out = Buffer.concat(stdout).toString('utf-8').trim();
          const err = Buffer.concat(stderr).toString('utf-8').trim();
          if (code !== 0 && !out) {
            resolve(err ? `Error: ${err}` : 'Agent returned an error');
          } else {
            resolve(out);
          }
        });

        proc.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            resolve("Error: 'claude' CLI not found. Please install Claude Code.");
          } else {
            reject(err);
          }
        });

        proc.stdin.write(prompt);
        proc.stdin.end();
      });

      this.saveExchange(chatDir, query, context, result);
      return result;
    } catch (e) {
      return `Error: ${e}`;
    }
  }

  getStatus(): Record<string, unknown> {
    return {
      pool_size: this.poolSize,
      warmed: this.warmed,
      storage_root: this.storageRoot,
      agents: Array.from(this.agents.values()).map((a) => ({
        id: a.id,
        busy: a.busy,
        assigned_to: a.assignedTo,
      })),
    };
  }

  private saveExchange(chatDir: string, query: string, context: string, response: string): void {
    const historyFile = path.join(chatDir, 'history.jsonl');
    const entry = { timestamp: Date.now() / 1000, query, context_length: context.length, response };
    try {
      fs.appendFileSync(historyFile, JSON.stringify(entry) + '\n');
    } catch (e) {
      console.error(`${LOG} Failed to save exchange:`, e);
    }
  }
}
