// Cross-process first creation helper. N independent node processes call
// getOrCreateHardwareId() on the same path at the same time from an empty
// directory; every process must print the ID that is actually persisted.
//
// Usage: node --import tsx identity-first-create.mjs <filePath>
//
// Test-only knobs (read from the environment so the fixture stays a plain
// process, not a second code path inside the unit under test):
//   IDENTITY_DELAY_MS      stall inside publication before publishing
//   IDENTITY_READY_MARKER  file to touch once stalling has begun
import { writeFile } from 'node:fs/promises';
import { link } from 'node:fs/promises';
import { createPlayerIdentityStore } from '../../src/player-credentials.js';

const filePath = process.argv[2];
if (!filePath) throw new Error('identity path argument is required');

const delayMs = Number(process.env.IDENTITY_DELAY_MS ?? 0);
const markerPath = process.env.IDENTITY_READY_MARKER;
const internal = delayMs > 0
  ? {
      linkFile: async (temporaryPath, publishedPath) => {
        if (markerPath) await writeFile(markerPath, 'publishing', 'utf8');
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        await link(temporaryPath, publishedPath);
      },
    }
  : undefined;

const hardwareId = await createPlayerIdentityStore({ filePath, internal }).getOrCreateHardwareId();
process.stdout.write(hardwareId);
