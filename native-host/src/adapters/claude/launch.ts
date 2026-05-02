import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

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
export function hasExistingClaudeSession(cwd: string): boolean {
  const dir = getClaudeProjectDir(cwd);
  try {
    if (!fs.existsSync(dir)) return false;
    const entries = fs.readdirSync(dir);
    return entries.some((name) => name.endsWith('.jsonl'));
  } catch {
    return false;
  }
}
