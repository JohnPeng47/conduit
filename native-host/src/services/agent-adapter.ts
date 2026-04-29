/**
 * AgentAdapter — abstracts per-agent CLI differences.
 *
 * Each agent type (Claude Code, etc.) has an adapter that builds
 * the launch command, args, and environment for a PTY session.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface PreparedLaunch {
  binary: string;
  args: string[];
  env: Record<string, string>;
}

export interface AgentAdapter {
  prepare(chatId: string, cwd: string): PreparedLaunch;
}

/**
 * Resolve Claude Code's session-storage directory for a given cwd.
 *
 * Claude Code encodes the cwd path by replacing every non-[a-zA-Z0-9-]
 * character with `-` and stores sessions under ~/.claude/projects/<encoded>/.
 */
function getClaudeProjectDir(cwd: string): string {
  const encoded = cwd.replace(/[^a-zA-Z0-9-]/g, '-');
  return path.join(os.homedir(), '.claude', 'projects', encoded);
}

/** True if Claude Code has any session files for this cwd. */
function hasExistingSession(cwd: string): boolean {
  const dir = getClaudeProjectDir(cwd);
  try {
    if (!fs.existsSync(dir)) return false;
    const entries = fs.readdirSync(dir);
    return entries.some((name) => name.endsWith('.jsonl'));
  } catch {
    return false;
  }
}

/**
 * Claude Code adapter.
 *
 * Launches `claude` interactively. If Claude Code has any session files
 * recorded for this cwd, append `--continue` so we resume the most recent
 * session. Otherwise launch fresh — Claude Code will create a new session.
 *
 * This avoids the race where the marker existed but no session had been
 * persisted yet (which makes `--continue` fail with "No conversation found").
 */
export class ClaudeAdapter implements AgentAdapter {
  prepare(chatId: string, cwd: string): PreparedLaunch {
    const args = ['--dangerously-skip-permissions'];
    if (hasExistingSession(cwd)) {
      args.push('--continue');
    }
    return {
      binary: 'claude',
      args,
      env: {
        FORCE_HYPERLINK: '1',
        COLORTERM: 'truecolor',
        TERM: 'xterm-256color',
      },
    };
  }
}

export const defaultAdapter = new ClaudeAdapter();
