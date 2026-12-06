import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { skipUnlessEnv } from '../src/backend/testEnv.ts';

const preload = new URL('./futureClock.mjs', import.meta.url).href;
const runner = fileURLToPath(new URL('./futureClockRun.mjs', import.meta.url));
const DAY_MS = 86_400_000;
const TOLERANCE_MS = 60_000;

const runChild = (script, days) => {
    const env = { ...process.env, NODE_OPTIONS: '' };
    delete env.PUTER_TEST_FUTURE_CLOCK_DAYS;
    if (days !== undefined) env.PUTER_TEST_FUTURE_CLOCK_DAYS = days;
    const out = execFileSync(
        process.execPath,
        ['--import', preload, '-e', script],
        { env, encoding: 'utf8', stdio: 'pipe' },
    );
    return JSON.parse(out);
};

describe('futureClock preload', () => {
    it('moves Date.now(), new Date() and Date() ahead by the configured days', () => {
        const out = runChild(
            `const real = performance.timeOrigin + performance.now();
            console.log(JSON.stringify({
                real,
                now: Date.now(),
                constructed: new Date().getTime(),
                called: Date.parse(Date()),
            }));`,
            '365',
        );
        const expected = out.real + 365 * DAY_MS;
        expect(Math.abs(out.now - expected)).toBeLessThan(TOLERANCE_MS);
        expect(Math.abs(out.constructed - expected)).toBeLessThan(TOLERANCE_MS);
        expect(Math.abs(out.called - expected)).toBeLessThan(TOLERANCE_MS);
    });

    it('dates from new Date() and structuredClone() are instances of Date', () => {
        const out = runChild(
            `console.log(JSON.stringify({
                cloned: structuredClone(new Date()) instanceof Date,
                constructed: new Date() instanceof Date,
                clonedConstructor: structuredClone(new Date()).constructor === Date,
                constructor: new Date().constructor === Date,
            }));`,
            '365',
        );
        expect(out).toEqual({
            cloned: true,
            constructed: true,
            clonedConstructor: true,
            constructor: true,
        });
    });

    it('leaves explicit dates and the static helpers unchanged', () => {
        const out = runChild(
            `console.log(JSON.stringify({
                epoch: new Date(0).getTime(),
                utc: Date.UTC(2020, 0, 1),
                parsed: Date.parse('2020-01-01T00:00:00Z'),
                called: typeof Date(),
            }));`,
            '365',
        );
        expect(out).toEqual({
            epoch: 0,
            utc: 1577836800000,
            parsed: 1577836800000,
            called: 'string',
        });
    });

    it('does nothing when the variable is unset', () => {
        const out = runChild(
            `console.log(JSON.stringify({
                real: performance.timeOrigin + performance.now(),
                now: Date.now(),
            }));`,
            undefined,
        );
        expect(Math.abs(out.now - out.real)).toBeLessThan(TOLERANCE_MS);
    });

    it.each(['', 'abc', '0'])('rejects "%s" as a number of days', (value) => {
        expect(() => runChild('', value)).toThrow(
            'PUTER_TEST_FUTURE_CLOCK_DAYS must be a positive whole number of days',
        );
    });
});

describe('future-clock runner', () => {
    it('fails when a path it covers is missing', () => {
        const cwd = mkdtempSync(path.join(tmpdir(), 'future-clock-'));
        try {
            expect(() =>
                execFileSync(process.execPath, [runner], {
                    cwd,
                    stdio: 'pipe',
                    encoding: 'utf8',
                    env: { ...process.env, NODE_OPTIONS: '' },
                }),
            ).toThrow('future-clock run: no such path');
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    });
});

describe.skipIf(skipUnlessEnv('PUTER_TEST_FUTURE_CLOCK_DAYS'))(
    'future-clock run',
    () => {
        it('runs the test workers with Date ahead of the real clock', () => {
            const days = Number(process.env.PUTER_TEST_FUTURE_CLOCK_DAYS);
            const shift =
                Date.now() - (performance.timeOrigin + performance.now());
            expect(Math.abs(shift - days * DAY_MS)).toBeLessThan(TOLERANCE_MS);
        });
    },
);
