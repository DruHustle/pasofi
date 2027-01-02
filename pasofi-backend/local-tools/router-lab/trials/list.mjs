// list.txt as objects, in its own order.
import { readFileSync } from 'node:fs'; import { dirname, join } from 'node:path'; import { fileURLToPath } from 'node:url';
export const trials = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'list.txt'), 'utf8').split('\n').filter(l => l.trim() && !l.startsWith('#')).map(l => {
  const [name, limit, usual, needs, command] = l.split('|').map(x => x.trim());
  return { name, limit: Number(limit), usual: Number(usual), needs: needs.split(' ').filter(Boolean), command: command.split(' ') };
});
export const names = trials.map(t => t.name);
