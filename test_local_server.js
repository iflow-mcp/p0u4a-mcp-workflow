#!/usr/bin/env node
/**
 * Local test script for MCP server
 * This script uses relative imports to work locally
 */

// Create a simple mock that redirects to local modules
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

// Mock the package import to use local files
const Module = await import('module');
const originalResolve = Module.default._resolveFilename;
Module.default._resolveFilename = function (request, parent) {
  if (request === '@iflow-mcp/p0u4a-mcp-workflow') {
    return originalResolve.call(this, './dist/index.js', parent);
  }
  return originalResolve.call(this, request, parent);
};

// Now run the server
await import('./dist/server.js');