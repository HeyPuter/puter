import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';
import { VersionedS3 } from '../../stores/fs/versionedS3TestUtil.js';

describe('file versions', () => {
    const write = (env: BenchEnv) =>
        env.request('/fs/write', {
            json: {
                fileMetadata: {
                    path: `/${env.users.user.username}/Documents/kept.txt`,
                    size: 1,
                    contentType: 'text/plain',
                    overwrite: true,
                },
                fileContent: 'x',
            },
        });

    const env = useBenchEnv({
        config: {
            fileLibrary: { versions: true },
            // A plan that keeps versions unless told otherwise.
            unlimitedMetering: true,
        } as never,
        seed: async (env) => {
            new VersionedS3().install(env.server);
            await write(env);
        },
    });

    env.scenario('overwrite a file, keeping what it held', () => write(env));
});
