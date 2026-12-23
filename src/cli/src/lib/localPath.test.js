import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { localTarget } from './localPath.js';

const posix = (rel) => localTarget('/work/dest', rel, path.posix);
const win32 = (rel) => localTarget('C:\\work\\dest', rel, path.win32);

describe('localTarget', () => {
  it('resolves a remote path inside the destination', () => {
    expect(posix('a/b.txt')).toBe('/work/dest/a/b.txt');
    expect(posix('..notes')).toBe('/work/dest/..notes');
    expect(win32('a/b.txt')).toBe('C:\\work\\dest\\a\\b.txt');
  });

  it.each(['../b.txt', 'a/../../b.txt', '..', '.', ''])('refuses %j', (rel) => {
    expect(() => posix(rel)).toThrow('cannot be saved inside');
    expect(() => win32(rel)).toThrow('cannot be saved inside');
  });

  it('keeps an absolute remote path under the destination', () => {
    expect(posix('/etc/hosts')).toBe('/work/dest/etc/hosts');
  });

  it.each(['..\\b.txt', 'a\\b.txt', 'C:b.txt', 'a/D:/b.txt'])(
    'refuses %j on Windows only',
    (rel) => {
      expect(() => win32(rel)).toThrow('cannot be saved inside');
      expect(posix(rel)).toBe(`/work/dest/${rel}`);
    },
  );
});
