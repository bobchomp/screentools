'use strict';

// Used by the Release workflow.
//   node scripts/changelog.js stamp <version>   rename "Unreleased" to <version> in CHANGELOG.md
//   node scripts/changelog.js notes <version>   print that version's notes as Markdown bullets

const fs = require('fs');
const path = require('path');
const { parse, stamp } = require('../src/main/changelog');

const file = path.join(__dirname, '..', 'CHANGELOG.md');
const [command, version] = process.argv.slice(2);

if (!version) {
  console.error('Usage: node scripts/changelog.js <stamp|notes> <version>');
  process.exit(2);
}

const text = fs.readFileSync(file, 'utf8');

if (command === 'stamp') {
  fs.writeFileSync(file, stamp(text, version));
} else if (command === 'notes') {
  const section = parse(text).find((s) => s.version === version);
  process.stdout.write(section ? section.items.map((i) => `- ${i}`).join('\n') + '\n' : '');
} else {
  console.error(`Unknown command: ${command}`);
  process.exit(2);
}
