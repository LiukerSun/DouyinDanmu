const fs = require('node:fs');

// Windows cannot open directories through fs.openSync. File contents are flushed
// before the same-directory rename on both platforms; Unix also flushes the dir.
function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
async function syncDirectoryAsync(directory) {
  if (process.platform === 'win32') return;
  const handle = await fs.promises.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
module.exports = { syncDirectory, syncDirectoryAsync };
