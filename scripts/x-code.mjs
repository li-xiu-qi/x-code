#!/usr/bin/env node
// Optional two-file launcher. Keep x-code.bundle.mjs usable on its own and in SEA.
import * as modules from 'node:module';

// Let Node choose a per-user cache and handle disabled/unavailable caches.
// Don't change NODE_OPTIONS or pass cache settings to unrelated tools.
modules.enableCompileCache?.();
await import('./x-code.bundle.mjs');
