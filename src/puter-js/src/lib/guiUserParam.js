/**
 * Names the page's user on a link to the Puter GUI, which opens as that
 * account when it's among the ones signed in to the browser.
 *
 * @param {URL} url - changed in place
 * @param {{ uuid?: unknown } | null | undefined} user
 * @returns {URL}
 */
export const setGuiUser = (url, user) => {
    if ( typeof user?.uuid === 'string' && user.uuid ) url.searchParams.set('user_uuid', user.uuid);
    return url;
};
