import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// Only these paths: the preload moves JavaScript's Date, not SQL time or the
// Date header Node adds to HTTP responses, so tests that compare the two fail.
const paths = [
    'tools/futureClock.test.mjs',
    'src/backend/drivers/ai/',
    'src/backend/controllers/puterai/',
    'src/backend/stores/metering/',
    'src/backend/util/',
    'extensions/',
];

const missing = paths.filter((path) => !existsSync(path));
if (missing.length) {
    console.error(`future-clock run: no such path: ${missing.join(', ')}`);
    process.exit(1);
}

const preload = new URL('./futureClock.mjs', import.meta.url).href;
const { status } = spawnSync(
    'npx',
    ['vitest', 'run', '--config', 'src/backend/vitest.config.ts', ...paths],
    {
        stdio: 'inherit',
        shell: process.platform === 'win32',
        env: {
            ...process.env,
            PUTER_TEST_FUTURE_CLOCK_DAYS: '365',
            NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${preload}`]
                .filter(Boolean)
                .join(' '),
        },
    },
);
process.exit(status ?? 1);
