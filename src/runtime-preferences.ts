/* SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface RuntimePreferences {
  version: 1;
  managerEnabled: boolean;
  playerEnabled: boolean;
  lanEnabled: boolean;
  autoStartEnabled: boolean;
}

export function legacyRuntimePreferences(install: {
  role?: string;
  mode?: string;
  autoStartRegistered: boolean;
  autoStartEnabled?: boolean;
}): RuntimePreferences {
  const role = install.role ?? 'integrated';
  const mode = install.mode ?? 'standalone';
  const autoStartEnabled = install.autoStartEnabled ?? install.autoStartRegistered;
  if (!['integrated', 'manager', 'player-host'].includes(role) ||
      !['standalone', 'lan'].includes(mode) ||
      typeof autoStartEnabled !== 'boolean') {
    throw new Error('기존 설치의 역할 또는 자동 실행 상태를 확인할 수 없습니다.');
  }
  const managerEnabled = role !== 'player-host';
  return {
    version: 1,
    managerEnabled,
    playerEnabled: role !== 'manager',
    lanEnabled: mode === 'lan',
    autoStartEnabled,
  };
}

function validatePreferences(value: unknown): RuntimePreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('실행 설정 형식이 올바르지 않습니다.');
  const raw = value as Record<string, unknown>;
  const keys = ['version', 'managerEnabled', 'playerEnabled', 'lanEnabled', 'autoStartEnabled'];
  if (Object.keys(raw).length !== keys.length || keys.some((key) => !Object.hasOwn(raw, key)) ||
      raw.version !== 1 || keys.slice(1).some((key) => typeof raw[key] !== 'boolean')) {
    throw new Error('실행 설정 형식이 올바르지 않습니다.');
  }
  return {
    version: 1,
    managerEnabled: raw.managerEnabled as boolean,
    playerEnabled: raw.playerEnabled as boolean,
    lanEnabled: raw.lanEnabled as boolean,
    autoStartEnabled: raw.autoStartEnabled as boolean,
  };
}

export function readRuntimePreferences(filePath: string, legacy: RuntimePreferences): RuntimePreferences {
  try {
    return validatePreferences(JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '')) as unknown);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return validatePreferences(legacy);
    throw error;
  }
}

export function writeRuntimePreferences(filePath: string, input: RuntimePreferences): void {
  const preferences = validatePreferences(input);
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, '.' + path.basename(filePath) + '.' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temporary, JSON.stringify(preferences) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
