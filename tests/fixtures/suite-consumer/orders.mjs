import { createRequire } from 'node:module';
import fs, { rename } from 'node:fs/promises';

const { writeFile } = createRequire(import.meta.url)('node:fs/promises');

export async function saveOrder(contents) {
  await writeFile('order.tmp', contents);
  await rename(new URL('./order.tmp', import.meta.url), 'order.json');
}

export async function saveOtherFile() {
  await fs.writeFile('other.json', 'unrelated');
}
