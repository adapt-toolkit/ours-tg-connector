// One fixed agent ID per readable test name.
import { createHash } from 'node:crypto';
export const aid = (name) => createHash('sha256').update(name).digest('hex').slice(0, 32);
