import { describe, expect, it } from 'vitest';
import { isHttpError } from '../core/http/HttpError.js';
import type { IConfig, IFileLibraryConfig } from '../types.js';
import {
    assertFileLibraryEnabled,
    fileLibraryFor,
    fileLibrarySwitches,
} from './fileLibrary.js';

const config = (fileLibrary?: IFileLibraryConfig) =>
    ({ fileLibrary }) as IConfig;
const OFF = {
    metadata: false,
    versions: false,
    publicLinks: false,
    uploadLinks: false,
};

describe('fileLibraryFor', () => {
    it('has every part off until it is turned on', () => {
        for (const off of [undefined, {}, { userIds: [1] }]) {
            expect(fileLibraryFor(config(off), 1)).toEqual(OFF);
            expect(fileLibrarySwitches(config(off))).toEqual(OFF);
        }
    });

    it('is the same for everyone without a list, signed in or not', () => {
        const on = config({ metadata: true, publicLinks: true });
        for (const userId of [1, undefined, null]) {
            expect(fileLibraryFor(on, userId)).toEqual({
                ...OFF,
                metadata: true,
                publicLinks: true,
            });
        }
    });

    it('turns only what is on on, and only for the accounts listed', () => {
        const some = config({ versions: true, userIds: [1, 3] });
        expect(fileLibraryFor(some, 3)).toEqual({ ...OFF, versions: true });
        for (const userId of [2, undefined, null]) {
            expect(fileLibraryFor(some, userId)).toEqual(OFF);
        }
        // Listeners and tasks are there for whoever is listed.
        expect(fileLibrarySwitches(some)).toEqual({ ...OFF, versions: true });
    });

    it('is off for everyone with an empty list', () => {
        const none = config({ metadata: true, userIds: [] });
        expect(fileLibraryFor(none, 1)).toEqual(OFF);
        expect(fileLibraryFor(none, undefined)).toEqual(OFF);
    });
});

it('assertFileLibraryEnabled refuses as if nothing were there', () => {
    const some = config({ metadata: true, userIds: [1] });
    const refusal = (...args: Parameters<typeof assertFileLibraryEnabled>) => {
        try {
            assertFileLibraryEnabled(...args);
            return null;
        } catch (err) {
            return isHttpError(err) && [err.statusCode, err.legacyCode];
        }
    };
    expect(refusal(some, 'metadata', 1)).toBeNull();
    expect(refusal(some, 'metadata', 2)).toEqual([404, 'not_enabled']);
    expect(refusal(some, 'versions', 1)).toEqual([404, 'not_enabled']);
});
