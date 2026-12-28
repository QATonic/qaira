// README version check (defect 9e).
//
// README prose kept naming versions that were no longer current ("v0.5.2
// released" while the package was 0.5.3). READMEs should not hardcode the
// current version at all (link to CHANGELOG.md instead); this check fails a
// release or CI run when a README names a full x.y.z version other than the
// CLI package's. Roadmap names such as "v0.6" (two parts) are not versions of
// this package and are ignored, as are IP addresses.

// A full version: x.y.z with an optional prerelease, not part of a longer
// dotted number (an IP address) and not inside a path or another word.
const VERSION = /(?<![\w./-])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.]*)?)(?!\w|\.\d)/g;

/**
 * Every full version in `text` that is not `version`.
 *
 * @param {string} text README contents.
 * @param {string} version The package version the README may mention.
 * @returns {Array<{ line: number, version: string, text: string }>}
 */
export function findVersionMismatches(text, version) {
  const found = [];
  text.split(/\r?\n/).forEach((lineText, index) => {
    for (const match of lineText.matchAll(VERSION)) {
      const v = match[1].replace(/\.+$/, '');
      if (v !== version) found.push({ line: index + 1, version: v, text: lineText });
    }
  });
  return found;
}
