import type { Puter } from '../../index.js';

export const share = async (puter: Puter): Promise<void> => {
    // `Parameters` goes by the last call form, so that has to stay the positional one.
    const forwarded = (...args: Parameters<Puter['fs']['share']>) => puter.fs.share(...args);
    await forwarded('notes.txt', 'alice');
    await forwarded('notes.txt', 'alice', 'read', (shares) => shares.length, () => {});
    await puter.fs.share('notes.txt', ['alice'], 'write', (shares) => shares.length);
    await puter.fs.share('notes.txt', { anyone: true, requireAccount: false }, 'read', { expiresAt: 5 });
    await puter.fs.share({ path: 'notes.txt', recipient: 'alice' });
};
