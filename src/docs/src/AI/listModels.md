---
title: puter.ai.listModels()
description: Retrieve the available AI chat models (and providers) that Puter currently exposes.
platforms: [websites, apps, nodejs, workers]
---

Returns the AI chat/completion models that are currently available to your app, including pricing and capability metadata where available.

## Syntax

```js
puter.ai.listModels(provider = null)
```

## Parameters

#### `provider` (String) (Optional)

A string containing the provider you want to list the models for.

## Return value

Resolves to an array of model objects. Each object has `id`, `puterId`, `provider`, `aliases`, `context`, `max_tokens`, `costs_currency`, `costs`, `input_cost_key`, and `output_cost_key`. Most also have `name`, and many have `modalities`, `tool_call`, `release_date`, and other details. Some providers add fields of their own.

The `costs` object holds prices in the currency unit that `costs_currency` names, such as `usd-cents`. Its `tokens` field is how many tokens each token price covers. The `input_cost_key` and `output_cost_key` fields name the `costs` keys that hold the input and output token prices.

The `puterId` field contains the qualified model name in `<service>:<provider>/<model>` form. Pass it as the `model` option to [`puter.ai.chat()`](/AI/chat/) to send the request to that service first. The `id` field and aliases also work as model names, and let Puter choose the service. See [Providers](/AI/chat/#providers). When an upstream catalog supplies no provider namespace, the qualified name uses the service name as its namespace.

Example model entry:

```json
[
  {
    "id": "claude-opus-4-8",
    "puterId": "anthropic:anthropic/claude-opus-4-8",
    "provider": "claude",
    "name": "Claude Opus 4.8",
    "aliases": ["claude-opus-4-8-latest", "claude-opus-4.8", "anthropic/claude-opus-4-8"],
    "context": 1000000,
    "max_tokens": 128000,
    "modalities": { "input": ["text", "image", "pdf"], "output": ["text"] },
    "tool_call": true,
    "costs_currency": "usd-cents",
    "input_cost_key": "input_tokens",
    "output_cost_key": "output_tokens",
    "costs": {
      "tokens": 1000000,
      "input_tokens": 500,
      "cache_read_input_tokens": 50,
      "output_tokens": 2500
    }
  }
]
```

<div class="info">Successful results are cached for 60 seconds per provider.</div>

## Errors

Network and server failures reject the promise; they do not resolve to an empty
catalogue. Network failures use `{ message, code: "network_error" }`, invalid
catalogue responses use `invalid_response`, idle timeouts use `request_timeout`,
and server errors pass through unchanged.

## Model variants

Some models have variants. A variant is the same model with a different price, rate limit, or speed. The variant is a suffix on the model ID, separated by a colon.

| Suffix | Meaning |
| --- | --- |
| `:free` | Free. The provider sets rate limits and daily quotas, and may remove the variant at any time. |
| `:flex` | Cheaper than the base model. Requests may be slower and may be rejected when the provider is under load. |
| `:priority` | Faster than the base model. Costs more. |

The model ID without a suffix is the standard variant. Not every model has variants. `:flex` and `:priority` are the provider's service tiers. To use a variant, pass its full ID as the `model` option. Options and response shape are the same as the base model. Price, context window, and max output length can differ. The model's page lists its variants and their limits.

## Examples

### List all models

```html;ai-list-models
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            // Fetch all models
            const models = await puter.ai.listModels();
            puter.print('First model:', JSON.stringify(models[0]));
        })();
    </script>
</body>
</html>
```
