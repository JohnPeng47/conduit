/**
 * Claude Code shows an interactive "Quick safety check: Is this a project you
 * trust?" prompt the first time it sees an unknown cwd. `--dangerously-skip-
 * permissions` does NOT bypass this — only `--print` mode does, and we need
 * an interactive PTY. So we detect the prompt in the PTY output stream and
 * auto-press Enter to confirm trust.
 *
 * Adapted from kanban's claude-workspace-trust.ts.
 */

const MAX_BUFFER = 16_384;
const CONFIRM_DELAY_MS = 100;

function stripAnsiAndControl(input: string): string {
  let output = "";
  let mode: "text" | "escape" | "csi" | "osc" | "osc_escape" = "text";
  for (const char of input) {
    if (mode === "text") {
      if (char === "\x1b") { mode = "escape"; continue; }
      const code = char.charCodeAt(0);
      if ((code >= 32 && code !== 127) || char === "\n" || char === "\r" || char === "\t") {
        output += char;
      }
      continue;
    }
    if (mode === "escape") {
      if (char === "[") { mode = "csi"; continue; }
      if (char === "]") { mode = "osc"; continue; }
      mode = "text";
      continue;
    }
    if (mode === "csi") {
      const code = char.charCodeAt(0);
      if (code >= 64 && code <= 126) mode = "text";
      continue;
    }
    if (mode === "osc") {
      if (char === "\x07") mode = "text";
      else if (char === "\x1b") mode = "osc_escape";
      continue;
    }
    if (mode === "osc_escape") {
      mode = char === "\\" ? "text" : "osc";
    }
  }
  return output;
}

export function hasClaudeWorkspaceTrustPrompt(text: string): boolean {
  const normalized = stripAnsiAndControl(text).toLowerCase().replace(/\s+/gu, " ");
  return /yes,?\s*i\s*trust\s*this\s*folder/u.test(normalized) || /trust\s+this\s+folder/u.test(normalized);
}

export interface TrustWatcher {
  feed(chunk: Buffer): void;
  /** True if we already auto-confirmed (or are scheduled to). */
  done: boolean;
  cancel(): void;
}

/**
 * Watches PTY output for the trust prompt; when seen, schedules a `\r` write
 * (after a short delay so claude's TUI is ready to receive it).
 */
export function createTrustWatcher(write: (data: string) => void): TrustWatcher {
  let buffer = "";
  let confirmed = false;
  let timer: NodeJS.Timeout | null = null;

  const watcher: TrustWatcher = {
    get done() { return confirmed; },
    feed(chunk: Buffer) {
      if (confirmed) return;
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_BUFFER) buffer = buffer.slice(-MAX_BUFFER);
      if (hasClaudeWorkspaceTrustPrompt(buffer)) {
        confirmed = true;
        timer = setTimeout(() => {
          timer = null;
          try { write("\r"); } catch { /* */ }
        }, CONFIRM_DELAY_MS);
      }
    },
    cancel() {
      if (timer) { clearTimeout(timer); timer = null; }
      confirmed = true;
    },
  };
  return watcher;
}
