import { test } from 'brittle';

// Node 23 can await the last expression in a module that uses top-level await.
// Brittle resolves a test's promise only after imports finish, so registration
// in these modules must return synchronously.
export default function registerTest(...args) {
    test(...args);
}
