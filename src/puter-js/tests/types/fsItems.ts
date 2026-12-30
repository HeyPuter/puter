// Compiled by `npm run check:puterjs:types` against the generated declarations;
// never run. A line marked `@ts-expect-error` must fail to compile.
import type { FSItem, FSItemInfo, Puter } from '../../index.js';

const names = (items: FSItemInfo[]): string[] =>
    items.map((item) => (item.is_dir ? `${item.name}/` : item.name));

export const plainItems = async (puter: Puter): Promise<void> => {
    names((await puter.fs.search('harbour')).items);
    const restored = await puter.fs.restoreVersion('draft.txt', 'v1');
    names([restored]);
    // @ts-expect-error A plain object, so it has no `FSItem` methods.
    restored.write('text');
};

export const versions = async (puter: Puter): Promise<void> => {
    const { cursor } = await puter.fs.listVersions({ path: 'draft.txt', cursor: null });
    await puter.fs.listVersions('draft.txt', { cursor });
    await puter.fs.listVersions(
        'draft.txt',
        (page) => void page.items[0]?.isCurrent,
        () => {},
    );
};

export const readItems = async (puter: Puter): Promise<void> => {
    const item: FSItem = await puter.fs.stat('photos');
    const items: FSItem[] = await puter.fs.readdir('photos');
    items.push(item);

    await puter.fs.stat({
        path: 'photos',
        customMetadata: true,
        success: (read) => void read.customMetadata?.city,
    });
    await puter.fs.readdir({
        path: 'photos',
        customMetadata: true,
        success: (reads) => void reads[0]?.customMetadata?.city,
    });
};
