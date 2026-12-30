// scripts/check-release.js
//
// Run by .github/workflows/release.yml before the package is built. Fails when the
// release notes of the version are missing, or when every chosen store already has
// this version (the version bump was forgotten). One store may already have it: that
// happens when a release is repeated because the other store failed.
//
// Environment: PUBLISH, MARKETPLACE, OPEN_VSX ("true" or "false"). Without
// PUBLISH=true only the release notes are checked and nothing is requested.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const { publisher, name, version } = JSON.parse(read('package.json'));
const id = `${publisher}.${name}`;

async function request(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
  if (!response.ok && response.status !== 404) {
    throw new Error(`${url} answered ${response.status}`);
  }
  return response;
}

async function marketplaceHasVersion() {
  const response = await request('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=3.0-preview.1' },
    // filterType 7 = extension identifier; flags 1 = include versions.
    body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: id }] }], flags: 1 }),
  });
  const extension = (await response.json()).results[0].extensions[0];
  return !!extension && extension.versions.some((v) => v.version === version);
}

async function openVsxHasVersion() {
  return (await request(`https://open-vsx.org/api/${publisher}/${name}/${version}`)).ok;
}

async function main() {
  const problems = [];
  const changelogHeadings = read('.adn/CHANGELOG.md').split(/\r?\n/).filter((line) => line.startsWith('## v'));
  if (!changelogHeadings.some((line) => line.split(/\s+/)[1] === `v${version}`)) {
    problems.push(`.adn/CHANGELOG.md has no section "## v${version}".`);
  }
  if (!read('README.md').includes(`**${version}**`)) {
    problems.push(`README.md has no release note "**${version}**".`);
  }

  if (process.env.PUBLISH === 'true') {
    const stores = [];
    if (process.env.MARKETPLACE === 'true') stores.push(['Marketplace', marketplaceHasVersion]);
    if (process.env.OPEN_VSX === 'true') stores.push(['Open VSX', openVsxHasVersion]);
    if (stores.length === 0) problems.push('No store is chosen.');

    const present = await Promise.all(stores.map(([, hasVersion]) => hasVersion()));
    stores.forEach(([store], i) => console.log(`${store}: ${version} is ${present[i] ? 'already there' : 'new'}`));
    if (stores.length > 0 && present.every(Boolean)) {
      problems.push(`Every chosen store already has ${version}. Raise the version first.`);
    }
  }

  problems.forEach((problem) => console.error(`FAIL: ${problem}`));
  if (problems.length > 0) process.exitCode = 1;
  else console.log(`OK: ${id} ${version}`);
}

main().catch((error) => {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
});
