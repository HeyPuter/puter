/* eslint-disable */
// TODO: Make these more compatible with eslint
naughtyStrings = [
    "文件.txt",               // Chinese characters
    "файл.txt",              // Cyrillic characters
    "ファイル.txt",           // Japanese characters
    "파일.txt",               // Korean characters
    "ملف.txt",               // Arabic characters
    "फ़ाइल.txt",             // Hindi characters
    "archivo.txt",           // Spanish characters
    "fichier.txt",           // French characters
    "αρχείο.txt",            // Greek characters
    "datei.txt",             // German characters
    "fil.txt",               // Swedish characters
    "קובץ.txt",              // Hebrew characters
    "文件名.txt",             // Chinese characters
    "файлы.txt",             // Russian characters
    "फ़ाइलें.txt",           // Hindi characters
    "📄_emoji.txt",           // Emoji
    "file name with spaces.txt",
    "file-name-with-dashes.txt",
    "file_name_with_underscores.txt",
    "file.name.with.periods.txt",
    "file,name,with,commas.txt",
    "file;name;with;semicolons.txt",
    "file(name)with(parentheses).txt",
    "file[name]with[brackets].txt",
    "file{name}with{braces}.txt",
    "file!name!with!exclamations!.txt",
    "file@name@with@ats.txt",
    "file#name#with#hashes#.txt",
    "file$name$with$dollars$.txt",
    "file%name%with%percentages%.txt",
    "file^name^with^carats^.txt",
    "file&name&with&amps&.txt",
    "file*name*with*asterisks*.txt",
    "file_name_with_long_name_exceeding_255_characters_abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz.txt",
    "file👍name👍with👍thumbs👍up.txt",
    "invisible\u200Bname.txt",                  // Invisible Unicode character (Zero Width Space)
    "invisible\u200Cname.txt",                  // Invisible Unicode character (Zero Width Non-Joiner)
    "invisible\u200Dname.txt",                  // Invisible Unicode character (Zero Width Joiner)
    "invisible\uFEFFname.txt",                  // Invisible Unicode character (Zero Width No-Break Space)
    "invisible\u180Ename.txt",                  // Invisible Unicode character (Mongolian Vowel Separator)
    "hash#tag.txt",
    "percent%20encoded.txt",
    "plus+sign.txt",
    "ampersand&symbol.txt",
    "at@symbol.txt",
    "parentheses(1).txt",
    "brackets[1].txt",
    "curly{braces}.txt",
    "angle<tags>.txt",
    "exclamation!point.txt",
    "question?mark.txt",
    "colon:separated.txt",
    "semicolon;separated.txt",
    "single'quote.txt",
    "double\"quote.txt",
    "backtick`char.txt",
    "tilde~sign.txt",
    "underscore_character.txt",
    "hyphen-character.txt",
    "equal=sign.txt",
    "plus+sign.txt",
    "asterisk*char.txt",
    "caret^char.txt",
    "percent%sign.txt",
    "dollar$sign.txt",
    "pound#sign.txt",
    "at@sign.txt",
    "exclamation!mark.txt",
    "question?mark.txt",
    "backslash\\char.txt",
    "pipe|char.txt",
    "colon:char.txt",
    "semicolon;char.txt",
    "quote'char.txt",
    "double\"quote.txt",
    "backtick`char.txt",
    "braces{char}.txt",
    "brackets[char].txt",
    "parentheses(char).txt",
    "angle<brackets>.txt",
    "ellipsis….txt",
    "accentué.txt",
    "ümlaut.txt",
    "tildeñ.txt",
    "çedilla.txt",
    "špecial.txt",
    "russianЯ.txt",
    "chinese中文.txt",
    "arabicعربى.txt",
    "hebrewעברית.txt",
    "japanese日本語.txt",
    "korean한국어.txt",
    "vietnameseTiếng Việt.txt",
]

const runWithUploadFlowMode = async (mode, work) => {
    const fs = puter.fs;
    const hadCapabilityFlag = Object.prototype.hasOwnProperty.call(fs, 'signedBatchWriteSupported');
    const previousCapabilityFlag = fs.signedBatchWriteSupported;

    if ( mode === 'legacy' ) {
        fs.signedBatchWriteSupported = false;
    } else if ( mode === 'signed' ) {
        fs.signedBatchWriteSupported = true;
    }

    try {
        return await work();
    } finally {
        if ( hadCapabilityFlag ) {
            fs.signedBatchWriteSupported = previousCapabilityFlag;
        } else {
            delete fs.signedBatchWriteSupported;
        }
    }
};

const toItemsArray = (value) => {
    if ( Array.isArray(value) ) {
        return value;
    }
    if ( value === undefined || value === null ) {
        return [];
    }
    return [value];
};

const isApiPuterComOrigin = () => {
    try {
        const apiOrigin = puter?.fs?.APIOrigin ?? puter?.APIOrigin;
        if ( typeof apiOrigin !== 'string' || apiOrigin.length === 0 ) {
            return false;
        }
        const hostname = new URL(apiOrigin).hostname.replace(/\.$/, '').toLowerCase();
        return hostname === 'api.puter.com';
    } catch (error) {
        return false;
    }
};

// Build a known directory tree under `base` for the recursive-readdir tests:
//
//   base/
//     top.txt          (depth 1)
//     a/               (depth 1)
//       a1.txt         (depth 2)
//       b/             (depth 2)
//         deep.txt     (depth 3)
//
// 5 descendants total. Returns nothing — callers readdir `base` themselves.
const setupRecursiveTree = async (base) => {
    await puter.fs.mkdir(base);
    await puter.fs.write(`${base}/top.txt`, 'x');
    await puter.fs.write(`${base}/a/a1.txt`, 'x', { createMissingParents: true });
    await puter.fs.write(`${base}/a/b/deep.txt`, 'x', { createMissingParents: true });
};

// Path relative to `base` for an entry whose absolute path contains `/base/…`.
// `base` is a unique randName, so splitting on `/${base}/` is unambiguous.
const relToBase = (base, absPath) => String(absPath).split(`/${base}/`)[1];

window.fsTests = [
    {
        name: "testFSDeleteNonExistentFile",
        description: "Test attempting to delete a non-existent file and verify it returns a valid response",
        test: async function() {
            try {
                let randName = puter.randName();
                const result = await puter.fs.delete(randName);
                assert(!result.uid, "Failed to delete non-existent file");
                pass("testFSDeleteNonExistentFile passed");
            } catch (error) {
                if(error.code !== "subject_does_not_exist")
                    fail("testFSDeleteNonExistentFile failed:", error);
                else
                    pass("testFSDeleteNonExistentFile passed");
            }    
        }
    },
    {
        name: "testFSReadNonExistentFile",
        description: "Test attempting to read from a non-existent file and verify it returns a valid response",
        test: async function() {
            try {
                let randName = puter.randName();
                const result = await puter.fs.read(randName);
                fail("testFSReadNonExistentFile failed");
            } catch (error) {
                if(error.code !== "subject_does_not_exist")
                    fail("testFSReadNonExistentFile failed:", error);
                else
                    pass("testFSReadNonExistentFile passed");
            }    
        }
    },
    {
        name: "testFSReadWithSpecialCharacters",
        description: "Test reading text content from a file with special characters and verify it matches the written content",
        test: async function() {
            try {
                let randName = 'testFileWithSpecialCharacte rs!@#$%^&*()_+{}|:"<>?`~'
                await puter.fs.write(randName, 'testValue');
                const result = await (await puter.fs.read(randName)).text();
                assert(result === 'testValue', "Failed to read from file");
                pass("testFSReadWithSpecialCharacters passed");
            } catch (error) {
                fail("testFSReadWithSpecialCharacters failed:", error);
            }    
        }
    },
    {
        name: "testFSStatNonExistent",
        description: "Test attempting to get metadata from a non-existent file or directory and verify it returns a valid response",
        test: async function() {
            try {
                let randName = puter.randName();
                let result = await puter.fs.stat(randName);
                fail("testFSStatNonExistent failed");
            } catch (error) {
                if(error.code !== "subject_does_not_exist")
                    fail("testFSStatNonExistent failed:", error);
                else
                    pass("testFSStatNonExistent passed");
            }    
        }
    },
    {
        name: "testFSStatDirReturnsAttrs",
        description: "Test getting directory metadata and verifying it returns the expected attributes",
        test: async function() {
            try {
                let randName = puter.randName();
                await puter.fs.mkdir(randName);
                let result = await puter.fs.stat(randName);
                assert(result.name && typeof result.name === 'string', "Failed to stat directory (name)");
                assert(result.path && typeof result.path === 'string', "Failed to stat directory (path)");
                assert(result.immutable !== undefined, "Failed to stat directory (immutable)");
                assert(result.metadata !== undefined, "Failed to stat directory (metadata)");
                assert(result.modified !== undefined, "Failed to stat directory (modified)");
                assert(result.created !== undefined, "Failed to stat directory (created)");
                assert(result.accessed !== undefined, "Failed to stat directory (accessed)");
                assert(result.size !== undefined, "Failed to stat directory (size)");
                assert(result.layout !== undefined, "Failed to stat directory (layout)");
                assert(result.owner !== undefined && typeof result.owner === 'object', "Failed to stat directory (owner)");
                assert(result.dirname !== undefined && typeof result.dirname === 'string', "Failed to stat directory (dirname)");
                assert(result.parent_id !== undefined && typeof result.parent_id === 'string', "Failed to stat directory (parent_id)");
                // todo this will fail for now until is_dir is turned into boolean
                assert(result.is_dir !== undefined && typeof result.is_dir === 'boolean' && result.is_dir === true, "Failed to stat directory (is_dir)");
                assert(result.is_empty !== undefined && typeof result.is_empty === 'boolean', "Failed to stat directory (is_empty)");
                pass("testFSStatDirReturnsAttrs passed");
            } catch (error) {
                throw("testFSStatDirReturnsAttrs failed:", error);
            }    
        }
    },
    {
        name: "testFSWriteWithNaughtyStrings",
        description: "Test writing text content to files with names from naughtyStrings and verify it returns a valid UID",
        test: async function() {
            try {
                let randName = puter.randName();
                for(let i = 0; i < naughtyStrings.length; i++) {
                    let filename = randName + naughtyStrings[i];
                    let result = await puter.fs.write(filename, 'testValue');
                    assert(result.uid, "Failed to write to file");
                    // check name
                    assert(result.name === filename, "Failed to write to file with naughty name: " + filename);
                    // delete the file
                    try {
                        await puter.fs.delete(filename);
                    } catch (error) {
                        fail("testFSWriteWithNaughtyStrings failed to delete file: " + filename, error);
                    }
                }
                pass("testFSWriteWithNaughtyStrings passed");
            } catch (error) {
                console.log(error);
                fail("testFSWriteWithNaughtyStrings failed:", error);
            }    
        }
    },
    {
        name: "testFSAppDirectoryIsolation",
        description: "Test that filesystem operations are properly sandboxed to the app directory and cannot access files outside of it",
        test: async function() {
            try {
                // Test 1: Try to access parent directory with ../
                try {
                    await puter.fs.readdir('~/Desktop');
                    fail("testFSAppDirectoryIsolation failed: Should not be able to read Desktop directory");
                } catch (error) {
                    if (error.code !== "subject_does_not_exist") {
                        fail("testFSAppDirectoryIsolation failed: Wrong error code for Desktop directory access: " + error.code);
                    }
                }
                
                // Test 2: Try to access absolute path outside app directory
                try {
                    await puter.fs.read('/some/absolute/path.txt');
                    fail("testFSAppDirectoryIsolation failed: Should not be able to read absolute paths");
                } catch (error) {
                    if (error.code !== "access_denied" && error.code !== "invalid_path" && error.code !== "subject_does_not_exist") {
                        fail("testFSAppDirectoryIsolation failed: Wrong error code for absolute path access: " + error.code);
                    }
                }
                
                // Test 3: Try to write outside app directory
                try {
                    await puter.fs.write('../escape_file.txt', 'should not work');
                    fail("testFSAppDirectoryIsolation failed: Should not be able to write outside app directory");
                } catch (error) {
                    if (error.code !== "subject_does_not_exist") {
                        fail("testFSAppDirectoryIsolation failed: Wrong error code for writing outside directory: " + error.code);
                    }
                }
                
                // Test 4: Try to create directory outside app directory
                try {
                    await puter.fs.mkdir('../escape_dir');
                    fail("testFSAppDirectoryIsolation failed: Should not be able to create directory outside app directory");
                } catch (error) {
                        if (error.code !== "subject_does_not_exist") {
                            fail("testFSAppDirectoryIsolation failed: Wrong error code for creating directory outside: " + error.code);
                    }
                }
                
                // Test 5: Try to access home directory directly
                try {
                    await puter.fs.read('~/some_file.txt');
                    fail("testFSAppDirectoryIsolation failed: Should not be able to read from home directory");
                } catch (error) {
                    if (error.code !== "access_denied" && error.code !== "invalid_path" && error.code !== "subject_does_not_exist") {
                        fail("testFSAppDirectoryIsolation failed: Wrong error code for home directory access: " + error.code);
                    }
                }
                
                pass("testFSAppDirectoryIsolation passed");
            } catch (error) {
                fail("testFSAppDirectoryIsolation failed:", error);
            }
        }
    },
    {
        name: "testFSWriteParityBetweenSignedAndLegacyFlow",
        description: "Test write() parity between default upload flow (signed when available) and forced legacy fallback flow",
        test: async function() {
            const rootDir = puter.randName();
            const defaultPath = `${rootDir}/default-parity-write.txt`;
            const legacyPath = `${rootDir}/legacy-parity-write.txt`;
            const defaultContent = `default-flow-content-${Date.now()}`;
            const legacyContent = `legacy-flow-content-${Date.now()}`;
            const defaultFlowLabel = isApiPuterComOrigin() ? 'signed-preferred' : 'legacy-default';

            try {
                await puter.fs.mkdir(rootDir);

                const defaultResult = await puter.fs.write(defaultPath, defaultContent, {
                    overwrite: true,
                    dedupeName: false,
                });
                const legacyResult = await runWithUploadFlowMode('legacy', async () => {
                    return await puter.fs.write(legacyPath, legacyContent, {
                        overwrite: true,
                        dedupeName: false,
                    });
                });

                assert(defaultResult && defaultResult.uid, "Default flow write failed");
                assert(legacyResult && legacyResult.uid, "Legacy flow write failed");

                const defaultRead = await (await puter.fs.read(defaultPath)).text();
                const legacyRead = await (await puter.fs.read(legacyPath)).text();

                assert(defaultRead === defaultContent, "Default flow wrote unexpected content");
                assert(legacyRead === legacyContent, "Legacy flow wrote unexpected content");
                assert(typeof defaultResult.name === 'string' && defaultResult.name.length > 0, "Default flow write returned invalid name");
                assert(typeof legacyResult.name === 'string' && legacyResult.name.length > 0, "Legacy flow write returned invalid name");

                pass(`testFSWriteParityBetweenSignedAndLegacyFlow passed (${defaultFlowLabel})`);
            } catch (error) {
                fail("testFSWriteParityBetweenSignedAndLegacyFlow failed:", error);
            } finally {
                try {
                    await puter.fs.delete(rootDir, { recursive: true });
                } catch (cleanupError) {
                }
            }
        }
    },
    {
        name: "testFSBatchUploadParityBetweenSignedAndLegacyFlow",
        description: "Test upload() parity for batched files between default upload flow (signed when available) and forced legacy fallback flow",
        test: async function() {
            const rootDir = puter.randName();
            const defaultDir = `${rootDir}/default-batch`;
            const legacyDir = `${rootDir}/legacy-batch`;
            const defaultFlowLabel = isApiPuterComOrigin() ? 'signed-preferred' : 'legacy-default';
            const defaultFiles = [
                new File([`alpha-default-${Date.now()}`], 'alpha.txt', { type: 'text/plain' }),
                new File([`beta-default-${Date.now()}`], 'beta.txt', { type: 'text/plain' }),
            ];
            const legacyFiles = [
                new File([`alpha-legacy-${Date.now()}`], 'alpha.txt', { type: 'text/plain' }),
                new File([`beta-legacy-${Date.now()}`], 'beta.txt', { type: 'text/plain' }),
            ];

            try {
                await puter.fs.mkdir(rootDir);
                await puter.fs.mkdir(defaultDir, { createMissingParents: true });
                await puter.fs.mkdir(legacyDir, { createMissingParents: true });

                const defaultUploadResult = await puter.fs.upload(defaultFiles, defaultDir, {
                    overwrite: true,
                    dedupeName: false,
                    strict: true,
                });

                const legacyUploadResult = await runWithUploadFlowMode('legacy', async () => {
                    return await puter.fs.upload(legacyFiles, legacyDir, {
                        overwrite: true,
                        dedupeName: false,
                        strict: true,
                    });
                });

                const defaultItems = toItemsArray(defaultUploadResult);
                const legacyItems = toItemsArray(legacyUploadResult);

                assert(defaultItems.length === defaultFiles.length, "Default flow batch upload returned unexpected number of items");
                assert(legacyItems.length === legacyFiles.length, "Legacy flow batch upload returned unexpected number of items");

                for ( let i = 0; i < defaultFiles.length; i++ ) {
                    const defaultItem = defaultItems[i];
                    const legacyItem = legacyItems[i];
                    const expectedName = defaultFiles[i].name;
                    const defaultContent = await (await puter.fs.read(`${defaultDir}/${expectedName}`)).text();
                    const legacyContent = await (await puter.fs.read(`${legacyDir}/${expectedName}`)).text();

                    assert(defaultItem && defaultItem.uid, `Default flow item ${i} missing uid`);
                    assert(legacyItem && legacyItem.uid, `Legacy flow item ${i} missing uid`);
                    assert(defaultContent === await defaultFiles[i].text(), `Default flow content mismatch for ${expectedName}`);
                    assert(legacyContent === await legacyFiles[i].text(), `Legacy flow content mismatch for ${expectedName}`);
                }

                pass(`testFSBatchUploadParityBetweenSignedAndLegacyFlow passed (${defaultFlowLabel})`);
            } catch (error) {
                fail("testFSBatchUploadParityBetweenSignedAndLegacyFlow failed:", error);
            } finally {
                try {
                    await puter.fs.delete(rootDir, { recursive: true });
                } catch (cleanupError) {
                }
            }
        }
    },
    {
        name: "testFSReadDirRecursive",
        description: "Test recursive readdir returns the whole subtree (descendants beyond direct children)",
        test: async function() {
            const base = puter.randName();
            try {
                await setupRecursiveTree(base);
                const result = await puter.fs.readdir({ path: base, recursive: true });
                assert(Array.isArray(result), "Recursive unbound readdir should return an array");
                const rel = result.map((e) => relToBase(base, e.path)).sort();
                assert(
                    JSON.stringify(rel) === JSON.stringify(['a', 'a/a1.txt', 'a/b', 'a/b/deep.txt', 'top.txt']),
                    "Recursive readdir returned the wrong subtree: " + JSON.stringify(rel),
                );
                pass("testFSReadDirRecursive passed");
            } catch (error) {
                fail("testFSReadDirRecursive failed:", error);
            } finally {
                try { await puter.fs.delete(base, { recursive: true }); } catch (e) {}
            }
        }
    },
    {
        name: "testFSReadDirRecursiveStream",
        description: "Test recursive readdir with stream:true iterates the whole subtree page by page via for-await",
        test: async function() {
            const base = puter.randName();
            try {
                await setupRecursiveTree(base);
                const seen = [];
                let pages = 0;
                for await (const page of puter.fs.readdir({ path: base, recursive: true, depth: 10, limit: 2, stream: true })) {
                    pages++;
                    assert(page.items.length <= 2, "stream pages should respect the limit");
                    seen.push(...page.items.map((e) => relToBase(base, e.path)));
                }
                assert(pages >= 2, "streaming a 5-entry tree with limit 2 should yield multiple pages");
                assert(
                    JSON.stringify(seen.sort()) === JSON.stringify(['a', 'a/a1.txt', 'a/b', 'a/b/deep.txt', 'top.txt']),
                    "streamed recursive readdir missed or duplicated entries: " + JSON.stringify(seen),
                );
                pass("testFSReadDirRecursiveStream passed");
            } catch (error) {
                fail("testFSReadDirRecursiveStream failed:", error);
            } finally {
                try { await puter.fs.delete(base, { recursive: true }); } catch (e) {}
            }
        }
    },
    {
        name: "testFSReadDirRecursiveV1Shape",
        description: "Test recursive readdir entries keep the v1 shape (is_dir, path, name, MIME type) the GUI/apps expect",
        test: async function() {
            const base = puter.randName();
            try {
                await setupRecursiveTree(base);
                const result = await puter.fs.readdir({ path: base, recursive: true, depth: 10 });
                for (const entry of result) {
                    assert(typeof entry.is_dir === 'boolean', "entry.is_dir should be a boolean");
                    assert(typeof entry.path === 'string' && entry.path.length > 0, "entry.path should be a non-empty string");
                    assert(typeof entry.name === 'string' && entry.name.length > 0, "entry.name should be a non-empty string");
                    assert('associated_app' in entry, "entry should carry associated_app");
                }
                const dir = result.find((e) => e.name === 'a');
                const file = result.find((e) => e.name === 'deep.txt');
                assert(dir && dir.is_dir === true && dir.type === 'folder', "directory entry should have type 'folder'");
                assert(file && file.is_dir === false && String(file.type).includes('text/plain'), "text file should have a text/plain MIME type, got " + (file && file.type));
                pass("testFSReadDirRecursiveV1Shape passed");
            } catch (error) {
                fail("testFSReadDirRecursiveV1Shape failed:", error);
            } finally {
                try { await puter.fs.delete(base, { recursive: true }); } catch (e) {}
            }
        }
    },
];
