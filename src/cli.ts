#!/usr/bin/env node
// Tiny launcher: check the Node version before loading anything that needs a new Node.
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  console.error(`diy.agent needs Node.js 22 or newer (you have ${process.version}). Get it from https://nodejs.org`);
  process.exit(1);
}
await import("./main.js");
