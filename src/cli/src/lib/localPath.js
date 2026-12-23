// Where a downloaded entry may land on disk.

import nodePath from 'node:path';

import { CLIError } from './errors.js';

/**
 * The local path for `rel`, a remote (`/`-separated) path or name, under
 * `root`. Throws when it would land anywhere but inside `root`.
 *
 * On Windows `\` and a drive prefix are path syntax, while the drive allows
 * both in names, so a segment holding either is refused there.
 *
 * @param {string} root
 * @param {string} rel
 * @param {import('node:path').PlatformPath} [path] - Overridable for tests.
 * @returns {string}
 */
export function localTarget(root, rel, path = nodePath) {
  const refuse = () => {
    throw new CLIError(`'${rel}' cannot be saved inside ${root}.`);
  };
  if (
    path.sep === '\\' &&
    rel.split('/').some((segment) => segment.includes('\\') || /^[a-z]:/i.test(segment))
  ) {
    refuse();
  }
  const base = path.resolve(root);
  const target = path.resolve(base, `./${rel}`);
  const inside = path.relative(base, target);
  if (
    !inside ||
    inside === '..' ||
    inside.startsWith(`..${path.sep}`) ||
    path.isAbsolute(inside)
  ) {
    refuse();
  }
  return target;
}
