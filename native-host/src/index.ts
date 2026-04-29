/**
 * Conduit — Native Messaging Host + WebSocket Relay.
 *
 * Entry point: wires together the two servers (NativeServer for stdio,
 * ConduitServer for WS), the internal handler, and skill installation.
 *
 *   node conduit.js
 *   node conduit.js --port 19840
 */

import * as fs from 'fs';
import * as path from 'path';
import { parseArgs } from 'util';

import { DEFAULT_WS_PORT } from './types';
import { NativeServer, nativeWrite, isNativeMessaging } from './servers/native';
import { ConduitServer } from './servers/ws';
import { AgentPool } from './services/agent-pool';
import { InternalHandler } from './services/internal-handler';
import { MessageLogger } from './services/logger';
import { installAllSkills } from './services/skills';
import { getAppDir } from './util';

const LOG = '[Conduit]';

// Resolve project root: dist/native-host/ → project root (two levels up)
const PROJECT_DIR = path.resolve(__dirname, '..', '..');

function main(): void {
  const { values: args } = parseArgs({
    options: {
      port: { type: 'string', default: String(DEFAULT_WS_PORT) },
      host: { type: 'string', default: '127.0.0.1' },
      'pool-size': { type: 'string', default: '3' },
      'storage-root': { type: 'string' },
      'log-dir': { type: 'string' },
    },
    strict: false,
  });

  const port = parseInt(args.port!, 10);
  const host = args.host!;
  const poolSize = parseInt(args['pool-size']!, 10);
  const storageRoot = args['storage-root'];
  const logDir = args['log-dir'] || getAppDir();

  fs.mkdirSync(logDir, { recursive: true });

  // Log to stderr + file (stdout is reserved for native messaging)
  const logFile = path.join(logDir, 'server.log');
  const logStream = fs.createWriteStream(logFile, { flags: 'a' });
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any, ...rest: any[]) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString();
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 23);
    const line = str.endsWith('\n') ? `${ts} ${str}` : `${ts} ${str}\n`;
    logStream.write(line);
    return origStderrWrite(chunk, ...rest);
  }) as typeof process.stderr.write;

  const nativeMode = isNativeMessaging();
  console.error(`${LOG} ${nativeMode ? 'Launched via Chrome native messaging' : 'Running in standalone mode'}`);

  // -- Shared components --
  const msgLogger = new MessageLogger(logDir);
  msgLogger.open();

  const agentPool = new AgentPool(poolSize, storageRoot);
  const internal = new InternalHandler(agentPool, logDir);

  // -- WS server --
  const wsServer = new ConduitServer(host, port, internal, msgLogger);
  internal.getConnections = () => wsServer.getConnectionsSnapshot();

  // -- Native server --
  const nativeServer = new NativeServer({
    wsPort: port,
    getConnections: () => wsServer.getConnectionsSnapshot(),
    onConnect: () => installAllSkills(PROJECT_DIR),
  });

  // -- Shutdown --
  const shutdown = () => {
    console.error(`${LOG} Shutting down...`);
    nativeServer.stop();
    msgLogger.close();
    logStream.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // -- Start both servers --
  if (nativeMode) {
    nativeServer.start(shutdown);
  }

  wsServer.start((actualPort) => {
    nativeServer.wsPort = actualPort;
    if (nativeMode) {
      nativeWrite({ type: 'ready', ws_port: actualPort });
    }
    const portFile = path.join(logDir, 'port');
    try {
      fs.writeFileSync(portFile, String(actualPort));
    } catch (e) {
      console.error(`${LOG} Failed to write port file:`, e);
    }
  }).catch((err) => {
    console.error(`${LOG} Server crashed:`, err);
    process.exit(1);
  });
}

main();
