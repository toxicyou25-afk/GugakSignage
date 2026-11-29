/* SPDX-License-Identifier: Apache-2.0 */
import { openDatabase, type DB } from './db.js';
import { initializeAdminPassword } from './admin-password.js';
import type { AppConfig } from './config.js';
import { seedDatabase } from './seed.js';
import { ensureDeviceTopology } from './topology-migration.js';

export function initializeSettingsDatabase(config: AppConfig): DB {
  const db = openDatabase(config.dbPath);
  try {
    initializeAdminPassword(db, config);
    const seed = seedDatabase(db, config);
    if (seed.deviceId) ensureDeviceTopology(db, seed.deviceId);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
