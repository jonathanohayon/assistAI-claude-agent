// DO NOT MERGE: planted red to prove the CI catches (1) a failing test and
// (2) a key-shaped string printed to the public log. Obviously fake: the key
// is built at run time from a fixed pattern, it is no credential of anything.
import assert from 'node:assert/strict';

const fakeKey = ['s', 'k-', 'proj-'].join('') + 'PlantedFakeCiProof'.repeat(3);
console.log(`planted-red: synthetic key-shaped string ${fakeKey}`);
assert.equal(1 + 1, 3, 'planted-red: this assertion is meant to fail');
