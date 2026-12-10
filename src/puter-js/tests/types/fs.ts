import type { FSItem, Puter } from '../../index.js';

export const move = async (puter: Puter): Promise<void> => {
    const moved: FSItem = await puter.fs.move('a.txt', 'docs', { dedupeName: true });
    const named: FSItem = await puter.fs.move({ source: 'a.txt', destination: 'docs', dedupeName: true });
    // @ts-expect-error dedupeName is a boolean.
    await puter.fs.move('a.txt', 'docs', { dedupeName: 'yes' });
    void [moved, named];
};
