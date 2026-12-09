import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';
import { INTERNAL_AUTH_HEADER } from '../../core/http/middleware/internalAuth.js';

const SECRET = 'wisp-bench-secret';

describe('wisp', () => {
    let name = '';

    const seed = async (env: BenchEnv) => {
        const user = await env.server.stores.user.getByUsername(
            env.users.user.username,
        );
        name = user!.uuid;
        // Priced, so the check reads the account's credit.
        env.server.clients.event.on('wisp.get-price', (_key, event) => {
            event.uploadPerByte = 1;
            event.downloadPerByte = 1;
        });
    };

    const env = useBenchEnv({
        config: { wisp: { internal_auth_secret: SECRET } },
        seed,
    });

    // A relay asks once for each user that connects to it.
    env.scenario('check a connecting relay user', () =>
        env.request('/wisp/check', {
            headers: { [INTERNAL_AUTH_HEADER]: SECRET },
            json: { version: 1, type: 'password', name },
        }),
    );
});
