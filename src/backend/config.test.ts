import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';

describe('loadConfig origin', () => {
    let dir: string | undefined;

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        if (dir) rmSync(dir, { recursive: true, force: true });
        dir = undefined;
    });

    const load = (override: Record<string, unknown>) => {
        dir = mkdtempSync(path.join(tmpdir(), 'puter-config-'));
        const file = path.join(dir, 'config.json');
        writeFileSync(file, JSON.stringify(override));
        vi.stubEnv('PUTER_CONFIG_PATH', file);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        return loadConfig();
    };

    it('reduces a configured origin to a bare origin', () => {
        expect(load({ origin: 'https://Puter.example:443/' }).origin).toBe(
            'https://puter.example',
        );
    });

    it('keeps a non-default port', () => {
        expect(load({ origin: 'http://puter.localhost:4100/' }).origin).toBe(
            'http://puter.localhost:4100',
        );
    });

    it('refuses to load when PUTER_CONFIG_PATH names a missing file', () => {
        dir = mkdtempSync(path.join(tmpdir(), 'puter-config-'));
        vi.stubEnv('PUTER_CONFIG_PATH', path.join(dir, 'missing.json'));
        vi.spyOn(console, 'log').mockImplementation(() => {});
        expect(() => loadConfig()).toThrow(/PUTER_CONFIG_PATH/);
    });

    it.each([null, '', 'puter.com', 'ftp://puter.com'])(
        'refuses to load with origin %j',
        (origin) => {
            expect(() => load({ origin })).toThrow(/origin/);
        },
    );
});
