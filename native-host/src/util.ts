/**
 * Shared utilities for the native host.
 */

import * as os from 'os';
import * as path from 'path';

export function getAppDir(): string {
  switch (os.platform()) {
    case 'win32':
      return path.join(process.env.LOCALAPPDATA || os.homedir(), '.conduit');
    case 'darwin':
      return path.join(os.homedir(), 'Library', 'Application Support', '.conduit');
    default:
      return path.join(os.homedir(), '.local', 'share', '.conduit');
  }
}
