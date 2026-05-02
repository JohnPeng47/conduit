import type { AgentOutputHandler } from '../types';

/**
 * Claude Code shows an interactive "Quick safety check: Is this a project you
 * trust?" prompt the first time it sees an unknown cwd. `--dangerously-skip-
 * permissions` does NOT bypass this, so the Claude adapter detects the prompt
 * in PTY output and auto-presses Enter.
 */

const MAX_BUFFER = 16_384;
const CONFIRM_DELAY_MS = 100;

function stripAnsiAndControl(input: string): string {
  let output = '';
  let mode: 'text' | 'escape' | 'csi' | 'osc' | 'osc_escape' = 'text';
  for (const char of input) {
    if (mode === 'text') {
      if (char === '\x1b') { mode = 'escape'; continue; }
      const code = char.charCodeAt(0);
      if ((code >= 32 && code !== 127) || char === '\n' || char === '\r' || char === '\t') {
        output += char;
      }
      continue;
    }
    if (mode === 'escape') {
      if (char === '[') { mode = 'csi'; continue; }
      if (char === ']') { mode = 'osc'; continue; }
      mode = 'text';
      continue;
    }
    if (mode === 'csi') {
      const code = char.charCodeAt(0);
      if (code >= 64 && code <= 126) mode = 'text';
      continue;
    }
    if (mode === 'osc') {
      if (char === '\x07') mode = 'text';
      else if (char === '\x1b') mode = 'osc_escape';
      continue;
    }
    if (mode === 'osc_escape') {
      mode = char === '\\' ? 'text' : 'osc';
    }
  }
  return output;
}

export function hasClaudeWorkspaceTrustPrompt(text: string): boolean {
  const normalized = stripAnsiAndControl(text).toLowerCase().replace(/\s+/gu, ' ');
  return /yes,?\s*i\s*trust\s*this\s*folder/u.test(normalized) || /trust\s+this\s+folder/u.test(normalized);
}

export function createClaudeTrustHandler(write: (data: string) => void): AgentOutputHandler {
  let buffer = '';
  let confirmed = false;
  let timer: NodeJS.Timeout | null = null;

  return {
    feed(chunk: Buffer) {
      if (confirmed) return;
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_BUFFER) buffer = buffer.slice(-MAX_BUFFER);
      if (hasClaudeWorkspaceTrustPrompt(buffer)) {
        confirmed = true;
        timer = setTimeout(() => {
          timer = null;
          try { write('\r'); } catch { /* */ }
        }, CONFIRM_DELAY_MS);
      }
    },
    dispose() {
      if (timer) { clearTimeout(timer); timer = null; }
      confirmed = true;
    },
  };
}
