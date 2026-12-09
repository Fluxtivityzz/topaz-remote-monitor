import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function windowsCredentialReader(path) {
  let cached = null;
  let version;
  return async () => {
    try {
      const { mtimeMs, size } = await stat(path);
      const current = `${mtimeMs}:${size}`;
      if (current === version) return cached;
      const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
        "$ErrorActionPreference = 'Stop'",
        '$entry = Import-Clixml -LiteralPath $env:TOPAZ_CREDENTIAL_FILE',
        '@{ username = $entry.UserName; password = $entry.GetNetworkCredential().Password } | ConvertTo-Json -Compress',
      ].join('\n')], {
        env: { ...process.env, TOPAZ_CREDENTIAL_FILE: path }, windowsHide: true, timeout: 3500,
      });
      cached = JSON.parse(stdout);
      version = current;
      return cached;
    } catch {
      version = undefined;
      cached = null;
      return null;
    }
  };
}
