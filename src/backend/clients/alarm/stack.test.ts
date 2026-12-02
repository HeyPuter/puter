import { describe, expect, it } from 'vitest';
import { readableStack, sourceLocation } from './stack';

const ROOT = '/opt/puter/heyputer/';

const stack = [
    'Error: lock wait timeout',
    '    at Query.onResult (/opt/puter/heyputer/node_modules/mysql2/lib/commands/query.js:90:23)',
    '    at new Promise (<anonymous>)',
    '    at SQLBatcher.flush (/opt/puter/heyputer/packages/puter/src/backend/clients/database/SQLBatcher.ts:212:19)',
    '    at async Promise.all (index 0)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
    '    at async EventsService.publish (file:///opt/puter/heyputer/extensions/jobs/src/run.ts:40:5)',
].join('\n');

describe('sourceLocation', () => {
    it('picks the first frame in our own code, relative to the root', () => {
        expect(sourceLocation(stack, ROOT)).toBe(
            'packages/puter/src/backend/clients/database/SQLBatcher.ts:212:19',
        );
    });

    it('strips file URLs from ESM frames', () => {
        const esm =
            'Error: x\n    at file:///opt/puter/heyputer/extensions/a.ts:3:1';
        expect(sourceLocation(esm, ROOT)).toBe('extensions/a.ts:3:1');
    });

    it('returns nothing when every frame is Node or a dependency', () => {
        const library = [
            'Error: x',
            '    at node:internal/timers:5:1',
            '    at fn (/opt/puter/heyputer/node_modules/x/index.js:1:1)',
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
                '    at async EventsService.publish (extensions/jobs/src/run.ts:40:5)',
            ].join('\n'),
        );
    });

    it('keeps a multi-line message intact', () => {
        const multi =
            'Error: first\nsecond line\n    at fn (/opt/puter/heyputer/a.ts:1:1)';
        expect(readableStack(multi, ROOT)).toBe(
            'Error: first\nsecond line\n    at fn (a.ts:1:1)',
        );
    });
});
