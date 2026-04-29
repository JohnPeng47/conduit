/**
 * Skill installer — reads conduit.json manifests from extensions/
 * and copies skills + commands to ~/.claude/commands/.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ConduitManifest } from '../types';

const LOG = '[Skills]';

export function installAllSkills(projectDir: string): void {
  const extensionsDir = path.join(projectDir, 'extensions');
  if (!fs.existsSync(extensionsDir)) {
    console.error(`${LOG} Extensions directory not found: ${extensionsDir}`);
    return;
  }

  const commandsDir = path.join(process.env.HOME || '~', '.claude', 'commands');
  fs.mkdirSync(commandsDir, { recursive: true });

  const installed: string[] = [];

  for (const entry of fs.readdirSync(extensionsDir)) {
    const manifestPath = path.join(extensionsDir, entry, 'conduit.json');
    if (!fs.existsSync(manifestPath)) continue;

    let manifest: ConduitManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    } catch (e) {
      console.error(`${LOG} Failed to read ${manifestPath}: ${e}`);
      continue;
    }

    const extDir = path.join(extensionsDir, entry);
    const extName = manifest.name || entry;

    for (const [destName, srcRel] of Object.entries(manifest.skills ?? {})) {
      const src = path.join(extDir, srcRel);
      if (fs.existsSync(src)) {
        try {
          fs.copyFileSync(src, path.join(commandsDir, destName));
          installed.push(`${extName}/${destName}`);
        } catch (e) {
          console.error(`${LOG} Failed to install ${extName}/${destName}: ${e}`);
        }
      }
    }

    for (const [destName, srcRel] of Object.entries(manifest.commands ?? {})) {
      const src = path.join(extDir, srcRel);
      if (fs.existsSync(src)) {
        try {
          const dst = path.join(commandsDir, destName);
          fs.copyFileSync(src, dst);
          fs.chmodSync(dst, 0o755);
          installed.push(`${extName}/${destName}`);
        } catch (e) {
          console.error(`${LOG} Failed to install ${extName}/${destName}: ${e}`);
        }
      }
    }
  }

  if (installed.length) {
    console.error(`${LOG} Installed ${installed.length} skill(s): ${installed.join(', ')}`);
  }
}
