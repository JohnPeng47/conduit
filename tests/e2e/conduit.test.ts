/**
 * E2E tests for the conduit native host ↔ conduit extension contract.
 *
 * Strategy:
 *   1. Start conduit (node dist/native-host/conduit.js) in standalone mode
 *   2. Launch Chromium with the conduit extension loaded
 *   3. The conduit extension will fail connectNative (no native host registered)
 *      but that's fine — we test the WS contract directly
 *   4. Also test the native host stdio contract by spawning it directly
 */

import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'child_process';
import { WebSocket } from 'ws';
import * as path from 'path';
import * as fs from 'fs';

const PROJECT_DIR = path.resolve(__dirname, '..', '..');

/** Poll until a condition is true, with timeout. */
function waitUntil(fn: () => boolean, timeoutMs = 5000, intervalMs = 50): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (fn()) return resolve();
      if (Date.now() > deadline) return reject(new Error('waitUntil timed out'));
      setTimeout(check, intervalMs);
    };
    check();
  });
}
const CONDUIT_JS = path.join(PROJECT_DIR, 'dist', 'native-host', 'conduit.js');
const CONDUIT_EXT_DIR = path.join(PROJECT_DIR, 'dist', 'conduit');

let conduitProcess: ChildProcess;
let conduitPort: number;

/**
 * Start the conduit host in standalone mode and wait for it to be ready.
 */
async function startConduit(): Promise<{ process: ChildProcess; port: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn('node', [CONDUIT_JS], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test' },
    });

    let stderr = '';
    const timeout = setTimeout(() => {
      proc.kill();
      reject(new Error(`Conduit failed to start. stderr: ${stderr}`));
    }, 10_000);

    proc.stderr!.on('data', (chunk) => {
      stderr += chunk.toString();
      // Look for the "Listening on" line to extract the port
      const match = stderr.match(/Listening on ws:\/\/[\d.]+:(\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve({ process: proc, port: parseInt(match[1], 10) });
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    proc.on('exit', (code) => {
      clearTimeout(timeout);
      if (code !== null) {
        reject(new Error(`Conduit exited with code ${code}. stderr: ${stderr}`));
      }
    });
  });
}

/**
 * Connect to conduit WS and register as a given type.
 */
function connectWs(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function sendEnvelope(ws: WebSocket, envelope: Record<string, unknown>): void {
  ws.send(JSON.stringify(envelope));
}

function waitForMessage(ws: WebSocket, predicate: (msg: any) => boolean, timeoutMs = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.removeListener('message', handler);
      reject(new Error('Timeout waiting for message'));
    }, timeoutMs);

    function handler(data: any) {
      const msg = JSON.parse(data.toString());
      if (predicate(msg)) {
        clearTimeout(timeout);
        ws.removeListener('message', handler);
        resolve(msg);
      }
    }
    ws.on('message', handler);
  });
}

// -- Setup / Teardown --

test.beforeAll(async () => {
  // Ensure dist is built
  if (!fs.existsSync(CONDUIT_JS)) {
    throw new Error(`Conduit not built. Run: npm run build:native-host`);
  }

  const result = await startConduit();
  conduitProcess = result.process;
  conduitPort = result.port;
});

test.afterAll(async () => {
  conduitProcess?.kill();
});

// -- Tests: Native host stdio contract (category 2) --

test.describe('Native messaging contract (stdio)', () => {
  test('conduit_connected → ready with ws_port', async () => {
    // Spawn conduit with stdin piped (simulates Chrome native messaging)
    const proc = spawn('node', [CONDUIT_JS], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Write a native messaging frame: 4-byte LE length + JSON
    const msg = JSON.stringify({ type: 'conduit_connected', name: 'test-bridge' });
    const buf = Buffer.alloc(4 + msg.length);
    buf.writeUInt32LE(msg.length, 0);
    buf.write(msg, 4);
    proc.stdin!.write(buf);

    // Read the response frame
    const response = await new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => {
        proc.kill();
        reject(new Error('Timeout waiting for native response'));
      }, 10_000);

      const chunks: Buffer[] = [];
      proc.stdout!.on('data', (chunk) => {
        chunks.push(chunk);
        const full = Buffer.concat(chunks);
        if (full.length >= 4) {
          const msgLen = full.readUInt32LE(0);
          if (full.length >= 4 + msgLen) {
            clearTimeout(timeout);
            const json = full.subarray(4, 4 + msgLen).toString('utf-8');
            resolve(JSON.parse(json));
          }
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    expect(response.type).toBe('ready');
    expect(typeof response.ws_port).toBe('number');
    expect(response.ws_port).toBeGreaterThanOrEqual(19840);

    proc.kill();
  });

  test('ping → pong', async () => {
    const proc = spawn('node', [CONDUIT_JS], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: any[] = [];
    let buffer = Buffer.alloc(0);

    function readResponses(chunk: Buffer) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const msgLen = buffer.readUInt32LE(0);
        if (buffer.length < 4 + msgLen) break;
        const json = buffer.subarray(4, 4 + msgLen).toString('utf-8');
        responses.push(JSON.parse(json));
        buffer = buffer.subarray(4 + msgLen);
      }
    }
    proc.stdout!.on('data', readResponses);

    function writeFrame(obj: Record<string, unknown>) {
      const msg = JSON.stringify(obj);
      const buf = Buffer.alloc(4 + msg.length);
      buf.writeUInt32LE(msg.length, 0);
      buf.write(msg, 4);
      proc.stdin!.write(buf);
    }

    // Wait for ready before sending ping
    writeFrame({ type: 'conduit_connected', name: 'test' });
    await waitUntil(() => responses.some((r) => r.type === 'ready'));

    writeFrame({ type: 'ping' });
    await waitUntil(() => responses.some((r) => r.type === 'pong'));

    const pong = responses.find((r) => r.type === 'pong');
    expect(pong.status).toBe('running');

    proc.kill();
  });

  test('get_status → status with connections', async () => {
    const proc = spawn('node', [CONDUIT_JS], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: any[] = [];
    let buffer = Buffer.alloc(0);

    function readResponses(chunk: Buffer) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const msgLen = buffer.readUInt32LE(0);
        if (buffer.length < 4 + msgLen) break;
        const json = buffer.subarray(4, 4 + msgLen).toString('utf-8');
        responses.push(JSON.parse(json));
        buffer = buffer.subarray(4 + msgLen);
      }
    }
    proc.stdout!.on('data', readResponses);

    function writeFrame(obj: Record<string, unknown>) {
      const msg = JSON.stringify(obj);
      const buf = Buffer.alloc(4 + msg.length);
      buf.writeUInt32LE(msg.length, 0);
      buf.write(msg, 4);
      proc.stdin!.write(buf);
    }

    writeFrame({ type: 'conduit_connected', name: 'test' });
    await waitUntil(() => responses.some((r) => r.type === 'ready'));

    writeFrame({ type: 'get_status' });
    await waitUntil(() => responses.some((r) => r.type === 'status'));

    const status = responses.find((r) => r.type === 'status');
    expect(typeof status.ws_port).toBe('number');
    expect(status.status).toBe('running');
    expect(Array.isArray(status.connections)).toBe(true);

    proc.kill();
  });
});

// -- Tests: WS contract (categories 1 & 3) --

test.describe('WS relay contract', () => {
  test('extension registration via extension_connected', async () => {
    const ws = await connectWs(conduitPort);

    sendEnvelope(ws, {
      extension: 'test-ext',
      id: 'reg-1',
      ts: Date.now(),
      method: 'extension_connected',
      params: { name: 'test-ext' },
    });

    // Verify via get_status that the extension is registered
    await new Promise((r) => setTimeout(r, 200));

    const ws2 = await connectWs(conduitPort);
    sendEnvelope(ws2, {
      extension: '_conduit',
      id: 'status-1',
      ts: Date.now(),
      method: 'agent_connected',
      params: { name: 'status-checker' },
    });

    sendEnvelope(ws2, {
      extension: '_conduit',
      id: 'status-2',
      ts: Date.now(),
      method: 'get_status',
    });

    const statusResp = await waitForMessage(ws2, (m) => m.method === 'get_status' && m.result);

    expect(statusResp.result.connected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'test-ext', is_extension: true }),
      ])
    );

    ws.close();
    ws2.close();
  });

  test('agent registration via agent_connected', async () => {
    const ws = await connectWs(conduitPort);

    sendEnvelope(ws, {
      extension: '_conduit',
      id: 'reg-agent-1',
      ts: Date.now(),
      method: 'agent_connected',
      params: { name: 'test-agent' },
    });

    sendEnvelope(ws, {
      extension: '_conduit',
      id: 'status-3',
      ts: Date.now(),
      method: 'get_status',
    });

    const resp = await waitForMessage(ws, (m) => m.method === 'get_status' && m.result);

    expect(resp.result.connected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'test-agent', is_extension: false }),
      ])
    );

    ws.close();
  });

  test('ping → pong at WS level', async () => {
    const ws = await connectWs(conduitPort);

    sendEnvelope(ws, {
      extension: 'test',
      id: 'ping-1',
      ts: Date.now(),
      method: 'ping',
    });

    const pong = await waitForMessage(ws, (m) => m.method === 'pong');

    expect(pong.method).toBe('pong');
    expect(pong.id).toBe('ping-1');
    expect(pong.extension).toBe('test');

    ws.close();
  });

  test('agent → extension relay and response routing', async () => {
    // Register an extension
    const extWs = await connectWs(conduitPort);
    sendEnvelope(extWs, {
      extension: 'relay-ext',
      id: 'reg-relay',
      ts: Date.now(),
      method: 'extension_connected',
      params: { name: 'relay-ext' },
    });
    await new Promise((r) => setTimeout(r, 200));

    // Register an agent
    const agentWs = await connectWs(conduitPort);
    sendEnvelope(agentWs, {
      extension: '_conduit',
      id: 'reg-agent-relay',
      ts: Date.now(),
      method: 'agent_connected',
      params: { name: 'relay-agent' },
    });
    await new Promise((r) => setTimeout(r, 200));

    // Agent sends a tool_call to the extension
    sendEnvelope(agentWs, {
      extension: 'relay-ext',
      id: 'tool-1',
      ts: Date.now(),
      method: 'tool_call',
      params: { tool: 'screenshot' },
    });

    // Extension should receive it
    const relayedMsg = await waitForMessage(extWs, (m) => m.method === 'tool_call');
    expect(relayedMsg.id).toBe('tool-1');
    expect(relayedMsg.params.tool).toBe('screenshot');

    // Extension sends response back
    sendEnvelope(extWs, {
      extension: 'relay-ext',
      id: 'tool-1',
      ts: Date.now(),
      method: 'tool_call',
      result: { content: 'base64data' },
    });

    // Agent should receive the response
    const response = await waitForMessage(agentWs, (m) => m.id === 'tool-1' && m.result);
    expect(response.result.content).toBe('base64data');

    extWs.close();
    agentWs.close();
  });

  test('sw_log is fire-and-forget (no response)', async () => {
    const ws = await connectWs(conduitPort);

    sendEnvelope(ws, {
      extension: 'test-ext',
      id: 'reg-log',
      ts: Date.now(),
      method: 'extension_connected',
      params: { name: 'test-ext' },
    });
    await new Promise((r) => setTimeout(r, 200));

    sendEnvelope(ws, {
      extension: 'test-ext',
      id: 'log-1',
      ts: Date.now(),
      method: 'sw_log',
      params: {
        entries: [
          { level: 'log', args: ['hello', 'world'], timestamp: Date.now() },
        ],
      },
    });

    // Send a ping right after — if sw_log returned a response, we'd get it before pong
    sendEnvelope(ws, {
      extension: 'test-ext',
      id: 'ping-after-log',
      ts: Date.now(),
      method: 'ping',
    });

    const next = await waitForMessage(ws, () => true);
    // The first message we get should be pong, not a sw_log response
    expect(next.method).toBe('pong');

    ws.close();
  });
});
