// CI tooling only. Findings, scanner failures and missing evidence all fail closed.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function filesIn(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    requireEvidence(!entry.isSymbolicLink(), `Unexpected symbolic link: ${path}`);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

export function inspectSarif(directory) {
  const files = filesIn(directory).filter(path => path.endsWith('.sarif'));
  requireEvidence(files.length > 0, 'Missing SARIF output');
  let findings = 0;
  const tools = [];
  for (const file of files) {
    const data = readJson(file);
    requireEvidence(data.version === '2.1.0' && Array.isArray(data.runs) && data.runs.length > 0,
      'Invalid or empty SARIF runs');
    for (const run of data.runs) {
      requireEvidence(typeof run.tool?.driver?.name === 'string' && Array.isArray(run.results),
        'Missing SARIF tool or results');
      for (const invocation of run.invocations ?? []) {
        requireEvidence(invocation.executionSuccessful === true, 'Scanner invocation did not succeed');
        for (const notification of [
          ...(invocation.toolExecutionNotifications ?? []),
          ...(invocation.toolConfigurationNotifications ?? []),
        ]) {
          requireEvidence(notification.level === 'note' || notification.level === 'none',
            'Scanner reported a warning or error');
        }
      }
      // No severity threshold, suppression or baseline silently accepts a finding.
      findings += run.results.length;
      tools.push({ name: run.tool.driver.name, version: run.tool.driver.semanticVersion ?? run.tool.driver.version ?? 'not reported' });
    }
  }
  return { findings, tools };
}

function findingKey(rule, path, start, end) {
  return JSON.stringify([rule, path, start.line, start.col, end.line, end.col]);
}

export function reviewSemgrepFindings(findings, exceptions, root = process.cwd()) {
  requireEvidence(Array.isArray(exceptions), 'Invalid Semgrep exceptions');
  const reviewed = [];
  for (const finding of findings) {
    const key = findingKey(finding.check_id, finding.path, finding.start, finding.end);
    const exception = exceptions.find(entry => findingKey(entry.rule, entry.path, entry.start, entry.end) === key);
    if (!exception) continue;
    const path = resolve(root, finding.path);
    requireEvidence(!isAbsolute(finding.path) && !relative(root, path).startsWith('..') && path !== resolve(root),
      'Exception path must be inside the repository');
    // Git normalizes line endings; a Windows checkout must have the same identity.
    const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    const digest = createHash('sha256').update(source).digest('hex');
    requireEvidence(digest === exception.sourceSha256, `Reviewed fixture changed: ${finding.path}`);
    requireEvidence(typeof exception.reason === 'string' && exception.reason.length > 0
      && typeof exception.reference === 'string' && exception.reference.length > 0, 'Exception requires a reason and reference');
    reviewed.push({ key, rule: finding.check_id, path: finding.path, sourceSha256: digest,
      reason: exception.reason, reference: exception.reference });
  }
  // An entry nothing matches would accept the next finding to land there unreviewed.
  const stale = exceptions.filter(entry => !reviewed.some(review =>
    review.key === findingKey(entry.rule, entry.path, entry.start ?? {}, entry.end ?? {})));
  requireEvidence(stale.length === 0, `Stale Semgrep exception(s), matching no finding: ${stale
    .map(entry => `${entry.rule} at ${entry.path}:${entry.start?.line}:${entry.start?.col}`).join('; ')}`);
  return reviewed;
}

const SEMGREP_EXCEPTIONS = '.github/security/semgrep-exceptions.json';
const MALWARE_EXCEPTIONS = '.github/security/malware-exceptions.json';
const NPM_AUDIT_EXCEPTIONS = '.github/security/npm-audit-exceptions.json';

function inspectSemgrep(directory, writeReviewedSarif = false, exceptions = readJson(SEMGREP_EXCEPTIONS)) {
  const sarif = inspectSarif(directory);
  const data = readJson(join(directory, 'semgrep.json'));
  requireEvidence(Array.isArray(data.errors) && data.errors.length === 0, 'Semgrep reported scanner errors');
  requireEvidence(Array.isArray(data.results) && data.results.length === sarif.findings,
    'Semgrep JSON and SARIF results disagree');
  requireEvidence(Array.isArray(data.paths?.scanned) && data.paths.scanned.length > 0,
    'Semgrep did not scan any files');
  const reviewed = reviewSemgrepFindings(data.results, exceptions);
  if (writeReviewedSarif) {
    const upload = readJson(join(directory, 'semgrep.sarif'));
    const keys = new Set(data.results.map(finding => findingKey(finding.check_id, finding.path, finding.start, finding.end)));
    for (const run of upload.runs) {
      for (const result of run.results) {
        const location = result.locations?.[0]?.physicalLocation;
        const region = location?.region;
        requireEvidence(region && location.artifactLocation?.uri, 'Missing Semgrep SARIF location');
        const key = findingKey(result.ruleId, location.artifactLocation.uri,
          { line: region.startLine, col: region.startColumn }, { line: region.endLine, col: region.endColumn });
        requireEvidence(keys.delete(key), 'Semgrep JSON and SARIF locations disagree');
        const exception = reviewed.find(entry => entry.key === key);
        if (exception) {
          result.suppressions = [{ kind: 'external', status: 'accepted', justification: `${exception.reason} ${exception.reference}` }];
        }
      }
    }
    requireEvidence(keys.size === 0, 'Missing Semgrep SARIF findings');
    // Keep the raw evidence intact; only the GitHub upload records review status.
    const uploadDirectory = join(directory, '..', 'semgrep-reviewed');
    mkdirSync(uploadDirectory, { recursive: true });
    writeFileSync(join(uploadDirectory, 'semgrep.sarif'), `${JSON.stringify(upload, null, 2)}\n`);
  }
  return { ...sarif, findings: sarif.findings - reviewed.length, reviewed, scannedFiles: data.paths.scanned.length };
}

function readText(directory, name) {
  return readFileSync(join(directory, name), 'utf8');
}

function exitCode(directory, name) {
  const code = Number(readText(directory, name).trim());
  requireEvidence(Number.isInteger(code), `Missing exit code: ${name}`);
  return code;
}

/** `path: Signature FOUND`, one line per infected file. */
export function clamavDetections(log) {
  return log.split('\n').flatMap(line => {
    const match = /^(.+): (\S+) FOUND$/.exec(line.trimEnd());
    return match ? [{ engine: 'ClamAV', signature: match[2], path: match[1] }] : [];
  });
}

/** YARA-X prints one JSON object per matching file, and nothing for a clean one. */
export function yaraDetections(ndjson) {
  return ndjson.split('\n').filter(line => line.trim() !== '').flatMap(line => {
    const record = JSON.parse(line);
    requireEvidence(typeof record.path === 'string' && Array.isArray(record.rules), 'Invalid YARA-X result');
    return record.rules.map(rule => {
      requireEvidence(typeof rule.identifier === 'string', 'Invalid YARA-X rule match');
      return { engine: 'YARA-X', signature: rule.identifier, path: record.path };
    });
  });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `ClamAV 1.5.4/28138/Tue Sep 29 06:26:15 2026`: engine, daily database version and its build time. */
export function parseClamavVersion(text) {
  const match = /^ClamAV (\d+\.\d+\.\d+)\/(\d+)\/\w{3} (\w{3}) +(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4})\s*$/m.exec(text);
  const month = match ? MONTHS.indexOf(match[3]) : -1;
  requireEvidence(match && month >= 0, 'Unreadable ClamAV version');
  const [, engine, daily, , day, hours, minutes, seconds, year] = match;
  return { engine, daily: Number(daily),
    date: Date.UTC(Number(year), month, Number(day), Number(hours), Number(minutes), Number(seconds)) };
}

/**
 * Records every detection with the SHA-256 of the file it was made in.
 *
 * Run where the scanned files are. An accepted detection is bound to the exact
 * bytes that were reviewed, so a changed file needs another review, and the
 * report job can judge the evidence without the files themselves.
 */
export function collectMalwareDetections(directory, root = process.cwd(), engines = MALWARE_ENGINES) {
  return engines.flatMap(engine => {
    const detections = rawDetections(directory, engine).map(detection => {
      const path = resolve(root, detection.path);
      requireEvidence(!isAbsolute(detection.path) && !relative(root, path).startsWith('..'),
        `Detection outside the scanned tree: ${detection.path}`);
      return { ...detection, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
    });
    // One file per engine, since each engine runs in its own job.
    writeFileSync(join(directory, `detections-${engine}.json`), `${JSON.stringify(detections, null, 2)}\n`);
    return detections;
  });
}

/** Each malware engine by the id of the job that runs it. */
export const MALWARE_ENGINES = ['clamav', 'yara-x'];

function rawDetections(directory, engine) {
  return engine === 'clamav'
    ? clamavDetections(readText(directory, 'clamav.log'))
    : yaraDetections(readText(directory, 'yara.ndjson'));
}

/** The name each engine's detections carry. */
const ENGINE_NAMES = { clamav: 'ClamAV', 'yara-x': 'YARA-X' };

/**
 * Pairs each detection with its accepted entry. An entry for one of the
 * engines judged here that matches no detection is stale and fails, since it
 * would accept the next detection to arrive with those bytes unreviewed.
 */
export function reviewMalwareDetections(detections, exceptions, engines = MALWARE_ENGINES) {
  requireEvidence(Array.isArray(exceptions), 'Invalid malware exceptions');
  const reviewed = detections.map(detection => {
    const exception = exceptions.find(entry => entry.engine === detection.engine && entry.signature === detection.signature
      && entry.path === detection.path && entry.sha256 === detection.sha256);
    if (exception) {
      requireEvidence(typeof exception.reason === 'string' && exception.reason.length > 0
        && typeof exception.reference === 'string' && exception.reference.length > 0, 'Exception requires a reason and reference');
    }
    return { ...detection, exception };
  });
  const judged = engines.map(engine => ENGINE_NAMES[engine]);
  const stale = exceptions.filter(entry => judged.includes(entry.engine)
    && !reviewed.some(review => review.exception === entry));
  requireEvidence(stale.length === 0, `Stale malware exception(s), matching no detection: ${stale
    .map(entry => `${entry.engine}: ${entry.signature} in ${entry.path} (sha256 ${entry.sha256})`).join('; ')}`);
  return reviewed;
}

// freshclam fetches and verifies the signatures before each scan, and the scan
// fails if it cannot. Their age is not judged: ClamAV can go days without
// publishing, and an up-to-date database is still current.
function inspectClamav(directory, targets) {
  // Each engine proves itself on the EICAR test file before its clean result counts.
  requireEvidence(exitCode(directory, 'clamav-anchor-exit.txt') === 1
    && clamavDetections(readText(directory, 'clamav-anchor.log')).some(entry => entry.signature === 'Eicar-Test-Signature'),
  'ClamAV did not detect the EICAR test file');
  const clamavExit = exitCode(directory, 'clamav-exit.txt');
  requireEvidence(clamavExit === 0 || clamavExit === 1, `ClamAV scan failed with exit code ${clamavExit}`);
  const scanned = Number(/^Scanned files: (\d+)$/m.exec(readText(directory, 'clamav.log'))?.[1]);
  requireEvidence(scanned === targets.length, `ClamAV scanned ${Number.isNaN(scanned) ? 'an unknown number' : scanned} of ${targets.length} files`);
  const version = parseClamavVersion(readText(directory, 'clamav-version.txt'));
  return [{ name: 'ClamAV', version: `${version.engine}, daily signatures ${version.daily} of ${new Date(version.date).toISOString()}` }];
}

function inspectYara(directory) {
  requireEvidence(exitCode(directory, 'yara-anchor-exit.txt') === 0
    && yaraDetections(readText(directory, 'yara-anchor.ndjson')).some(entry => /eicar/i.test(entry.signature)),
  'YARA-X did not detect the EICAR test file');
  requireEvidence(exitCode(directory, 'yara-exit.txt') === 0, 'YARA-X scan failed');
  requireEvidence(readText(directory, 'yara.err').trim() === '', 'YARA-X reported errors');
  const pins = readJson(join(directory, 'yara-pins.json'));
  return [
    { name: 'YARA-X', version: readText(directory, 'yara-version.txt').trim() },
    { name: 'YARA Forge rules', version: `${pins.yara_forge.release} ${pins.yara_forge.asset} sha256:${pins.yara_forge.sha256}` },
  ];
}

/** Judges the evidence of the engines named, both by default. */
export function inspectMalware(directory, engines = MALWARE_ENGINES, exceptions = readJson(MALWARE_EXCEPTIONS)) {
  const targets = readText(directory, 'targets.txt').split('\n').filter(Boolean);
  requireEvidence(targets.length > 0, 'The malware scan listed no files');
  // Recorded rather than scanned: an empty file has nothing to match.
  const empty = readText(directory, 'empty.txt').split('\n').filter(Boolean);
  const tools = engines.flatMap(engine => engine === 'clamav' ? inspectClamav(directory, targets) : inspectYara(directory));

  const detections = engines.flatMap(engine => {
    const recorded = readJson(join(directory, `detections-${engine}.json`));
    requireEvidence(Array.isArray(recorded) && recorded.length === rawDetections(directory, engine).length,
      'Malware detections and raw results disagree');
    return recorded;
  });
  const reviewed = reviewMalwareDetections(detections, exceptions, engines);
  const unexpected = reviewed.filter(entry => !entry.exception);
  return {
    findings: unexpected.length,
    details: unexpected.map(entry => `${entry.engine}: ${entry.signature} in ${entry.path} (sha256 ${entry.sha256})`),
    reviewed: reviewed.filter(entry => entry.exception).map(entry => ({ path: entry.path, signature: entry.signature,
      engine: entry.engine, sha256: entry.sha256, reason: entry.exception.reason, reference: entry.exception.reference })),
    scannedFiles: targets.length,
    emptyFiles: empty.length,
    tools,
  };
}

const ADVISORY_ID = /\/(GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})$/;

/**
 * One entry per advisory and installed copy of the package it names. A
 * package listed only because it depends on another (`via` names a package,
 * not an advisory) adds none: the advisory is judged where it is reported.
 */
export function auditAdvisories(audit, lockfile) {
  requireEvidence(lockfile?.packages && typeof lockfile.packages === 'object', 'Missing or invalid audited lockfile');
  return Object.entries(audit.vulnerabilities).flatMap(([name, vulnerability]) => {
    requireEvidence(Array.isArray(vulnerability.via) && vulnerability.via.length > 0
      && Array.isArray(vulnerability.nodes) && vulnerability.nodes.length > 0, `Invalid npm audit entry: ${name}`);
    const versions = vulnerability.nodes.map(node => {
      const version = lockfile.packages[node]?.version;
      requireEvidence(typeof version === 'string', `${node} is not in the audited lockfile`);
      return version;
    });
    return vulnerability.via.flatMap(via => {
      if (typeof via === 'string') {
        requireEvidence(Object.hasOwn(audit.vulnerabilities, via), `${name} depends on ${via}, which the audit does not list`);
        return [];
      }
      const advisory = ADVISORY_ID.exec(via?.url ?? '')?.[1];
      requireEvidence(advisory && via.name === name, `Unreadable advisory for ${name}`);
      return [...new Set(versions)].map(version => ({ advisory, package: name, version, severity: via.severity, title: via.title }));
    });
  });
}

/**
 * Pairs each advisory with its accepted entry: the exact advisory, package
 * and version reviewed, until its review date. An entry that matches nothing
 * is stale and fails, since it would accept that advisory unreviewed if the
 * package came back.
 */
export function reviewAuditAdvisories(advisories, exceptions, now = Date.now()) {
  requireEvidence(Array.isArray(exceptions), 'Invalid npm audit exceptions');
  for (const entry of exceptions) {
    requireEvidence(typeof entry.reason === 'string' && entry.reason.length > 0
      && typeof entry.reference === 'string' && entry.reference.length > 0, 'Exception requires a reason and reference');
    const reviewBy = Date.parse(`${entry.reviewBy}T23:59:59Z`);
    requireEvidence(/^\d{4}-\d\d-\d\d$/.test(entry.reviewBy ?? '') && !Number.isNaN(reviewBy), 'Exception requires a reviewBy date');
    requireEvidence(now <= reviewBy, `Accepted advisory ${entry.advisory} in ${entry.package} ${entry.version} is past its review date, ${entry.reviewBy}`);
  }
  const reviewed = advisories.map(found => ({ ...found, exception: exceptions.find(entry => entry.advisory === found.advisory
    && entry.package === found.package && entry.version === found.version) }));
  const stale = exceptions.filter(entry => !reviewed.some(review => review.exception === entry));
  requireEvidence(stale.length === 0, `Stale npm audit exception(s), matching no advisory: ${stale
    .map(entry => `${entry.advisory} in ${entry.package} ${entry.version}`).join('; ')}`);
  return reviewed;
}

function inspectAudit(directory, exceptions = readJson(NPM_AUDIT_EXCEPTIONS), now = Date.now()) {
  const data = readJson(join(directory, 'npm-audit.json'));
  const total = data.metadata?.vulnerabilities?.total;
  requireEvidence(!data.error && data.auditReportVersion === 2 && Number.isInteger(total) && total >= 0
    && data.vulnerabilities && typeof data.vulnerabilities === 'object', 'Missing or invalid npm audit evidence');
  requireEvidence(Object.keys(data.vulnerabilities).length === total, 'Inconsistent npm vulnerability count');
  const advisories = total === 0 ? [] : auditAdvisories(data, readJson(join(directory, 'package-lock.json')));
  const reviewed = reviewAuditAdvisories(advisories, exceptions, now);
  const unexpected = reviewed.filter(entry => !entry.exception);
  return {
    findings: unexpected.length,
    details: unexpected.map(entry => `${entry.package} ${entry.version}: ${entry.advisory} (${entry.severity}) ${entry.title}`),
    reviewed: reviewed.filter(entry => entry.exception).map(entry => ({
      label: `Accepted advisory ${entry.advisory} in \`${entry.package}\` ${entry.version}, review by ${entry.exception.reviewBy}`,
      advisory: entry.advisory, package: entry.package, version: entry.version,
      reason: entry.exception.reason, reference: entry.exception.reference, reviewBy: entry.exception.reviewBy })),
    tools: [{ name: 'npm audit', version: 'Node 22 bundled npm' }],
  };
}

/*
 * The Security and Malware scan workflows each write one report: which jobs
 * must have succeeded, what judges their evidence, and what the report says.
 */
const REPORTS = {
  security: {
    title: 'OpenPS security report',
    file: 'security-report',
    jobs: ['revision', 'codeql', 'semgrep', 'dependencies'],
    scanners: [
      ['CodeQL JavaScript/TypeScript', 'codeql-javascript-typescript', inspectSarif],
      ['CodeQL GitHub Actions', 'codeql-actions', inspectSarif],
      ['Semgrep', 'semgrep', (directory, exceptions) => inspectSemgrep(directory, false, exceptions.semgrep)],
      ['npm audit (including development tools)', 'dependencies', (directory, exceptions) => inspectAudit(directory, exceptions.npmAudit)],
    ],
    scope: () => ['Scope: CodeQL security-extended for JavaScript/TypeScript and GitHub Actions; Semgrep Community Edition p/security-audit and p/secrets; npm lockfile audit including development tools. Semgrep registry rules and vulnerability advisories are fetched at scan time. Generated output and dependencies are excluded from source scanning. The malware scan of the checkout and the VSIX has its own report.', ''],
    subject: 'commit',
  },
  malware: {
    title: 'OpenPS malware report',
    file: 'malware-report',
    // The package job builds the VSIX both engines scan, which in a release
    // is the file the release ships.
    jobs: ['revision', 'package', ...MALWARE_ENGINES],
    scanners: [['ClamAV and YARA-X malware scan', 'malware',
      (directory, exceptions) => inspectMalware(directory, MALWARE_ENGINES, exceptions.malware)]],
    scope: tag => [
      'Scope: ClamAV and YARA-X with the YARA Forge full rule set over the checkout, its installed dependencies and the VSIX. ClamAV signatures are fetched at scan time; the YARA-X engine and YARA Forge release are pinned by SHA-256.', '',
      `VSIX: ${tag ? 'the asset attached to the release, checked against the digest GitHub records for it' : 'built from the scanned commit'}. Each malware engine must detect the EICAR test file before its clean result counts.`, '',
    ],
    subject: 'commit and VSIX',
  },
};

/**
 * `exceptions` replaces the repository's accepted lists, `{ semgrep, malware, npmAudit }`;
 * a list left out is read from .github/security/.
 */
export function createReport(directory, environment, kind = 'security', exceptions = {}) {
  const spec = REPORTS[kind];
  mkdirSync(directory, { recursive: true });
  const problems = [];
  let jobs = {};
  try {
    jobs = JSON.parse(environment.SCAN_JOBS ?? '{}');
    for (const name of spec.jobs) {
      requireEvidence(jobs[name]?.result === 'success', `${name} job: ${jobs[name]?.result ?? 'missing'}`);
    }
  } catch (error) {
    problems.push(error.message);
  }
  const sha = environment.SCAN_SHA ?? '';
  if (!/^[a-f0-9]{40}$/.test(sha)) problems.push('Missing or invalid scanned commit');

  const scanners = spec.scanners.map(([name, folder, inspect]) => {
    try {
      const result = inspect(join(directory, folder), exceptions);
      if (result.findings > 0) problems.push(`${name}: ${result.findings} finding(s)`, ...(result.details ?? []));
      return { name, ...result };
    } catch (error) {
      problems.push(`${name}: ${error.message}`);
      return { name, findings: null, error: error.message };
    }
  });

  const evidence = filesIn(directory)
    .filter(path => ![`${spec.file}.md`, `${spec.file}.json`].includes(relative(directory, path)))
    .map(path => ({
      path: relative(directory, path).replaceAll('\\', '/'),
      sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
    }));
  const report = {
    status: problems.length === 0 ? 'PASS' : 'FAIL',
    commit: sha,
    tag: environment.RELEASE_TAG || null,
    generatedAt: new Date().toISOString(),
    run: `${environment.GITHUB_SERVER_URL}/${environment.GITHUB_REPOSITORY}/actions/runs/${environment.GITHUB_RUN_ID}`,
    jobs,
    scanners,
    problems,
    evidence,
  };
  const markdown = [
    `# ${spec.title}`, '',
    `Result: **${report.status}**`, '',
    `Commit: \`${sha}\``, '',
    `Release: ${report.tag ?? 'not a release scan'}`, '',
    `Generated: ${report.generatedAt}`, '',
    `[Workflow run](${report.run})`, '',
    '| Analysis | Unexpected findings | Reviewed exceptions |', '| --- | --- | --- |',
    ...scanners.map(scanner => `| ${scanner.name} | ${scanner.findings ?? 'Unavailable (failed)'} | ${scanner.reviewed?.length ?? 0} |`), '',
    ...problems.map(problem => `- ${problem.replaceAll('\n', ' ')}`), '',
    ...scanners.flatMap(scanner => (scanner.reviewed ?? []).map(entry =>
      `- ${entry.label ?? `Reviewed false positive in \`${entry.path}\``}: ${entry.reason} [Reference](${entry.reference})`)), '',
    'Policy: every unexpected finding fails, regardless of severity. The only exceptions are the exact reviewed findings listed above, matched against file content hashes or, for an advisory, the exact package version and advisory ID until its review date. An accepted entry that matches no finding, scanner failures, warnings, skipped jobs and missing or malformed evidence fail the gate.', '',
    ...spec.scope(report.tag),
    `Raw results and their SHA-256 digests accompany this report. It records the checks performed on the named ${spec.subject}; it is not an audit or a certification. A passing scan does not prove the absence of vulnerabilities or malware.`, '',
  ].join('\n');
  writeFileSync(join(directory, `${spec.file}.json`), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(directory, `${spec.file}.md`), markdown);
  if (environment.GITHUB_STEP_SUMMARY) appendFileSync(environment.GITHUB_STEP_SUMMARY, markdown);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [, , command, directory] = process.argv;
    requireEvidence(directory, 'Usage: node security-report.mjs <sarif|semgrep|clamav|yara-x|report|malware-report> <directory>');
    if (command === 'sarif') {
      const { findings } = inspectSarif(directory);
      requireEvidence(findings === 0, `${findings} security finding(s)`);
    } else if (command === 'semgrep') {
      const { findings, reviewed } = inspectSemgrep(directory, true);
      console.log(`Semgrep: ${findings} unexpected finding(s), ${reviewed.length} reviewed false positive(s)`);
      requireEvidence(findings === 0, `${findings} unexpected Semgrep finding(s)`);
    } else if (MALWARE_ENGINES.includes(command)) {
      collectMalwareDetections(directory, process.cwd(), [command]);
      const { findings, details, reviewed, scannedFiles, emptyFiles } = inspectMalware(directory, [command]);
      console.log(`Malware scan (${command}): ${scannedFiles} files and ${emptyFiles} empty, ${findings} unexpected detection(s), ${reviewed.length} reviewed`);
      for (const detail of details) console.error(detail);
      requireEvidence(findings === 0, `${findings} unexpected malware detection(s)`);
    } else if (command === 'report' || command === 'malware-report') {
      const kind = command === 'report' ? 'security' : 'malware';
      const report = createReport(directory, process.env, kind);
      console.log(`${kind === 'security' ? 'Security' : 'Malware'} report: ${report.status}`);
      process.exitCode = report.status === 'PASS' ? 0 : 1;
    } else {
      throw new Error(`Unknown command: ${command}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
