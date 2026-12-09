'use strict';
/**
 * Loaded into the relay's install (addon.js) on its second try. mediasoup picks
 * its prebuilt program by the Linux kernel's major version. Its kernel 7 build
 * needs newer system libraries than some systems have, Haven's own Docker image
 * included, and older kernels (a Synology NAS runs 4.4 or 5.10) get no build at
 * all. The kernel 6 build runs on all of them, so ask for that one.
 */
const os = require('os');

os.release = () => '6.0.0';
require('module').syncBuiltinESMExports();
