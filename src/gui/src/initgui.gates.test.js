import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * `initgui` runs the verification gates in two places: the token-in-URL path
 * and the session-restore/login path. A gate added to one and not the other
 * looks correct in review and is only visible by signing in the wrong way --
 * which is how the forced password change shipped running on neither the login
 * form nor a normal reload.
 */
const src = readFileSync(
    new URL('./initgui.js', import.meta.url),
    'utf8',
);

const countGates = (flag) =>
    src.split(`whoami.${flag}`).length - 1;

describe('the verification gates in initgui', () => {
    it('runs the email gate on both paths', () => {
        expect(countGates('requires_email_confirmation')).toBe(2);
    });

    it('runs the card gate on both paths', () => {
        expect(countGates('requires_card_verification')).toBe(2);
    });

    it('runs the forced password change on both paths', () => {
        // A seat signs in through the login form; a gate only on the
        // token-in-URL path never fires for it.
        expect(countGates('requires_password_change')).toBe(2);
    });

    it('asks for 2FA setup once, after the account is stored and before the desktop', () => {
        // The token-in-URL path runs into the session-restore one, and the
        // setup reads the stored account.
        expect(countGates('requires2faSetup')).toBe(1);
        const gate = src.indexOf('whoami.requires2faSetup');
        const restored = src.slice(0, gate).lastIndexOf('await window.update_auth_data(');
        expect(src.slice(restored, gate)).toContain('whoami.token || window.auth_token');
        expect(src.indexOf('await postAuthActions(action, { switchedAccount });')).toBeGreaterThan(gate);
    });

    it('loops each gate until it is cleared, so none can be dismissed', () => {
        // Every gate is a `do { ... } while (!x)`; a plain `if` would let the
        // window close and the account through.
        const opens = src.split('UIWindowPasswordChangeRequired({').length - 1;
        expect(opens).toBe(2);
        for (const chunk of src.split('UIWindowPasswordChangeRequired({').slice(1)) {
            expect(chunk).toContain('} while (!changed);');
        }
    });
});

describe('the popup token hand-off in postAuthActions', () => {
    const postAuthActions = src.slice(
        src.indexOf('const postAuthActions = async'),
        src.indexOf('window.initgui = async'),
    );
    const gate = postAuthActions.indexOf(
        'if (deliversTokenAtBoot(action) && !window.popup_signin_consent)',
    );

    it('asks for consent on every action that hands over a token at boot', () => {
        // A gate keyed on action names lets every unnamed action through.
        expect(gate).toBeGreaterThan(-1);
        expect(postAuthActions).not.toContain('is_signin_popup');
    });

    it('checks consent before the exchange and both hand-offs', () => {
        const steps = [
            postAuthActions.indexOf('fetch(`${window.api_origin}/login/set`'),
            postAuthActions.indexOf('runsUserAppTokenExchange(action)'),
            postAuthActions.search(
                /success: true,\s+token: await signInTokenForOpener\(origin, data\.token\)/,
            ),
        ];
        for (const step of steps) {
            expect(step).toBeGreaterThan(gate);
        }
    });
});

describe('the requests a sign-in popup makes after an account is picked', () => {
    const postAuthActions = src.slice(
        src.indexOf('const postAuthActions = async'),
        src.indexOf('window.initgui = async'),
    );

    it('matches the early exchange before every exchange in postAuthActions', () => {
        const exchanges = postAuthActions.split('await window.getUserAppToken(origin)').length - 1;
        const matched = postAuthActions.split(
            'reusableTokenExchange(early_token_exchange, origin, window.auth_token) ??',
        ).length - 1;
        expect(exchanges).toBe(2);
        expect(matched).toBe(2);
        expect(postAuthActions.split('getUserAppToken(').length - 1).toBe(2);
    });

    it('records every early exchange, so none is repeated unmatched', () => {
        const boot = src.slice(src.indexOf('window.initgui = async'));
        const sdkLogin = boot.slice(
            boot.indexOf('// show signup window'),
            boot.indexOf('window.popup_signin_consent = !!picked_a_user_for_sdk_login;'),
        );
        expect(sdkLogin.split('await exchangeUserAppTokenEarly();').length - 1).toBe(3);
        expect(sdkLogin).not.toContain('getUserAppToken(');
    });

    it('skips the relationship check only for a picked account', () => {
        // Signup in the popup sets consent without a pick, and still needs
        // the check to keep a second account picker away.
        const check = src.indexOf('await window.checkUserSiteRelationship(');
        const guard = src.lastIndexOf('if (', check);
        expect(src.slice(guard, check)).toContain('if (!picked_a_user_for_sdk_login) {');
        expect(src.slice(guard, check)).not.toContain('popup_signin_consent');
    });

    it('reuses the early whoami only through reusablePopupUser', () => {
        const reuse = src.indexOf('whoami = popup_whoami.user;');
        expect(reuse).toBeGreaterThan(-1);
        expect(src.split('popup_whoami.user').length - 1).toBe(1);
        const guard = src.slice(src.lastIndexOf('if (', reuse), reuse);
        expect(guard).toContain('picked_a_user_for_sdk_login &&');
        expect(guard).toContain('reusablePopupUser(popup_whoami, {');
    });
});

describe('the permission popup and browser push', () => {
    const postAuthActions = src.slice(
        src.indexOf('const postAuthActions = async'),
        src.indexOf('window.initgui = async'),
    );
    const requestPermission = postAuthActions.slice(
        postAuthActions.indexOf("if ( action === 'request-permission' )"),
        postAuthActions.indexOf("if ( action === 'enable-push' )"),
    );
    const enablePush = postAuthActions.slice(
        postAuthActions.indexOf("if ( action === 'enable-push' )"),
        postAuthActions.indexOf("if ( action === 'send-feedback' )"),
    );

    it('starts the service worker before the dialog when pushes are requested', () => {
        const start = requestPermission.indexOf('startPushWorker()');
        expect(start).toBeGreaterThan(-1);
        expect(requestPermission.indexOf('permissions.includes(PUSH_PERMISSION)')).toBeLessThan(start);
        expect(start).toBeLessThan(requestPermission.indexOf('await UIPermissionDialog({'));
    });

    it('takes the registration Allow began and waits for it after answering', () => {
        expect(requestPermission).toContain('on_push_enable: (enabling) => {');
        const answered = requestPermission.indexOf("msg: 'permissionGranted'");
        // The deadline leaves the browser's own prompt its time.
        const waited = requestPermission.indexOf('await withEnableDeadline(push_enable)');
        const closed = requestPermission.indexOf('window.close()');
        expect(answered).toBeGreaterThan(-1);
        expect(waited).toBeGreaterThan(answered);
        expect(closed).toBeGreaterThan(waited);
        expect(requestPermission).not.toContain('setTimeout');
    });

    it('tells the opener which team the dialog granted when the user picked one', () => {
        const dialog = requestPermission.indexOf('await UIPermissionDialog({');
        const taken = requestPermission.indexOf('granted_permissions = permissions;');
        const answered = requestPermission.indexOf("msg: 'permissionGranted'");
        expect(taken).toBeGreaterThan(dialog);
        expect(requestPermission.slice(answered)).toContain('{ permissions: granted_permissions }');
    });

    it('skips the permission dialog only for a push grant that reaches Puter devices', () => {
        const held = requestPermission.indexOf('await appHoldsForPuter(permissions, window.host_app_uid');
        expect(held).toBeGreaterThan(-1);
        expect(held).toBeLessThan(requestPermission.indexOf('await UIPermissionDialog({'));
    });

    it('takes the helper`s answer for a held push grant as it comes, also when the app list can`t be read', () => {
        const held = requestPermission.indexOf('await appHoldsForPuter(permissions, window.host_app_uid');
        const statement = requestPermission.slice(held, requestPermission.indexOf(';', held));
        expect(statement).not.toContain('.catch(');
    });

    it('shows the enable-push dialog only for a site whose app may push to Puter devices', () => {
        const resolved = enablePush.indexOf('await window.getAppUIDFromOrigin(origin)');
        const checked = enablePush.indexOf('await pushGrantOf(app_uid)');
        const dialog = enablePush.indexOf('await UIEnablePushDialog({ origin })');
        expect(resolved).toBeGreaterThan(-1);
        expect(checked).toBeGreaterThan(resolved);
        expect(dialog).toBeGreaterThan(checked);
    });

    it('asks Puter`s permission in the enable-push popup for a site holding only its own Web Push grant', () => {
        const website = enablePush.indexOf("grant === 'website'");
        expect(website).toBeGreaterThan(-1);
        expect(enablePush.indexOf('await askPushPermission({ origin })')).toBeGreaterThan(website);
    });

    it('answers an enable-push opener it cannot attest, like a permission prompt', () => {
        const unattested = src.slice(
            src.indexOf('if (!isAttestedOrigin(window.openerOrigin))'),
            src.indexOf("i18n('popup_opener_origin_unsupported')"),
        );
        expect(unattested).toContain("if (action === 'request-permission')");
        expect(unattested).toContain("else if (action === 'enable-push')");
        expect(unattested).toContain("state: 'unavailable'");
    });

    it('answers the enable-push opener after the dialog, then closes', () => {
        expect(enablePush).toContain('startPushWorker()');
        const dialog = enablePush.indexOf('await UIEnablePushDialog({ origin })');
        const answered = enablePush.indexOf("msg: 'pushEnabled'");
        const closed = enablePush.indexOf('window.close()');
        expect(dialog).toBeGreaterThan(-1);
        expect(answered).toBeGreaterThan(dialog);
        expect(closed).toBeGreaterThan(answered);
        expect(enablePush).toContain('const origin = window.openerOrigin;');
    });
});
