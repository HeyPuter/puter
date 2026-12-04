import { describe, expect, it } from 'vitest';
import { normalizeSubdomain } from './args.js';

describe('normalizeSubdomain', () => {
    it.each([
        ['mysite.puter.site', 'mysite'],
        ['mysite.puter.com', 'mysite'],
        ['my-site.puter.site', 'my-site'],
        ['My-Site.Puter.Site', 'My-Site'],
        [' my-site.puter.site ', 'my-site'],
    ])('strips %j to its label', (value, label) => {
        expect(normalizeSubdomain(value)).toBe(label);
    });

    it.each([
        'my-site',
        '-site.puter.site',
        'site-.puter.site',
        'a.b.puter.site',
        'my-site.example.com',
        'my-site.puter.host',
    ])('passes %j through unchanged', (value) => {
        expect(normalizeSubdomain(value)).toBe(value);
    });

    it('passes non-strings through unchanged', () => {
        expect(normalizeSubdomain(undefined)).toBe(undefined);
        expect(normalizeSubdomain(42)).toBe(42);
    });
});
