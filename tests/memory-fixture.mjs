import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

setFlagsFromString('--expose_gc');
const collect = runInNewContext('gc');

/** How many megabytes the process still holds, with the texts that V8 keeps outside its heap. */
export async function heldMegabytes() {
  for (let round = 0; round < 3; round++) { await new Promise(resolve => setImmediate(resolve)); collect(); }
  const { heapUsed, external } = process.memoryUsage();
  return (heapUsed + external) / 1e6;
}
