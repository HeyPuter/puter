import { describe, expect, it } from 'vitest';
import { readableStack, sourceLocation } from './stack';

const ROOT = '/srv/app/';

const stack = [
    'Error: lock wait timeout',
    '    at Query.onResult (/srv/app/node_modules/mysql2/lib/commands/query.js:90:23)',
    '    at new Promise (<anonymous>)',
    '    at SQLBatcher.flush (/srv/app/packages/puter/src/backend/clients/database/SQLBatcher.ts:212:19)',
    '    at async Promise.all (index 0)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
    '    at async Runner.run (file:///srv/app/extensions/example/run.ts:40:5)',
].join('\n');

describe('sourceLocation', () => {
    it('picks the first frame in our own code, relative to the root', () => {
        expect(sourceLocation(stack, ROOT)).toBe(
            'packages/puter/src/backend/clients/database/SQLBatcher.ts:212:19',
        );
    });

    it('strips file URLs from ESM frames', () => {
        const esm = 'Error: x\n    at file:///srv/app/extensions/a.ts:3:1';
        expect(sourceLocation(esm, ROOT)).toBe('extensions/a.ts:3:1');
    });

    it('reads a bare async frame', () => {
        const bare =
            'Error: x\n    at async file:///srv/app/extensions/a.ts:8:3';
        expect(sourceLocation(bare, ROOT)).toBe('extensions/a.ts:8:3');
    });

    it('returns nothing when every frame is Node or a dependency', () => {
        const library = [
            'Error: x',
            '    at node:internal/timers:5:1',
            '    at fn (/srv/app/node_modules/x/index.js:1:1)',
        ].join('\n');
        expect(sourceLocation(library, ROOT)).toBeUndefined();
        expect(sourceLocation(undefined, ROOT)).toBeUndefined();
    });
});

describe('readableStack', () => {
    it("drops Node's internal frames and shortens paths", () => {
        expect(readableStack(stack, ROOT)).toBe(
            [
                'Error: lock wait timeout',
                '    at Query.onResult (node_modules/mysql2/lib/commands/query.js:90:23)',
                '    at new Promise (<anonymous>)',
                '    at SQLBatcher.flush (packages/puter/src/backend/clients/database/SQLBatcher.ts:212:19)',
                '    at async Promise.all (index 0)',
                '    at async Runner.run (extensions/example/run.ts:40:5)',
            ].join('\n'),
        );
    });

    it('keeps a multi-line message intact', () => {
        const multi =
            'Error: first\nsecond line\n    at fn (/srv/app/a.ts:1:1)';
        expect(readableStack(multi, ROOT)).toBe(
            'Error: first\nsecond line\n    at fn (a.ts:1:1)',
        );
    });
});
