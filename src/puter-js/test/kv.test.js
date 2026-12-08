/* eslint-disable */
// TODO: Make these more compatible with eslint
window.kvTests = [
    {
        name: "testSetNumericKey",
        description: "Test setting a numeric key and verify it returns true",
        test: async function() {
            try {
                const result = await puter.kv.set(123, 'value');
                assert(result === true, "Failed to set numeric key");
                pass("testSetNumericKey passed");
            } catch (error) {
                fail("testSetNumericKey failed:", error);
            }
        }
    },
    {
        name: "testSetBooleanValueAndRetrieve",
        description: "Test setting a boolean value and then retrieving it to verify it matches",
        test: async function() {
            try {
                await puter.kv.set('booleanKey', true);
                const value = await puter.kv.get('booleanKey');
                assert(value === true, "Failed to retrieve boolean value");
                pass("testSetBooleanValueAndRetrieve passed");
            } catch (error) {
                fail("testSetBooleanValueAndRetrieve failed:", error);
            }
        }
    },
    {
        name: "testSetKeyWithSpecialCharactersAndRetrieve",
        description: "Test setting a key with special characters and then retrieving it to verify it matches",
        test: async function() {
            try {
                await puter.kv.set('special@Key#', 'value');
                const value = await puter.kv.get('special@Key#');
                assert(value === 'value', "Failed to retrieve value for key with special characters");
                pass("testSetKeyWithSpecialCharactersAndRetrieve passed");
            } catch (error) {
                fail("testSetKeyWithSpecialCharactersAndRetrieve failed:", error);
            }
        }
    },
    {
        name: "testIncrByNegativeAmount",
        description: "Test incrementing a key by a negative amount and verify it returns the correct value",
        test: async function() {
            try {
                await puter.kv.set('incrKey', 1);
                const result = await puter.kv.incr('incrKey', -5);
                assert(result === -4, "Failed to increment key by negative amount");
                pass("testIncrByNegativeAmount passed");
            } catch (error) {
                fail("testIncrByNegativeAmount failed:", error);
            }
        }
    },
    {
        name: "testDecrByNegativeAmount",
        description: "Test decrementing a key by a negative amount and verify it returns the correct value",
        test: async function() {
            try {
                await puter.kv.set('decrKey', 10);
                const result = await puter.kv.decr('decrKey', -5);
                assert(result === 15, "Failed to decrement key by negative amount");
                pass("testDecrByNegativeAmount passed");
            } catch (error) {
                fail("testDecrByNegativeAmount failed:", error);
            }
        }
    },
    {
        name: "testGetPerformance",
        description: "Test that get method takes less than 100ms",
        test: async function() {
            try {
                // Set up a key-value pair first
                await puter.kv.set('performanceTestKey', 'testValue');
                
                // Measure the time it takes to get the value
                const startTime = performance.now();
                const value = await puter.kv.get('performanceTestKey');
                const endTime = performance.now();
                
                const duration = endTime - startTime;
                
                // Assert that the value is correct and timing is under 100ms
                assert(value === 'testValue', "Failed to retrieve correct value");
                assert(duration < 100, `Get method took ${duration}ms, which exceeds the 100ms limit`);
                
                pass(`testGetPerformance passed: get took ${duration.toFixed(2)}ms`);
            } catch (error) {
                fail("testGetPerformance failed:", error);
            }
        }
    },
    {
        name: "testSetPerformance",
        description: "Test that set method takes less than 100ms",
        test: async function() {
            try {
                // Set up a key-value pair first
                const startTime = performance.now();
                await puter.kv.set('performanceTestKey', 'testValue');
                const endTime = performance.now();
                const duration = endTime - startTime;
                assert(duration < 100, `Set method took ${duration}ms, which exceeds the 100ms limit`);
                pass(`testSetPerformance passed: set took ${duration.toFixed(2)}ms`);
            } catch (error) {
                fail("testSetPerformance failed:", error);
            }
        }
    },
    {
        name: "testListStreamAwaitedForm",
        description: "Test that awaiting list({ stream: true }) first (puter.ai.chat style) also yields an iterable of pages",
        test: async function() {
            try {
                const prefix = 'listStreamAwait-' + puter.randName() + '-';
                await puter.kv.set(prefix + 'a', 1);
                await puter.kv.set(prefix + 'b', 2);
                const iterator = await puter.kv.list({ pattern: prefix + '*', limit: 1, stream: true, returnValues: true });
                const seen = [];
                for await (const page of iterator) {
                    for (const item of page.items) seen.push(item.key);
                }
                assert(seen.length === 2, "Expected 2 pairs across pages, got: " + seen.length);
                pass("testListStreamAwaitedForm passed");
            } catch (error) {
                fail("testListStreamAwaitedForm failed:", error);
            }
        }
    },
]
