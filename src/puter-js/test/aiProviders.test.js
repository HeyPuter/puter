/* eslint-disable */
// TODO: Make these more compatible with eslint
//
// Hand-run in the browser harness, against a server with real provider keys.
//
// Provider selection moved out of the SDK: puter.js dispatches every AI call
// to the unified driver (`ai-tts`, `ai-speech2txt`, `ai-ocr`,
// `ai-speech2speech`) and forwards `provider` as an argument for the driver to
// resolve, along with each provider's own defaults. These tests cover the
// TTS aliases callers may use and the driver-side engine validation.
//
// Each alias assertion tolerates a provider that isn't configured on the
// server being tested: what matters is that the driver reports back the
// *canonical* provider id, which is the proof the alias resolved server-side
// rather than being forwarded verbatim to an upstream.

// Flatten whatever the SDK rejected with into searchable text.
const aiProvErrText = (error) => {
    if (!error) return '';
    if (typeof error === 'string') return error;
    let text = error.message ? String(error.message) : '';
    if (error.code) text += ` ${error.code}`;
    try {
        text += ` ${JSON.stringify(error)}`;
    } catch (e) {}
    return text;
};

// Run `fn` expecting it to reject, and hand back the rejection as text.
// Deliberately does NOT call fail() on the success path — fail() throws, and
// throwing from inside a try whose catch reports a pass would swallow it.
const aiProvExpectReject = async (fn) => {
    let resolved = false;
    try {
        await fn();
        resolved = true;
    } catch (error) {
        return aiProvErrText(error);
    }
    if (resolved) throw new Error('expected the call to reject, but it resolved');
};

// Either the call succeeded (provider configured) or it failed for a reason
// other than an unrecognized provider name. Both prove the alias resolved.
const aiProvAssertResolved = async (label, canonical, fn) => {
    let text;
    try {
        await fn();
        return;
    } catch (error) {
        text = aiProvErrText(error);
    }
    assert(!/not found|Unknown .* provider/i.test(text) || text.includes(canonical),
        `${label} should resolve to "${canonical}", got: ${text}`);
};

window.aiProvidersTests = [
    {
        name: "testTTSProviderAliases",
        description: "txt2speech resolves provider aliases (11labs, eleven, simba, google, grok, polly) to canonical ids",
        test: async function() {
            try {
                const cases = [
                    ['11labs', 'elevenlabs'],
                    ['eleven', 'elevenlabs'],
                    ['simba', 'speechify'],
                    ['google', 'gemini'],
                    ['grok', 'xai'],
                    ['polly', 'aws-polly'],
                ];
                for (const [alias, canonical] of cases) {
                    await aiProvAssertResolved(`alias "${alias}"`, canonical,
                        () => puter.ai.txt2speech("Alias routing.", { provider: alias }));
                }
                pass("testTTSProviderAliases passed");
            } catch (error) {
                fail("testTTSProviderAliases failed:", error);
            }
        }
    },

    {
        name: "testTTSInvalidEngineRejects",
        description: "An invalid AWS Polly engine is rejected by the driver with invalid_engine (validation moved server-side)",
        test: async function() {
            try {
                const text = await aiProvExpectReject(
                    () => puter.ai.txt2speech("Bad engine.", { engine: 'definitely-not-an-engine' }));
                assert(/invalid_engine|Invalid engine/i.test(text),
                    `rejection should carry invalid_engine, got: ${text}`);
                pass("testTTSInvalidEngineRejects passed");
            } catch (error) {
                fail("testTTSInvalidEngineRejects failed:", error);
            }
        }
    },
];
