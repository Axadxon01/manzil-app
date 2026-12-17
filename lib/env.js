'use strict';
/** Loyiha papkasidagi .env faylini (bo'lsa) o'qiydi. Muhitda allaqachon bor qiymatlar ustidan yozilmaydi. */
const fs = require('fs');
const path = require('path');

function load() {
  try {
    for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (_) {}
}

module.exports = { load };
