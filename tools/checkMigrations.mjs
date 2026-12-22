#!/usr/bin/env node
// Checks the migration files a change touches, before they run on a live
// database:
//
//   node tools/checkMigrations.mjs <base ref> <migrations dir>...
//
// - A file already on the base branch may have run, so its SQL can't change.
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

const sqlOf = (contents) =>
    contents
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*(--|#|\/\/).*$/gm, '')
        .replace(/\s+/g, ' ')
        .trim();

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
    if (status === 'D') continue;
    const contents = readFileSync(path.join(root, file), 'utf8');
    if (status === 'M') {
        const before = git('show', `${mergeBase}:${file}`);
        if (sqlOf(before) !== sqlOf(contents))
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
    if (
        /\bDROP\s+(TABLE|COLUMN|DATABASE)\b|\bRENAME\b|\bTRUNCATE\b/i.test(
            // A scratch table is the file's own.
            sql.replace(/\bDROP\s+TEMPORARY\s+TABLE\b/gi, ''),
        )
    )
        problems.push(
            `${file}: drops or renames something the running version may use`,
        );
    for (const [statement] of sql.matchAll(
        /\b(ALTER\s+TABLE|CREATE\s+(UNIQUE\s+|FULLTEXT\s+)?INDEX)\b[^;]*/gi,
    ))
        if (!/\bALGORITHM\s*=\s*(INSTANT|INPLACE)\b/i.test(statement))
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
