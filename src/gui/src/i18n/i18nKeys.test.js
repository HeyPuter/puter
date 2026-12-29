import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import en from './translations/en.js';
import fr from './translations/fr.js';

const guiSrc = join(dirname(fileURLToPath(import.meta.url)), '..');

const sourceFiles = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if ( entry.isDirectory() ) return sourceFiles(path);
    return path.endsWith('.js') && !path.endsWith('.test.js') ? [path] : [];
});

// What someone sees on the way into an account, before they can pick a language.
const signInFiles = [
    ...sourceFiles(join(guiSrc, 'UI/Auth')).filter(file => !file.endsWith('authTestSetup.js')),
    ...[
        'UI/Dashboard/UIDashboard2FASetupDialog.js',
        'UI/UIPermissionDialog.js',
        'UI/UIWindowAuthMe.js',
        'UI/UIWindowCardVerificationRequired.js',
        'UI/UIWindowEmailConfirmationRequired.js',
        'UI/UIWindowLoginInProgress.js',
        'UI/UIWindowNewPassword.js',
        'UI/UIWindowPasswordChangeRequired.js',
        'UI/UIWindowPhoneVerificationRequired.js',
        'UI/UIWindowSaveAccount.js',
        'UI/loginProgressBody.js',
    ].map(file => join(guiSrc, file)),
];

/** Every key a file names: quoted anywhere in it, or built from a template such as `perm_folder_${mode}`. */
const keysIn = source => {
    const keys = [...source.matchAll(/['"`]([\w.-]+)['"`]/g)]
        .map(([, key]) => key)
        .filter(key => Object.hasOwn(en.dictionary, key));
    for ( const [, template] of source.matchAll(/`([a-z][\w.]*_(?:\$\{[^}`]+\}[\w.]*)+)`/g) ) {
        const pattern = new RegExp(`^${template.replaceAll('.', '\\.').replace(/\$\{[^}]+\}/g, '\\w+')}$`);
        keys.push(...Object.keys(en.dictionary).filter(key => pattern.test(key)));
    }
    return keys;
};

/** What a translation has to carry over as it is: placeholders and markup. */
const fixedParts = text => (text.match(/\{\{[^}]+\}\}|%%|%strong%|<[^>]+>/g) ?? []).sort();

describe('i18n keys', () => {
    // A key missing from en.js renders as the raw key, in every locale.
    it('every literal i18n() key in the GUI exists in en.js', () => {
        const missing = [];
        for ( const file of sourceFiles(guiSrc) ) {
            for ( const [, key] of readFileSync(file, 'utf8').matchAll(/\bi18n\(\s*['"]([\w.-]+)['"]/g) ) {
                if ( ! Object.hasOwn(en.dictionary, key) ) missing.push(`${relative(guiSrc, file)}: ${key}`);
            }
        }
        expect(missing).toEqual([]);
    });

    it('filipino dictionary keys exist in en.js', async () => {
        const fil = (await import('./translations/fil.js')).default;
        const missing = Object.keys(fil.dictionary).filter(key => !Object.hasOwn(en.dictionary, key));
        expect(fil.code).toBe('fil');
        expect(fil.name).toBe('Filipino');
        expect(missing).toEqual([]);
    });

    it('every key the sign-in windows use has French', () => {
        const missing = signInFiles.flatMap(file => keysIn(readFileSync(file, 'utf8'))
            .filter(key => ! Object.hasOwn(fr.dictionary, key))
            .map(key => `${relative(guiSrc, file)}: ${key}`));
        expect([...new Set(missing)]).toEqual([]);
    });

    it('finds the keys a window builds from a template', () => {
        expect(keysIn('i18n(`perm_folder_${mode}`)')).toContain('perm_folder_read');
        expect(keysIn('i18n(`${mode}`)')).toEqual([]);
    });

    it('French keeps the placeholders and markup of the English', () => {
        const differing = Object.keys(fr.dictionary).filter(key => Object.hasOwn(en.dictionary, key)
            && `${fixedParts(fr.dictionary[key])}` !== `${fixedParts(en.dictionary[key])}`);
        expect(differing).toEqual([]);
    });
});
