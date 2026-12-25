/// <reference types="node" />

// ui targets a browser environment; individual modules (such as logger) read process.env in production;
// This explicitly imports node types, ensuring the global declaration is not lost as dependencies change.
