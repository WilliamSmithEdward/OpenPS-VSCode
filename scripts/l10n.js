// Writes l10n/bundle.l10n.json, the English text of every runtime message.
// With --check it writes nothing and fails when the bundle is out of date.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const bundle = path.join(root, 'l10n', 'bundle.l10n.json');
const literal = String.raw`'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"`;

function unquote(quoted) {
  return quoted.slice(1, -1).replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] ?? c);
}

const messages = new Set();
const problems = [];
const srcDir = path.join(root, 'src');
if (fs.existsSync(srcDir)) {
  for (const name of fs.readdirSync(srcDir).filter((file) => file.endsWith('.ts')).sort()) {
    const text = fs.readFileSync(path.join(srcDir, name), 'utf8');
    const line = (at) => text.slice(0, at).split('\n').length;
    for (const call of text.matchAll(/l10n\.t\(\s*/g)) {
      const at = call.index + call[0].length;
      const found = new RegExp(`^(?:${literal})(?=\\s*[,)])`).exec(text.slice(at));
      if (found) {
        messages.add(unquote(found[0]));
      } else if (!/^(?:row\.group\.label|row\.action\.label|row\.action\.tip|action\.label|row\.label|row\.tip)\)/.test(text.slice(at))) {
        problems.push(`${name}:${line(at)}: vscode.l10n.t is given something other than a string literal or a launchpad label`);
      }
    }
    if (name === 'launchpad.ts') {
      const start = text.indexOf('export const GROUPS');
      const end = text.indexOf('\ntype Row =', start);
      const groupsSlice = start >= 0 ? text.slice(start, end > start ? end : undefined) : text;
      for (const label of groupsSlice.matchAll(new RegExp(`\\b(?:label|tip): (${literal})`, 'g'))) {
        messages.add(unquote(label[1]));
      }
    }
  }
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}

const sorted = Object.fromEntries([...messages].sort().map((message) => [message, message]));
const written = `${JSON.stringify(sorted, null, 2)}\n`;

function fixed(text) {
  return [...text.matchAll(/\{\d+\}|\]\([^)]*\)|`[^`]*`|#openps\.[\w.]+#/g)].map((match) => match[0]).sort();
}

function translationProblems(english, name) {
  const found = [];
  const review = path.join(root, 'l10n-review');
  const places = [path.dirname(english), ...(fs.existsSync(review) ? fs.readdirSync(review, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(review, entry.name)) : [])];
  const source = JSON.parse(fs.readFileSync(english, 'utf8'));
  for (const folder of places) {
    for (const file of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
      if (!new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[\\w-]+\\.json$`).test(file)) {
        continue;
      }
      const where = path.relative(root, path.join(folder, file));
      const translated = JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8'));
      for (const key of Object.keys(source)) {
        if (!(key in translated)) {
          found.push(`${where}: no translation of ${JSON.stringify(key)}`);
        } else if (JSON.stringify(fixed(source[key])) !== JSON.stringify(fixed(translated[key]))) {
          found.push(`${where}: ${JSON.stringify(key)} changes ${JSON.stringify(fixed(source[key]))} to ${JSON.stringify(fixed(translated[key]))}`);
        }
      }
      for (const key of Object.keys(translated).filter((key) => !(key in source))) {
        found.push(`${where}: ${JSON.stringify(key)} is not in the English`);
      }
    }
  }
  return found;
}

if (process.argv.includes('--check')) {
  const current = fs.existsSync(bundle) ? fs.readFileSync(bundle, 'utf8') : '';
  if (current !== written) {
    console.error('l10n/bundle.l10n.json is out of date: run npm run l10n');
    process.exit(1);
  }
  const translations = [...translationProblems(bundle, 'bundle.l10n'), ...translationProblems(path.join(root, 'package.nls.json'), 'package.nls')];
  if (translations.length) {
    console.error(translations.join('\n'));
    process.exit(1);
  }
} else {
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(bundle, written);
  console.log(`${messages.size} messages in l10n/bundle.l10n.json`);
}
