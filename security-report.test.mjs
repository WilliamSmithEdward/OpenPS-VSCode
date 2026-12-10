import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditAdvisories, collectMalwareDetections, createReport, inspectMalware, inspectSarif, MALWARE_ENGINES,
  parseClamavVersion, reviewAuditAdvisories, reviewMalwareDetections, reviewSemgrepFindings } from './security-report.mjs';

/** No accepted entries, in place of the repository's own lists, which would be stale against fixtures. */
const none = { semgrep: [], malware: [], npmAudit: [] };

const environment = {
  SCAN_SHA: 'a'.repeat(40),
  SCAN_JOBS: JSON.stringify(Object.fromEntries(['revision', 'codeql', 'semgrep', 'dependencies'].map(name => [name, { result: 'success' }]))),
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'example/repository',
  GITHUB_RUN_ID: '123',
};

/** The Malware scan workflow's jobs, as its report job sees them. */
const malwareEnvironment = {
  ...environment,
  SCAN_JOBS: JSON.stringify(Object.fromEntries(
    ['revision', 'package', 'clamav', 'yara-x'].map(name => [name, { result: 'success' }]))),
};

function malwareReportFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'openps-malware-report-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeMalwareEvidence(join(directory, 'malware'));
  return directory;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'openps-security-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sarif = {
    version: '2.1.0',
    runs: [{ tool: { driver: { name: 'scanner', version: '1' } }, results: [], invocations: [{ executionSuccessful: true }] }],
  };
  const write = (path, data) => writeFileSync(join(directory, path), JSON.stringify(data));
  for (const name of ['codeql-javascript-typescript', 'codeql-actions', 'semgrep', 'dependencies']) {
    mkdirSync(join(directory, name));
    if (name !== 'dependencies') write(`${name}/${name === 'semgrep' ? 'semgrep' : 'results'}.sarif`, sarif);
  }
  write('semgrep/semgrep.json', { results: [], errors: [], paths: { scanned: ['source.ts'] } });
  write('dependencies/npm-audit.json', { auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } });
  return { directory, sarif, write };
}

/** ClamAV's version line, in the ctime form it prints: `Tue Sep  1 06:26:15 2026`. */
function clamavDate(date) {
  const [weekday, day, month, year, time] = date.toUTCString().replace(',', '').split(' ');
  return `${weekday} ${month} ${day.padStart(2, ' ')} ${time} ${year}`;
}

const EICAR_ANCHOR_YARA = '{"path":"/tmp/anchor/eicar.com","rules":[{"identifier":"BINARYALERT_Eicar_Av_Test"}]}\n';

/** Clean evidence from a scan of two files, with both engines proven on the anchor. */
function writeMalwareEvidence(directory, { signaturesAt = new Date() } = {}) {
  mkdirSync(directory, { recursive: true });
  const files = {
    'targets.txt': 'package.json\nsrc/extension.ts\n',
    'empty.txt': 'node_modules/pkg/.npmignore\n',
    'clamav-version.txt': `ClamAV 1.5.4/28138/${clamavDate(signaturesAt)}\n`,
    'clamav-anchor.log': '/anchor/eicar.com: Eicar-Test-Signature FOUND\n',
    'clamav-anchor-exit.txt': '1\n',
    'clamav.log': '\n----------- SCAN SUMMARY -----------\nKnown viruses: 3628083\nScanned files: 2\nInfected files: 0\n',
    'clamav-exit.txt': '0\n',
    'yara-version.txt': 'yara-x-cli 1.25.0\n',
    'yara-anchor.ndjson': EICAR_ANCHOR_YARA,
    'yara-anchor-exit.txt': '0\n',
    'yara.ndjson': '',
    'yara.err': '',
    'yara-exit.txt': '0\n',
    'detections-clamav.json': '[]\n',
    'detections-yara-x.json': '[]\n',
    'yara-pins.json': readFileSync('.github/security/yara.json', 'utf8'),
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content);
  return directory;
}

test('passing evidence records the scanned commit and digests of every raw report', t => {
  const { directory } = fixture(t);
  const report = createReport(directory, environment, 'security', none);
  assert.equal(report.status, 'PASS');
  assert.equal(report.commit, environment.SCAN_SHA);
  assert.equal(report.evidence.length, 5);
  assert.ok(report.evidence.every(file => /^[a-f0-9]{64}$/.test(file.sha256)));
});

test('a passing malware report is written apart from the security report', t => {
  const directory = malwareReportFixture(t);
  const report = createReport(directory, malwareEnvironment, 'malware', none);
  assert.equal(report.status, 'PASS');
  assert.equal(report.evidence.length, 16);
  assert.match(readFileSync(join(directory, 'malware-report.md'), 'utf8'), /^# OpenPS malware report/);
});

test('each engine job judges only its own evidence', t => {
  const directory = malwareFixture(t);
  writeFileSync(join(directory, 'yara-anchor.ndjson'), '');
  assert.equal(inspectMalware(directory, ['clamav']).findings, 0);
  assert.throws(() => inspectMalware(directory, ['yara-x']), /YARA-X did not detect the EICAR test file/);
});

test('even a suppressed note-level finding fails', t => {
  const { directory, sarif, write } = fixture(t);
  sarif.runs[0].results.push({ level: 'note', suppressions: [{ status: 'accepted' }] });
  write('codeql-actions/results.sarif', sarif);
  assert.equal(createReport(directory, environment, 'security', none).status, 'FAIL');
});

for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
  test(`a ${result ?? 'missing'} scanner job cannot pass on clean output`, t => {
    const { directory } = fixture(t);
    const jobs = JSON.parse(environment.SCAN_JOBS);
    jobs.semgrep = { result };
    assert.equal(createReport(directory, { ...environment, SCAN_JOBS: JSON.stringify(jobs) }, 'security', none).status, 'FAIL');
  });
}

test('scanner warnings and unsuccessful invocations fail', t => {
  const { directory, sarif, write } = fixture(t);
  sarif.runs[0].invocations[0].toolExecutionNotifications = [{ level: 'warning' }];
  write('codeql-actions/results.sarif', sarif);
  assert.throws(() => inspectSarif(join(directory, 'codeql-actions')), /warning or error/);
  sarif.runs[0].invocations = [{ executionSuccessful: false }];
  write('codeql-actions/results.sarif', sarif);
  assert.throws(() => inspectSarif(join(directory, 'codeql-actions')), /did not succeed/);
});

test('missing or malformed reports still produce a failing release summary', t => {
  const { directory } = fixture(t);
  rmSync(join(directory, 'codeql-actions/results.sarif'));
  writeFileSync(join(directory, 'semgrep/semgrep.json'), '{broken');
  const report = createReport(directory, environment, 'security', none);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.scanners.filter(scanner => scanner.error).length, 2);
  assert.match(readFileSync(join(directory, 'security-report.md'), 'utf8'), /\*\*FAIL\*\*/);
});

test('empty scans, Semgrep errors and invalid audit evidence fail', t => {
  const { directory, write } = fixture(t);
  write('semgrep/semgrep.json', { results: [], errors: [], paths: { scanned: [] } });
  assert.equal(createReport(directory, environment, 'security', none).status, 'FAIL');
  write('semgrep/semgrep.json', { results: [], errors: [{ type: 'ParseError' }], paths: { scanned: ['source.ts'] } });
  write('dependencies/npm-audit.json', { error: { message: 'registry unavailable' } });
  const report = createReport(directory, environment, 'security', none);
  assert.equal(report.scanners.filter(scanner => scanner.error).length, 2);
});

test('dependency advisories of any severity and absent commit identity fail', t => {
  const { directory, write } = fixture(t);
  write('dependencies/npm-audit.json', {
    auditReportVersion: 2, vulnerabilities: { example: { severity: 'low' } }, metadata: { vulnerabilities: { total: 1 } },
  });
  assert.equal(createReport(directory, environment, 'security', none).status, 'FAIL');
  assert.ok(createReport(directory, { ...environment, SCAN_SHA: '' }, 'security', none).problems.includes('Missing or invalid scanned commit'));
});

/** The audit as npm reports it: one advisory, and the packages that depend on it. */
const MSAL = { source: 1, name: '@azure/msal-node', dependency: '@azure/msal-node', severity: 'high',
  title: 'MSAL Node authorization code flow may disclose parameters', url: 'https://github.com/advisories/GHSA-xcx6-jx8p-x3h5' };
const QS = { source: 2, name: 'qs', dependency: 'qs', severity: 'moderate',
  title: 'qs.stringify throws on a non-callable toString', url: 'https://github.com/advisories/GHSA-6pq8-jhm2-2vcw' };
const acceptedMsal = { advisory: 'GHSA-xcx6-jx8p-x3h5', package: '@azure/msal-node', version: '5.6.0',
  reason: 'Development-only and unused.', reference: 'https://github.com/advisories/GHSA-xcx6-jx8p-x3h5', reviewBy: '2999-12-31' };

function writeAudit(write, { qs = false } = {}) {
  const vulnerabilities = {
    '@azure/msal-node': { name: '@azure/msal-node', severity: 'high', via: [MSAL], nodes: ['node_modules/@azure/msal-node'] },
    '@azure/identity': { name: '@azure/identity', severity: 'high', via: ['@azure/msal-node'], nodes: ['node_modules/@azure/identity'] },
    ...(qs ? { qs: { name: 'qs', severity: 'moderate', via: [QS], nodes: ['node_modules/qs'] } } : {}),
  };
  write('dependencies/npm-audit.json', { auditReportVersion: 2, vulnerabilities,
    metadata: { vulnerabilities: { total: Object.keys(vulnerabilities).length } } });
  write('dependencies/package-lock.json', { lockfileVersion: 3, packages: {
    '': {}, 'node_modules/@azure/msal-node': { version: '5.6.0' }, 'node_modules/@azure/identity': { version: '4.13.2' },
    'node_modules/qs': { version: '6.16.0' } } });
}

test('an accepted advisory passes and is listed, but any other advisory still fails and is named', t => {
  const { directory, write } = fixture(t);
  writeAudit(write);
  const accepted = createReport(directory, environment, 'security', { ...none, npmAudit: [acceptedMsal] });
  assert.equal(accepted.status, 'PASS', accepted.problems.join('; '));
  const audit = accepted.scanners.find(scanner => scanner.name.startsWith('npm audit'));
  assert.deepEqual(audit.reviewed.map(entry => entry.advisory), ['GHSA-xcx6-jx8p-x3h5']);
  assert.match(readFileSync(join(directory, 'security-report.md'), 'utf8'), /Accepted advisory GHSA-xcx6-jx8p-x3h5/);

  writeAudit(write, { qs: true });
  const second = createReport(directory, environment, 'security', { ...none, npmAudit: [acceptedMsal] });
  assert.equal(second.status, 'FAIL');
  assert.ok(second.problems.includes('npm audit (including development tools): 1 finding(s)'));
  assert.ok(second.problems.some(problem => problem.startsWith('qs 6.16.0: GHSA-6pq8-jhm2-2vcw (moderate)')));

  writeAudit(write);
  assert.equal(createReport(directory, environment, 'security', none).status, 'FAIL');
});

test('an advisory is accepted only for the exact advisory, package and version reviewed', () => {
  const found = { advisory: 'GHSA-xcx6-jx8p-x3h5', package: '@azure/msal-node', version: '5.6.0' };
  for (const change of [{ advisory: 'GHSA-6pq8-jhm2-2vcw' }, { package: 'qs' }, { version: '5.6.1' }]) {
    assert.throws(() => reviewAuditAdvisories([found], [{ ...acceptedMsal, ...change }]), /Stale npm audit exception/);
  }
  assert.ok(reviewAuditAdvisories([found], [acceptedMsal])[0].exception);
});

test('an accepted advisory past its review date, or without a reason, fails', () => {
  const found = { advisory: 'GHSA-xcx6-jx8p-x3h5', package: '@azure/msal-node', version: '5.6.0' };
  const entry = { ...acceptedMsal, reviewBy: '2026-12-31' };
  assert.ok(reviewAuditAdvisories([found], [entry], Date.parse('2026-12-31T12:00:00Z'))[0].exception);
  assert.throws(() => reviewAuditAdvisories([found], [entry], Date.parse('2027-01-01T00:00:00Z')), /past its review date/);
  assert.throws(() => reviewAuditAdvisories([found], [{ ...entry, reviewBy: undefined }]), /reviewBy/);
  assert.throws(() => reviewAuditAdvisories([found], [{ ...acceptedMsal, reason: '' }]), /reason and reference/);
});

test('audit entries the lockfile cannot place, or that name an unlisted dependency, fail', () => {
  const lockfile = { packages: { 'node_modules/a': { version: '1.0.0' } } };
  const audit = vulnerabilities => ({ vulnerabilities });
  assert.throws(() => auditAdvisories(audit({ a: { via: [{ ...QS, name: 'a' }], nodes: ['node_modules/b'] } }), lockfile),
    /not in the audited lockfile/);
  assert.throws(() => auditAdvisories(audit({ a: { via: ['b'], nodes: ['node_modules/a'] } }), lockfile), /does not list/);
  assert.throws(() => auditAdvisories(audit({ a: { via: [{ ...QS, name: 'a', url: 'https://example.com' }], nodes: ['node_modules/a'] } }), lockfile),
    /Unreadable advisory/);
});

test('the repository accepts no npm advisories', () => {
  const entries = JSON.parse(readFileSync('.github/security/npm-audit-exceptions.json', 'utf8'));
  assert.deepEqual(entries, []);
});

function reviewedFixture(t) {
  const { directory } = fixture(t);
  const source = 'Write-Output "sample"\n';
  writeFileSync(join(directory, 'script.ps1'), source);
  const finding = { check_id: 'example-rule', path: 'script.ps1', start: { line: 1, col: 1 }, end: { line: 1, col: 12 } };
  const exception = {
    rule: finding.check_id, path: finding.path, start: finding.start, end: finding.end,
    sourceSha256: createHash('sha256').update(source).digest('hex'),
    reason: 'A reviewed fixture script.', reference: 'https://example.com/fixture-review',
  };
  return { directory, source, finding, exception };
}

test('review applies only to the exact rule, location and fixture, preserving other findings', t => {
  const { directory, finding, exception } = reviewedFixture(t);
  const unexpected = [
    { ...finding, check_id: 'another-rule' },
    { ...finding, path: 'another.ps1' },
    { ...finding, start: { line: 2, col: 1 } },
    { ...finding, end: { line: 1, col: 13 } },
  ];
  const reviews = reviewSemgrepFindings([finding, ...unexpected], [exception], directory);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].reason, exception.reason);
  for (const other of unexpected) {
    assert.throws(() => reviewSemgrepFindings([other], [exception], directory), /Stale Semgrep exception/);
  }
});

test('an exception that matches no finding fails, so it cannot accept a later one unreviewed', t => {
  const { directory, exception } = reviewedFixture(t);
  assert.throws(() => reviewSemgrepFindings([], [exception], directory),
    /Stale Semgrep exception\(s\), matching no finding: example-rule at script\.ps1:1:1/);
  const report = createReport(directory, environment, 'security', { ...none, semgrep: [exception] });
  assert.equal(report.status, 'FAIL');
  assert.ok(report.problems.some(problem => problem.startsWith('Semgrep: Stale Semgrep exception')));
});

test('changed fixture content invalidates review even when the finding stays in place', t => {
  const { directory, source, finding, exception } = reviewedFixture(t);
  writeFileSync(join(directory, finding.path), `${source}Invoke-Expression $x\n`);
  assert.throws(() => reviewSemgrepFindings([finding], [exception], directory), /Reviewed fixture changed/);
});

test('Windows line endings preserve review identity, but missing rationale fails', t => {
  const { directory, source, finding, exception } = reviewedFixture(t);
  writeFileSync(join(directory, finding.path), source.replaceAll('\n', '\r\n'));
  assert.equal(reviewSemgrepFindings([finding], [exception], directory).length, 1);
  assert.throws(() => reviewSemgrepFindings([finding], [{ ...exception, reason: '' }], directory), /reason and reference/);
});

function malwareFixture(t, options) {
  const directory = mkdtempSync(join(tmpdir(), 'openps-malware-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return writeMalwareEvidence(directory, options);
}

test('a clean malware scan passes and names the engines and rule release', t => {
  const result = inspectMalware(malwareFixture(t), MALWARE_ENGINES, []);
  assert.equal(result.findings, 0);
  assert.equal(result.scannedFiles, 2);
  assert.equal(result.emptyFiles, 1);
  assert.deepEqual(result.tools.map(tool => tool.name), ['ClamAV', 'YARA-X', 'YARA Forge rules']);
  assert.match(result.tools[0].version, /^1\.5\.4, daily signatures 28138 of /);
});

/*
 * A scanner that loaded no signatures reports every file as clean. Each engine
 * has to detect the EICAR test file first, or its clean result proves nothing.
 */
test('an engine that misses the EICAR anchor fails the scan however clean the rest is', t => {
  const directory = malwareFixture(t);
  writeFileSync(join(directory, 'clamav-anchor.log'), '');
  assert.throws(() => inspectMalware(directory), /ClamAV did not detect the EICAR test file/);
  writeMalwareEvidence(directory);
  writeFileSync(join(directory, 'yara-anchor.ndjson'), '');
  assert.throws(() => inspectMalware(directory), /YARA-X did not detect the EICAR test file/);
});

test('signatures from a quiet publishing stretch still pass', t => {
  const quiet = malwareFixture(t, { signaturesAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) });
  assert.equal(inspectMalware(quiet, ['clamav']).findings, 0);
});

test('skipped files and scanner errors fail', t => {
  const directory = malwareFixture(t);
  writeFileSync(join(directory, 'clamav.log'), 'Scanned files: 1\n');
  assert.throws(() => inspectMalware(directory), /ClamAV scanned 1 of 2 files/);
  writeMalwareEvidence(directory);
  writeFileSync(join(directory, 'clamav-exit.txt'), '2\n');
  assert.throws(() => inspectMalware(directory), /exit code 2/);
  writeMalwareEvidence(directory);
  writeFileSync(join(directory, 'yara.err'), 'error: timeout scanning src/extension.ts\n');
  assert.throws(() => inspectMalware(directory), /YARA-X reported errors/);
});

test('ClamAV prints a padded day of the month, and its version line still parses', () => {
  const parsed = parseClamavVersion('ClamAV 1.5.4/28001/Thu Sep  3 06:26:15 2026\n');
  assert.equal(parsed.daily, 28001);
  assert.equal(new Date(parsed.date).toISOString(), '2026-09-03T06:26:15.000Z');
});

test('a detection fails the report and is named in it, file digest included', t => {
  const directory = malwareReportFixture(t);
  const malware = join(directory, 'malware');
  mkdirSync(join(directory, 'scanned'));
  writeFileSync(join(directory, 'scanned', 'payload.js'), 'not really malware');
  writeFileSync(join(malware, 'clamav.log'), 'scanned/payload.js: Js.Trojan.Example FOUND\nScanned files: 2\n');
  writeFileSync(join(malware, 'yara.ndjson'), '{"path":"scanned/payload.js","rules":[{"identifier":"EXAMPLE_Rule"}]}\n');
  const detections = collectMalwareDetections(malware, directory);
  assert.deepEqual(detections.map(entry => `${entry.engine} ${entry.signature}`), ['ClamAV Js.Trojan.Example', 'YARA-X EXAMPLE_Rule']);
  assert.ok(detections.every(entry => entry.sha256 === createHash('sha256').update('not really malware').digest('hex')));
  const report = createReport(directory, malwareEnvironment, 'malware', none);
  assert.equal(report.status, 'FAIL');
  assert.ok(report.problems.includes('ClamAV and YARA-X malware scan: 2 finding(s)'));
  assert.ok(report.problems.some(problem => problem.startsWith('ClamAV: Js.Trojan.Example in scanned/payload.js (sha256 ')));
});

test('a detection can only be accepted for the exact engine, signature, path and bytes reviewed', () => {
  const detection = { engine: 'YARA-X', signature: 'EXAMPLE_Rule', path: 'node_modules/pkg/index.js', sha256: 'b'.repeat(64) };
  const exception = { ...detection, reason: 'A reviewed false positive.', reference: 'https://example.com/review' };
  assert.ok(reviewMalwareDetections([detection], [exception])[0].exception);
  for (const changed of [{ engine: 'ClamAV' }, { signature: 'OTHER' }, { path: 'node_modules/other.js' }, { sha256: 'c'.repeat(64) }]) {
    assert.throws(() => reviewMalwareDetections([{ ...detection, ...changed }], [exception]), /Stale malware exception/);
  }
  assert.throws(() => reviewMalwareDetections([detection], [{ ...exception, reference: '' }]), /reason and reference/);
});

test('an accepted detection that is gone fails, but only for the engines being judged', t => {
  const exception = { engine: 'YARA-X', signature: 'EXAMPLE_Rule', path: 'node_modules/pkg/index.js', sha256: 'b'.repeat(64),
    reason: 'A reviewed false positive.', reference: 'https://example.com/review' };
  assert.throws(() => reviewMalwareDetections([], [exception]),
    /Stale malware exception\(s\), matching no detection: YARA-X: EXAMPLE_Rule in node_modules\/pkg\/index\.js/);
  // The ClamAV job judges ClamAV alone; the YARA-X entry is checked in its own job and the report.
  assert.deepEqual(reviewMalwareDetections([], [exception], ['clamav']), []);
  const directory = malwareFixture(t);
  assert.throws(() => inspectMalware(directory, ['yara-x'], [exception]), /Stale malware exception/);
  assert.equal(inspectMalware(directory, ['clamav'], [exception]).findings, 0);
  const report = createReport(malwareReportFixture(t), malwareEnvironment, 'malware', { ...none, malware: [exception] });
  assert.equal(report.status, 'FAIL');
  assert.ok(report.problems.some(problem => problem.includes('Stale malware exception')));
});

test('detections outside the scanned tree, and evidence that disagrees with itself, fail', t => {
  const directory = malwareFixture(t);
  writeFileSync(join(directory, 'clamav.log'), '../../etc/passwd: Example FOUND\nScanned files: 2\n');
  assert.throws(() => collectMalwareDetections(directory, directory), /outside the scanned tree/);
  writeMalwareEvidence(directory);
  writeFileSync(join(directory, 'yara.ndjson'), '{"path":"package.json","rules":[{"identifier":"EXAMPLE_Rule"}]}\n');
  assert.throws(() => inspectMalware(directory), /disagree/);
});

test('a malware report needs the VSIX the package job built, release or not', t => {
  const directory = malwareReportFixture(t);
  const jobs = JSON.parse(malwareEnvironment.SCAN_JOBS);
  const release = { ...malwareEnvironment, RELEASE_TAG: 'v1.2.3' };
  assert.equal(createReport(directory, release, 'malware', none).status, 'PASS');
  jobs.package = { result: 'failure' };
  for (const run of [release, malwareEnvironment]) {
    const report = createReport(directory, { ...run, SCAN_JOBS: JSON.stringify(jobs) }, 'malware', none);
    assert.ok(report.problems.includes('package job: failure'), report.problems);
  }
});
