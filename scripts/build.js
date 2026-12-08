import { execFile as cExecFile } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { builtinModules, createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { depVersions, peerDepVersions, use } from './deps.js';
import { base, dst, ownPattern, read, src } from './utils.js';

const execFile = promisify(cExecFile);
// typescript's exports map doesn't expose bin/tsc; locate it via package.json.
const tscPath = join(
  dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
  'bin',
  'tsc',
);

const depPattern = /^[^@][^/]*|^@[^/]*\/[^/]*/;
// Matches bare-specifier `from 'pkg'` and `import 'pkg'` (excludes relative/node: paths)
const importRe = /(?:from|import)\s+['"]([^'"./][^'"]*)['"]/gm;

export default async function build(name, version) {
  let packageName;
  let description;

  try {
    ({ name: packageName } = read('src', name, 'package.json'));
    const readme = (await readFile(src(name, 'Readme.md'))).toString();
    description = readme.match(/^[^#].*$/m)[0].trim();
    await mkdir(dst(name));
    writeFile(dst(name, 'Readme.md'), readme);
  } catch (_) {
    console.warn(`WARN [${name}] no package.json or Readme.md; skipping`);
    return false;
  }

  // ESM compilation with declarations. TypeScript 7 has no stable JS API, so
  // run the tsc CLI. --ignoreConfig: compile only this package's entry point
  // with the options below, not the root tsconfig.json.
  // --preserveSymlinks keeps workspace @graffy/* paths as node_modules/...
  // paths, preventing tsc from emitting their source files into this package's
  // output directory.
  const output = await tsc([
    '--ignoreConfig',
    src(name, 'index.ts'),
    ...['--target', 'es2022'],
    ...['--module', 'nodenext'],
    ...['--moduleResolution', 'nodenext'],
    '--rewriteRelativeImportExtensions',
    '--preserveSymlinks',
    ...['--jsx', 'react-jsx'],
    '--declaration',
    '--skipLibCheck',
    ...['--strict', 'false'],
    '--esModuleInterop',
    ...['--noEmitOnError', 'false'],
    ...['--types', 'node'],
    ...['--pretty', 'false'],
    '--listFiles',
    ...['--outDir', dst(name)],
  ]);

  // --listFiles prints absolute paths, one per line; everything else is
  // diagnostics.
  const pkgSrcPrefix = `${src(name)}/`;
  const lines = output.split('\n');
  const pkgSourceFiles = lines.filter(
    (line) =>
      line.startsWith(pkgSrcPrefix) &&
      /\.tsx?$/.test(line) &&
      !line.endsWith('.d.ts'),
  );
  reportDiags(
    name,
    lines.filter((line) => line.trim() && !isAbsolute(line)),
  );

  // tsc does not rewrite .ts→.js in .d.ts files when rewriteRelativeImportExtensions
  // is set; fix that manually.
  await fixDtsExtensions(dst(name));

  const imports = await scanImports(pkgSourceFiles);
  await writePackageJson(name, packageName, description, version, imports);

  console.log(`INFO [${name}] built`);
  return true;
}

async function fixDtsExtensions(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await fixDtsExtensions(fullPath);
    } else if (entry.name.endsWith('.d.ts')) {
      const content = await readFile(fullPath, 'utf8');
      const fixed = content.replace(
        /(\bfrom\s+['"])(\..*?)\.tsx?(['"]\s*;?)/g,
        '$1$2.js$3',
      );
      if (fixed !== content) await writeFile(fullPath, fixed);
    }
  }
}

async function tsc(args) {
  try {
    const { stdout } = await execFile(process.execPath, [tscPath, ...args], {
      cwd: base,
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    // tsc exits non-zero when there are diagnostics, but still emits
    // (noEmitOnError: false). Report those; rethrow anything else.
    if (typeof error.stdout === 'string' && error.stdout) return error.stdout;
    throw error;
  }
}

function reportDiags(name, lines) {
  // Group continuation lines (indented) with the diagnostic they belong to.
  const diags = [];
  for (const line of lines) {
    if (/^\s/.test(line) && diags.length) {
      diags[diags.length - 1] += `\n${line}`;
    } else {
      diags.push(line);
    }
  }
  for (const diag of diags) {
    // Skip errors from node_modules (cross-package implicit-any noise)
    if (/(^|\/)node_modules\//.test(diag.split('(')[0])) continue;
    if (/: error TS\d+:/.test(diag)) {
      console.error(`ERR  [${name}] ${diag}`);
    } else {
      console.warn(`WARN [${name}] ${diag}`);
    }
  }
}

async function scanImports(sourceFiles) {
  const imports = {};
  for (const file of sourceFiles) {
    const content = await readFile(file, 'utf8');
    importRe.lastIndex = 0;
    let match;
    // biome-ignore lint/suspicious/noAssignInExpressions: This is much more concise than the alternative
    while ((match = importRe.exec(content)) !== null) {
      const spec = match[1];
      const dep = spec.match(depPattern)?.[0];
      if (dep && !builtinModules.includes(dep) && !dep.startsWith('node:')) {
        imports[spec] = true;
      }
    }
  }
  return imports;
}

async function writePackageJson(
  name,
  packageName,
  description,
  version,
  imports,
) {
  let dependencies;
  let peerDependencies;

  Object.keys(imports).forEach((imp) => {
    const dep = imp.match(depPattern)[0];
    use(dep);
    if (peerDepVersions[dep]) {
      peerDependencies = peerDependencies || {};
      peerDependencies[dep] = peerDepVersions[dep];
    } else {
      dependencies = dependencies || {};
      if (ownPattern.test(dep)) {
        dependencies[dep] = version;
      } else if (depVersions[dep]) {
        dependencies[dep] = depVersions[dep];
      } else if (builtinModules.includes(dep) || dep.startsWith('node:')) {
        console.log(`INFO [${name}] ignoring built-in ${dep}`);
      } else {
        console.warn(`WARN [${name}] unversioned package ${dep}`);
        dependencies[dep] = 'x';
      }
    }
  });

  await writeFile(
    dst(name, 'package.json'),
    JSON.stringify(
      {
        name: packageName,
        description,
        author: 'graffy team (https://github.com/usegraffy)',
        version,
        type: 'module',
        main: './index.js',
        types: './index.d.ts',
        repository: {
          type: 'git',
          url: 'git+https://github.com/usegraffy/graffy.git',
        },
        license: 'Apache-2.0',
        dependencies,
        peerDependencies,
      },
      null,
      2,
    ),
  );
}
