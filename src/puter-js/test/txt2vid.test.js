/* eslint-disable */
// TODO: Make these more compatible with eslint

// IMPORTANT: the video providers only honor `test_mode` inside the options
// object; the envelope-level flag set by the positional boolean form
// (txt2vid(prompt, true)) is ignored by the media drivers, so that form
// would trigger real, billed video generation. Always use the options form.

// Core test functions for txt2vid functionality
const testTxt2VidBasicCore = async function() {
    const result = await puter.ai.txt2vid("A sunrise over the ocean", { test_mode: true });

    assert(result !== null, "txt2vid should not return null");
    assert(typeof result === 'object', "txt2vid should return an object");

    // Should be a video element (or object with video-like properties in non-DOM envs)
    assert(typeof result.src === 'string', "result should have src property as string");
    assert(result.src.length > 0, "src should not be empty");

    const isValidUrl = result.src.startsWith('blob:') ||
                       result.src.startsWith('data:') ||
                       result.src.startsWith('http:') ||
                       result.src.startsWith('https:');
    assert(isValidUrl, `src should be a valid URL, got: ${result.src.substring(0, 80)}`);

    assert(typeof result.toString === 'function', "result should have toString method");
    assert(typeof result.valueOf === 'function', "result should have valueOf method");
    assert(result.toString() === result.src, "toString() should return src");
    assert(result.valueOf() === result.src, "valueOf() should return src");
};

const testTxt2VidPuterOutputPathCore = async function() {
    const outputPath = `test_output_${Date.now()}.mp4`;

    const result = await puter.ai.txt2vid("A ball rolling down a hill", {
        test_mode: true,
        puter_output_path: outputPath,
    });

    assert(result !== null, "txt2vid with puter_output_path should not return null");
    assert(typeof result === 'object', "txt2vid with puter_output_path should return an object");
    assert(typeof result.src === 'string', "result should have src as string");
    assert(result.src.length > 0, "src should not be empty");

    // Verify the file was written to the filesystem
    const stat = await puter.fs.stat(outputPath);
    assert(stat !== null && stat !== undefined, "file should exist at the output path");
    assert(stat.size > 0, "written file should not be empty");

    // Clean up
    await puter.fs.delete(outputPath);
};

// Export test functions
window.txt2vidTests = [
    {
        name: "testTxt2VidBasic",
        description: "Test basic text-to-video generation (options-form test mode) and verify video element structure",
        test: async function() {
            try {
                await testTxt2VidBasicCore();
                pass("testTxt2VidBasic passed");
            } catch (error) {
                fail("testTxt2VidBasic failed:", error);
            }
        }
    },

    {
        name: "testTxt2VidPuterOutputPath",
        description: "Test that puter_output_path writes the generated video to the Puter filesystem (relative path)",
        test: async function() {
            try {
                await testTxt2VidPuterOutputPathCore();
                pass("testTxt2VidPuterOutputPath passed");
            } catch (error) {
                fail("testTxt2VidPuterOutputPath failed:", error);
            }
        }
    },
];
