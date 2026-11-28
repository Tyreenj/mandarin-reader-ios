// Packs the handwriting stroke data (npm package hanzi-writer-data, one file per character) into
// 256 files in www/data/hanzi/, which the app reads. Codemagic runs this before building.
//   node scripts/pack-strokes.mjs [folder with the per-character .json files]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = process.argv[2] || path.join(app, 'node_modules', 'hanzi-writer-data');
const target = path.join(app, 'www', 'data', 'hanzi');

if (!fs.existsSync(source)) {
  console.error(`Stroke data not found in ${source}. Run "npm ci" first.`);
  process.exit(1);
}
const files = Array.from({ length: 256 }, () => ({}));
let count = 0;
for (const name of fs.readdirSync(source).sort()) {
  const ch = name.replace(/\.json$/, '');
  if (!name.endsWith('.json') || !/^[㐀-䶿一-鿿]$/.test(ch)) continue;
  files[ch.codePointAt(0) % 256][ch] = JSON.parse(fs.readFileSync(path.join(source, name), 'utf8'));
  count += 1;
}
// The full package has thousands; much less means something went wrong with the download.
if (count < (process.argv[2] ? 1 : 5000)) {
  console.error(`Only ${count} characters found in ${source}.`);
  process.exit(1);
}
fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(target, { recursive: true });
files.forEach((content, n) => fs.writeFileSync(path.join(target, `${n.toString(16).padStart(2, '0')}.json`), JSON.stringify(content)));
console.log(`Packed stroke data for ${count} characters.`);
