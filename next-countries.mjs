// Print the N countries searched longest ago (never searched first). Run: node next-countries.mjs [N] [world]
// Lists: countries.tsv (Europe, prefix eu) and countries-world.tsv (prefix world).
// A search is recorded as a "# searched YYYY-MM-DD" line in candidates/<prefix>-<cc>.txt (probe.mjs ignores it).
import { existsSync, readFileSync } from 'node:fs';

const DIR = new URL('.', import.meta.url);
const world = process.argv[3] === 'world';
const last = (cc) => {
  const f = new URL(`candidates/${world ? 'world' : 'eu'}-${cc.toLowerCase()}.txt`, DIR);
  const marks = existsSync(f) ? readFileSync(f, 'utf8').match(/^# searched \d{4}-\d{2}-\d{2}/gm) : null;
  return marks?.map((m) => m.slice(-10)).sort().at(-1) ?? '';
};
readFileSync(new URL(world ? 'countries-world.tsv' : 'countries.tsv', DIR), 'utf8').trim().split('\n')
  .map((row) => ({ row, date: last(row.split('\t')[0]) }))
  .sort((a, b) => a.date.localeCompare(b.date))
  .slice(0, Number(process.argv[2] ?? 2))
  .forEach(({ row, date }) => console.log(`${row}\t${date || 'never'}`));
