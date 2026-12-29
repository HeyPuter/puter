#!/usr/bin/env node
// Checks the migration files a change touches, before they run on a live
// database:
//
//   node tools/checkMigrations.mjs <base ref> <migrations dir>...
//
// - A file already on the base branch may have run, so its SQL can't change, and
//   it can't be removed or renamed: a new name runs again.
// - A new MySQL file can't drop or rename anything the running version may still
//   read, and every ALTER TABLE or CREATE INDEX names an online ALGORITHM, so
//   the server refuses it instead of locking or copying the table.
// - A new MySQL file defines the procedures it calls: another file may have
//   dropped them.
//
// `-- allow: <reason>` in a new file skips the middle rule for it.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const [base, ...dirs] = process.argv.slice(2);
if (!base || dirs.length === 0) {
    console.error('usage: checkMigrations.mjs <base ref> <migrations dir>...');
    process.exit(2);
}

const git = (...args) => {
    const { status, stdout, stderr } = spawnSync('git', args, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });
    if (status !== 0) {
        console.error(`git ${args.join(' ')} failed:\n${stderr}`);
        process.exit(2);
    }
    return stdout;
};

// Without comments and layout. Strings stay as they are: they hold data, and
// the statements a file prepares. So do MySQL's executable comments.
const sqlOf = (contents) =>
    contents
        .replace(
            /('(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S])*"|`[^`]*`|\/\*![\s\S]*?\*\/)|\/\*[\s\S]*?\*\/|--(?=\s|$)[^\n]*|^[ \t]*#[^\n]*|\s+/gm,
            (_, kept) => kept ?? ' ',
        )
        .trim();

const isEngineFolder = (file) =>
    ['mysql', 'postgres', 'sqlite'].includes(path.basename(path.dirname(file)));

// Never listed under the old scheme, so they never ran anywhere.
const NEVER_RAN = [
    '0027_emulator-app.dbmig.js',
    '0029_emulator_priv.sql',
    '0037_cost.sql',
];

const mergeBase = git('merge-base', base, 'HEAD').trim();
const root = git('rev-parse', '--show-toplevel').trim();
const changed = git(
    'diff',
    '--name-status',
    '--no-renames',
    mergeBase,
    '--',
    ...dirs,
)
    .split('\n')
    .filter((line) => /\.(sql|js)$/.test(line))
    .map((line) => line.split('\t'));

const problems = [];
for (const [status, file] of changed) {
    if (status === 'D') {
        if (isEngineFolder(file) && !NEVER_RAN.includes(path.basename(file)))
            problems.push(
                `${file}: may already have run, so it can't be removed or renamed`,
            );
        continue;
    }
    const contents = readFileSync(path.join(root, file), 'utf8');
    if (status === 'M') {
        const before = git('show', `${mergeBase}:${file}`);
        const same = file.endsWith('.js')
            ? before === contents
            : sqlOf(before) === sqlOf(contents);
        if (!same)
            problems.push(
                `${file}: may already have run; put the change in a new file`,
            );
        continue;
    }

    const isMysql =
        path.basename(path.dirname(file)) === 'mysql' ||
        path.basename(file).startsWith('mysql');
    if (!isMysql) continue;
    const sql = sqlOf(contents);
    for (const [, name] of sql.matchAll(/\bCALL\s+`?(\w+)/gi))
        if (
            !new RegExp(`CREATE\\s+PROCEDURE\\s+\`?${name}\\b`, 'i').test(sql)
        ) {
            problems.push(`${file}: calls ${name}, which it does not define`);
            break;
        }

    if (/^\s*-- allow: \S/m.test(contents)) continue;
    // `DROP <name>` in an ALTER TABLE drops a column too.
    const drops =
        /\bDROP\s+(?!(INDEX|KEY|PRIMARY|FOREIGN|CONSTRAINT|CHECK|DEFAULT|PROCEDURE|FUNCTION|TRIGGER|EVENT|TEMPORARY)\b)/i;
    const renames = [
        ...sql.matchAll(/\bCHANGE\s+(?:COLUMN\s+)?`?(\w+)`?\s+`?(\w+)/gi),
    ].some(([, from, to]) => from.toLowerCase() !== to.toLowerCase());
    if (renames || drops.test(sql) || /\b(RENAME|TRUNCATE)\b/i.test(sql))
        problems.push(
            `${file}: drops or renames something the running version may use`,
        );
    for (const [statement] of sql.matchAll(
        /\b(ALTER\s+TABLE|CREATE\s+((UNIQUE|FULLTEXT|SPATIAL)\s+)?INDEX)\b[^;]*/gi,
    ))
        if (
            !/\bALGORITHM\s*=\s*INSTANT\b/i.test(statement) &&
            !(
                /\bALGORITHM\s*=\s*INPLACE\b/i.test(statement) &&
                /\bLOCK\s*=\s*NONE\b/i.test(statement)
            )
        )
            problems.push(
                `${file}: needs ALGORITHM=INSTANT, or ALGORITHM=INPLACE, LOCK=NONE: ${statement.slice(0, 100)}`,
            );
}

for (const problem of problems)
    console.error(process.env.CI ? `::error::${problem}` : problem);
console.log(
    `${changed.length} migration file(s) changed, ${problems.length} problem(s)`,
);
process.exit(problems.length > 0 ? 1 : 0);
