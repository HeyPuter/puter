/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

/** `at fn (location)` or `at location`, either one possibly `async`. */
const FRAME = /^\s+at (?:async )?(?:.+? \((.+)\)|(.+))$/;
/** A real location ends in `:line:col`; `<anonymous>` and `index 0` don't. */
const LINE_AND_COLUMN = /:\d+:\d+$/;

function frameLocation(line: string): string | undefined {
    const match = FRAME.exec(line);
    const location = match?.[1] ?? match?.[2];
    return location && LINE_AND_COLUMN.test(location) ? location : undefined;
}

/** Paths relative to the working directory, which is the repo root in prod. */
function relativePaths(text: string, root: string): string {
    return text.replaceAll(`file://${root}`, '').replaceAll(root, '');
}

/**
 * `path:line:col` of the first stack frame outside Node and `node_modules`,
 * i.e. the line in Puter's own code that threw or called into the failure.
 */
export function sourceLocation(
    stack: string | undefined,
    root = `${process.cwd()}/`,
): string | undefined {
    if (!stack) return undefined;
    for (const line of stack.split('\n')) {
        const location = frameLocation(line);
        if (!location) continue;
        if (location.startsWith('node:')) continue;
        if (location.includes('/node_modules/')) continue;
        return relativePaths(location, root);
    }
    return undefined;
}

/** The stack without Node's internal frames, with repo-relative paths. */
export function readableStack(
    stack: string,
    root = `${process.cwd()}/`,
): string {
    const lines = stack
        .split('\n')
        .filter((line) => !frameLocation(line)?.startsWith('node:'));
    return relativePaths(lines.join('\n'), root);
}
