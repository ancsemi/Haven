'use strict';

// Uploads go through exiftool and ffmpeg where those are installed, on both
// databases (src/privacyPass.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { onBothServers } = require('./bothServers');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4bf0000000049454e44ae426082', 'hex');

// Both tools answer their version check and then fail at everything, so a
// file that goes through them is refused, and one that does not is let in.
const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-tools-'));
test.after(() => fs.rmSync(tools, { recursive: true, force: true }));
for (const [name, version] of [['EXIFTOOL', '12.70'], ['FFMPEG', 'ffmpeg version 6.0']]) {
  const file = path.join(tools, name.toLowerCase());
  fs.writeFileSync(file, `#!/bin/sh\ncase "$*" in *-ver*) echo "${version}";; *) exit 1;; esac\n`, { mode: 0o755 });
}
process.env.HAVEN_EXIFTOOL_PATH = path.join(tools, 'exiftool');
process.env.HAVEN_FFMPEG_PATH = path.join(tools, 'ffmpeg');

// Windows cannot run the shell scripts above.
const onServers = process.platform === 'win32' ? name => test(name, { skip: 'needs shell scripts' }, () => {}) : onBothServers;

onServers('location data is taken out with the tools installed', async (t, server) => {
  const { token } = await server.account('bob');
  const body = new FormData();
  body.append('avatar', new Blob([PNG], { type: 'image/png' }), 'pic.png');
  const res = await fetch(server.base + '/api/upload-avatar', { method: 'POST', headers: { authorization: 'Bearer ' + token }, body });
  assert.equal(res.status, 400, await res.text());
});
