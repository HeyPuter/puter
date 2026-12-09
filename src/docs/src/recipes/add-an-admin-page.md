---
title: Add an Admin Page
description: "Learn how to add an admin page to your app with Puter.js, so only you can see and manage the data your app collects."
tags: [workers, auth]
order: 42
---

An app that collects data from its users, such as feedback or signups, needs a
page where you read and manage that data. Only you should be able to use that
page. Usually that means a login system, and a list of accounts that are
allowed in.

With Puter.js, you need neither. Your app's backend is a
[serverless worker](/Workers/), and the worker knows two accounts. It knows the
account that owns it, which is yours, and the account of the user who is
calling it. When the two are the same account, the caller is you, the admin.

The admin page is a separate HTML file, such as `admin.html`, next to your
app's `index.html`. It gets all of its data from the worker, and the worker
answers only when the caller is you.

## Check Whether the Caller Is the Owner

Inside a worker, [`me.puter`](/Workers/router/#integration-with-puter-js) is
Puter.js signed in to your account as the worker's owner, and
[`user.puter`](/Workers/router/#integration-with-puter-js) is Puter.js signed in
as the user who called the worker. Read both accounts with
[`getUser()`](/Auth/getUser/) and compare their `uuid`:

```js
async function isAdmin(user) {
    if (!user) return false;
    try {
        const [caller, owner] = await Promise.all([
            user.puter.getUser(),
            me.puter.getUser(),
        ]);
        return caller.uuid === owner.uuid;
    } catch {
        return false;
    }
}
```

A route gets a `user` only when the request came through
[`puter.workers.exec()`](/Workers/exec/), which sends the caller's Puter
session. A plain `fetch()` arrives without a `user`, so `isAdmin()` returns
`false`. It also returns `false` when the session has expired, because
[`getUser()`](/Auth/getUser/) rejects and the `catch` block handles it.

## Protect the Admin Routes

Start every admin route with the `isAdmin()` check, and answer `403` when it
fails. These two routes read and delete the feedback your app saved under
`feedback:` keys in your [key-value store](/KV/), as in
[Store Server-Side Data](/recipes/store-server-side-data/):

```js
router.get('/admin/feedback', async ({ user }) => {
    if (!await isAdmin(user)) {
        return new Response('admins only', { status: 403 });
    }

    const rows = await me.puter.kv.list('feedback:', true);
    return rows.map(row => row.value);
});

router.delete('/admin/feedback/:id', async ({ user, params }) => {
    if (!await isAdmin(user)) {
        return new Response('admins only', { status: 403 });
    }

    await me.puter.kv.del(`feedback:${params.id}`);
    return { deleted: params.id };
});
```

Put these routes in the same worker file as the rest of your app's routes. If
you haven't created the worker yet, see [deployment](/Workers/#deployment) for
the steps.

## Load the Data in the Admin Page

In `admin.html`, call the admin routes with
[`puter.workers.exec()`](/Workers/exec/), which takes the same arguments as
`fetch()`. A `403` means the signed-in user is not you, so show a message
instead of the data:

```js
const API = 'https://my-app-api.puter.work';

async function loadFeedback() {
    const res = await puter.workers.exec(`${API}/admin/feedback`);

    if (res.status === 403) {
        document.body.textContent = 'This page is for the admin only.';
        return;
    }

    const list = document.getElementById('feedback');
    list.replaceChildren();

    for (const item of await res.json()) {
        const row = document.createElement('li');
        row.textContent = item.text;
        list.append(row);
    }
}
```

The worker can only tell who is calling when that user is signed in to Puter.
Check with [`puter.auth.isSignedIn()`](/Auth/isSignedIn/) when the page opens.
If the user is not signed in, show a button that calls
[`puter.auth.signIn()`](/Auth/signIn/), which opens the Puter sign-in window:

```js
const signInButton = document.getElementById('sign-in');

if (puter.auth.isSignedIn()) {
    await loadFeedback();
} else {
    signInButton.hidden = false;
}

signInButton.addEventListener('click', async () => {
    await puter.auth.signIn();
    signInButton.hidden = true;
    await loadFeedback();
});
```

Sign in with the same Puter account that created the worker, and the page
shows the feedback.

## Keep Admin Data Behind the Worker

Anyone can open `admin.html` and read its code, because it is a file on your
site like any other. The page is safe to publish because it holds no data of
its own. Everything it shows comes from a route that runs the `isAdmin()`
check on the server.

Follow the same rule for every admin feature you add. Put the action in a
worker route that starts with the `isAdmin()` check, and call that route from
the page. This is how the page deletes an item:

```js
async function deleteFeedback(id) {
    await puter.workers.exec(`${API}/admin/feedback/${id}`, { method: 'DELETE' });
    await loadFeedback();
}
```

## Show the Admin Link Only to You

Your app can link to the admin page for you and hide the link from everyone
else. Add a route that reports whether the caller is the admin:

```js
router.get('/admin/check', async ({ user }) => {
    return { admin: await isAdmin(user) };
});
```

In your app, call it once the user is signed in, and show the link when
`admin` is `true`:

```js
if (puter.auth.isSignedIn()) {
    const res = await puter.workers.exec(`${API}/admin/check`);
    const { admin } = await res.json();

    document.getElementById('admin-link').hidden = !admin;
}
```

## Full Code

The worker file:

```js
async function isAdmin(user) {
    if (!user) return false;
    try {
        const [caller, owner] = await Promise.all([
            user.puter.getUser(),
            me.puter.getUser(),
        ]);
        return caller.uuid === owner.uuid;
    } catch {
        return false;
    }
}

router.get('/admin/check', async ({ user }) => {
    return { admin: await isAdmin(user) };
});

router.get('/admin/feedback', async ({ user }) => {
    if (!await isAdmin(user)) {
        return new Response('admins only', { status: 403 });
    }

    const rows = await me.puter.kv.list('feedback:', true);
    return rows.map(row => row.value);
});

router.delete('/admin/feedback/:id', async ({ user, params }) => {
    if (!await isAdmin(user)) {
        return new Response('admins only', { status: 403 });
    }

    await me.puter.kv.del(`feedback:${params.id}`);
    return { deleted: params.id };
});
```

The script in `admin.html`:

```js
const API = 'https://my-app-api.puter.work';

async function loadFeedback() {
    const res = await puter.workers.exec(`${API}/admin/feedback`);

    if (res.status === 403) {
        document.body.textContent = 'This page is for the admin only.';
        return;
    }

    const list = document.getElementById('feedback');
    list.replaceChildren();

    for (const item of await res.json()) {
        const row = document.createElement('li');
        row.textContent = item.text;
        list.append(row);
    }
}

async function deleteFeedback(id) {
    await puter.workers.exec(`${API}/admin/feedback/${id}`, { method: 'DELETE' });
    await loadFeedback();
}

const signInButton = document.getElementById('sign-in');

if (puter.auth.isSignedIn()) {
    await loadFeedback();
} else {
    signInButton.hidden = false;
}

signInButton.addEventListener('click', async () => {
    await puter.auth.signIn();
    signInButton.hidden = true;
    await loadFeedback();
});
```

If your site is hosted on Puter, the worker can be a file inside the site's
folder. See [Add a Backend to Your Website](/recipes/add-backend-to-website/).
