---
title: puter.ui.onLaunchedWithItems()
description: Executes a callback function if the app is launched with items.
platforms: [apps]
---

Sets a callback function to run if the app is launched with items.

The callback runs when the user opens one or more items with the app, by double-clicking them, or by right-clicking them and choosing the app from the 'Open With...' submenu.

## Syntax
```js
puter.ui.onLaunchedWithItems(handler)
```

## Parameters
#### `handler` (Function)
A function to execute after items are opened by user action. The function will be passed an array of items. Each items is either a file or a directory.

## Examples

### Show the items the app was launched with

```html
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        puter.ui.onLaunchedWithItems(function(items){
            document.body.innerHTML = JSON.stringify(items);
        })
    </script>
</body>
</html>
```
