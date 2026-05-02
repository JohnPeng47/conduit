import type { AgentAdapter, AgentRuntimeContext, AgentSessionContext, LegacyQueryInput, PreparedAgentSession } from '../types';
import { hasExistingClaudeSession } from './launch';
import { createClaudeTrustHandler } from './trust';
import { installClaudeSkills } from './skills';

export class ClaudeAdapter implements AgentAdapter {
  id = 'claude';
  displayName = 'Claude Code';

  prepareSession(ctx: AgentSessionContext): PreparedAgentSession {
    const args = ['--dangerously-skip-permissions'];
    if (hasExistingClaudeSession(ctx.cwd)) {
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

  createOutputHandlers(ctx: AgentRuntimeContext) {
    return [createClaudeTrustHandler((data) => ctx.write(data))];
  }

  formatQueryInput(input: LegacyQueryInput): string {
    return input.context
      ? `<chat_context>\n${input.context}\n</chat_context>\n\n${input.query}\n`
      : `${input.query}\n`;
  }

  installExtensionAssets(projectDir: string): void {
    installClaudeSkills(projectDir);
  }
}
