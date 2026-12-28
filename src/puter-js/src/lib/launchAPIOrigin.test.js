import { describe, expect, it } from 'vitest';
import { isSameOrigin, usesDefaultAPIOnly } from './launchAPIOrigin.js';

describe('usesDefaultAPIOnly', () => {
    it('covers the hosts Puter serves its own apps from', () => {
        expect(usesDefaultAPIOnly('console.puter.com')).toBe(true);
        expect(usesDefaultAPIOnly('terminal.puter.com.')).toBe(true);
    });

    it('leaves out apps that self-hosted installs launch', () => {
        expect(usesDefaultAPIOnly('code.puter.com')).toBe(false);
        expect(usesDefaultAPIOnly('some-app.puter.site')).toBe(false);
        expect(usesDefaultAPIOnly('console.puter.com.example.com')).toBe(false);
        expect(usesDefaultAPIOnly(undefined)).toBe(false);
    });
});

describe('isSameOrigin', () => {
    it('compares origins, not strings', () => {
        const api = 'https://api.puter.com';
        expect(isSameOrigin('https://API.puter.com:443/', api)).toBe(true);
        expect(isSameOrigin('https://api.puter.com@example.com', api)).toBe(false);
        expect(isSameOrigin('http://api.puter.com', api)).toBe(false);
        expect(isSameOrigin('api.puter.com', api)).toBe(false);
    });
});
