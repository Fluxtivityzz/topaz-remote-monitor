import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function readMonitorSettings(root, env = process.env) {
  let saved = {};
  try {
    saved = JSON.parse(readFileSync(join(root, 'data', 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (!saved || Array.isArray(saved) || typeof saved !== 'object') throw new Error('Expected a settings object');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Could not read data/settings.json', { cause: error });
  }

  function integer(value, fallback, min, max, name) {
    if (value === undefined) return fallback;
    const number = Number(value);
    if (!Number.isInteger(number) || number < min || number > max) throw new Error(`Invalid ${name}`);
    return number;
  }

  return {
    revision: typeof saved.CollectorRevision === 'string' && /^[a-f0-9]{32}$/.test(saved.CollectorRevision) ? saved.CollectorRevision : null,
    logDir: resolve(root, env.TOPAZ_LOG_DIR || saved.LogDirectory || join(env.APPDATA, 'Topaz Labs LLC', 'Topaz Video', 'logs')),
    dataDir: resolve(root, env.TOPAZ_DATA_DIR || saved.DataDirectory || 'data'),
    port: integer(env.TOPAZ_PORT ?? saved.Port, 8765, 1, 65535, 'port'),
    retentionDays: integer(saved.RetentionDays, 7, 1, 30, 'retention'),
    sampleMs: 1000 * integer(saved.SampleSeconds, 5, 5, 60, 'sample interval'),
    cpuSource: saved.CpuSource ?? 'auto',
    cpuSensor: typeof saved.CpuSensor === 'string' ? saved.CpuSensor.trim() : '',
    nvidiaEnabled: saved.NvidiaEnabled !== false,
    powerSource: saved.PowerSource ?? 'auto',
    xiaomiPollMs: 1000 * integer(saved.XiaomiPollSeconds, 3, 1, 60, 'Xiaomi polling interval'),
    haUrl: env.TOPAZ_HA_URL || saved.HomeAssistantUrl,
    haEntity: env.TOPAZ_HA_POWER_ENTITY || saved.HomeAssistantEntity,
  };
}
