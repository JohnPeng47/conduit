export interface AgentSessionContext {
  chatId: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface PreparedAgentSession {
  binary: string;
  args: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
}

export interface AgentRuntimeContext {
  chatId: string;
  cwd: string;
  write: (data: string | Buffer) => void;
}

export interface AgentOutputHandler {
  feed(chunk: Buffer): void;
  dispose(): void;
}

export interface LegacyQueryInput {
  query: string;
  context?: string;
}

export interface AgentAdapter {
  id: string;
  displayName: string;
  prepareSession(ctx: AgentSessionContext): PreparedAgentSession;
  createOutputHandlers?(ctx: AgentRuntimeContext): AgentOutputHandler[];
  formatQueryInput?(input: LegacyQueryInput): string;
  installExtensionAssets?(projectDir: string): void;
}
