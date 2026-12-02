'use strict';

// Reads CHANGELOG.md: "## <version>" headings, each followed by "- " bullet lines.
// Used by the app ("What's new") and by scripts/changelog.js in the release workflow.

function parse(text) {
  const sections = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      current = { version: heading[1], items: [] };
      sections.push(current);
    } else if (current && /^[-*]\s+/.test(line)) {
      current.items.push(line.replace(/^[-*]\s+/, ''));
    } else if (current && line && current.items.length) {
      // Wrapped bullet: continue the previous item.
      current.items[current.items.length - 1] += ` ${line}`;
    }
  }
  return sections;
}

// Compare dotted numeric versions (2026.1202.1). Non-numeric versions sort lowest.
function compare(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return 0;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

// Sections released after `since`, up to and including `current`, newest first.
function between(sections, since, current) {
  return sections.filter(
    (s) => s.version !== 'Unreleased' && s.items.length && compare(s.version, since) > 0 && compare(s.version, current) <= 0
  );
}

// Turn the "Unreleased" heading into the version being released.
function stamp(text, version) {
  if (!/^##\s+Unreleased\s*$/m.test(text)) throw new Error('CHANGELOG.md has no "## Unreleased" section.');
  return text.replace(/^##\s+Unreleased\s*$/m, `## Unreleased\n\n## ${version}`);
}

module.exports = { parse, compare, between, stamp };
