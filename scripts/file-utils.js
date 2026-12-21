const fs = require('fs');
const path = require('path');

function writeJsonAtomicSync(filePath, value, { pretty = false } = {}) {
  const contents = pretty
    ? JSON.stringify(value, null, 2)
    : JSON.stringify(value);
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`,
  );

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    fs.writeFileSync(tempPath, contents, { flag: 'wx' });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    throw error;
  }
}

module.exports = { writeJsonAtomicSync };
