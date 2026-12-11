import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * A JSON file that holds state across restarts. Writes go to a temporary file that is
 * then renamed over the old one, so a crash mid-write never leaves a half-written file.
 */
export class StateFile<T> {
  constructor(readonly path: string) {}

  /** The saved state, or undefined when there is none yet or it cannot be read. */
  load(): T | undefined {
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`Ignoring unreadable state file ${this.path}: ${(err as Error).message}`);
      }
      return undefined;
    }
  }

  save(state: T) {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (err) {
      // Losing persistence must not break sign-in: keep serving from memory.
      console.error(`Could not save state to ${this.path}: ${(err as Error).message}`);
    }
  }
}
