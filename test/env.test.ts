/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { loadLocalEnv } from '../src/env.js';

test('.env 파일을 서버 설정 생성 전에 읽는다', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-env-'));
  const envPath = path.join(tempDir, '.env');
  const previousAdminPassword = process.env.ADMIN_PASSWORD;
  const previousDataDir = process.env.DATA_DIR;
  try {
    delete process.env.ADMIN_PASSWORD;
    delete process.env.DATA_DIR;
    fs.writeFileSync(
      envPath,
      'ADMIN_PASSWORD=env-file-review-password\nDATA_DIR=env-file-data\n',
      'utf8',
    );
    assert.equal(loadLocalEnv(envPath), true);
    const config = loadConfig();
    assert.equal(config.adminPassword, 'env-file-review-password');
    assert.equal(config.dataDir, path.resolve('env-file-data'));
    assert.equal(loadLocalEnv(path.join(tempDir, 'missing.env')), false);
  } finally {
    if (previousAdminPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = previousAdminPassword;
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('GUGAK_ENV_FILE은 설치된 서버의 환경 파일 위치를 지정한다', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-env-file-'));
  const envPath = path.join(tempDir, 'installed.env');
  const previousEnvFile = process.env.GUGAK_ENV_FILE;
  const previousPort = process.env.PORT;
  try {
    fs.writeFileSync(envPath, 'PORT=43210\n', 'utf8');
    process.env.GUGAK_ENV_FILE = envPath;
    delete process.env.PORT;
    assert.equal(loadLocalEnv(), true);
    assert.equal(process.env.PORT, '43210');
  } finally {
    if (previousEnvFile === undefined) delete process.env.GUGAK_ENV_FILE;
    else process.env.GUGAK_ENV_FILE = previousEnvFile;
    if (previousPort === undefined) delete process.env.PORT;
    else process.env.PORT = previousPort;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('dataDir을 넘겨도 환경 파일의 DB_PATH와 UPLOAD_DIR를 유지한다', () => {
  const previous = {
    DB_PATH: process.env.DB_PATH,
    UPLOAD_DIR: process.env.UPLOAD_DIR,
    DATA_DIR: process.env.DATA_DIR,
    GUGAK_MODE: process.env.GUGAK_MODE,
    GUGAK_ROLE: process.env.GUGAK_ROLE,
    HOST: process.env.HOST,
  };
  try {
    process.env.GUGAK_ROLE = 'manager';
    process.env.GUGAK_MODE = 'standalone';
    process.env.HOST = '127.0.0.1';
    process.env.DATA_DIR = path.resolve('runtime-data');
    process.env.DB_PATH = path.resolve('configured/signage.sqlite');
    process.env.UPLOAD_DIR = path.resolve('configured/uploads');
    const config = loadConfig({ dataDir: path.resolve('runtime-data') } as never);
    assert.equal(config.dbPath, path.resolve('configured/signage.sqlite'),
      'an explicitly configured database path must not be replaced by the dataDir override');
    assert.equal(config.uploadDir, path.resolve('configured/uploads'));
    delete process.env.DB_PATH;
    delete process.env.UPLOAD_DIR;
    const defaults = loadConfig({ dataDir: path.resolve('runtime-data') } as never);
    assert.equal(defaults.dbPath, path.join(path.resolve('runtime-data'), 'signage.sqlite'));
    assert.equal(defaults.uploadDir, path.join(path.resolve('runtime-data'), 'uploads'),
      'without an explicit UPLOAD_DIR the dataDir override still supplies the default');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
