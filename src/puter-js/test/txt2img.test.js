/* eslint-disable */
// TODO: Make these more compatible with eslint

// The image driver has no test mode — every generation here is billed — so
// all tests pin the cheapest model at minimal quality. The model is passed
// explicitly because the driver's no-model default doesn't resolve when
// called through the `ai-image` driver name (the SDK's default route).
const IMG_TEST_OPTIONS = { model: "gpt-image-2", quality: "low" };

// Core test functions for txt2img functionality
const testTxt2ImgBasicCore = async function() {
    const result = await puter.ai.txt2img("A red circle on a white background", IMG_TEST_OPTIONS);

    assert(result instanceof Image, "txt2img should return an Image object");
    assert(result !== null, "txt2img should not return null");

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

const testTxt2ImgPuterOutputPathCore = async function() {
    const outputPath = `test_output_${Date.now()}.png`;

    const result = await puter.ai.txt2img("A yellow star on black background", {
        ...IMG_TEST_OPTIONS,
        puter_output_path: outputPath,
    });

    assert(result instanceof Image, "txt2img with puter_output_path should return an Image object");
    assert(result !== null, "txt2img with puter_output_path should not return null");
    assert(typeof result.src === 'string', "result should have src property as string");
    assert(result.src.length > 0, "src should not be empty");

    // Verify the file was written to the filesystem
    const stat = await puter.fs.stat(outputPath);
    assert(stat !== null && stat !== undefined, "file should exist at the output path");
    assert(stat.size > 0, "written file should not be empty");

    // Clean up
    await puter.fs.delete(outputPath);
};

// Export test functions
window.txt2imgTests = [
    {
        name: "testTxt2ImgBasic",
        description: "Test basic text-to-image generation (billed, cheapest model) and verify Image object structure",
        test: async function() {
            try {
                await testTxt2ImgBasicCore();
                pass("testTxt2ImgBasic passed");
            } catch (error) {
                fail("testTxt2ImgBasic failed:", error);
            }
        }
    },

    {
        name: "testTxt2ImgPuterOutputPath",
        description: "Test that puter_output_path writes the generated image to the Puter filesystem (relative path)",
        test: async function() {
            try {
                await testTxt2ImgPuterOutputPathCore();
                pass("testTxt2ImgPuterOutputPath passed");
            } catch (error) {
                fail("testTxt2ImgPuterOutputPath failed:", error);
            }
        }
    },
];
