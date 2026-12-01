'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

async function fingerprint(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function copyFile(source, target, stat) {
  let output;
  try {
    output = await fsp.open(target, 'wx');
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const existing = await fsp.lstat(target);
    if (!existing.isFile() || existing.size !== stat.size) return 'conflict';
    return await fingerprint(source) === await fingerprint(target) ? 'identical' : 'conflict';
  }
  try {
    await pipeline(fs.createReadStream(source), output.createWriteStream());
    const current = await fsp.stat(source);
    if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) {
      throw new Error('复制期间源文件发生变化');
    }
    await fsp.utimes(target, stat.atime, stat.mtime);
    return 'copied';
  } catch (err) {
    await output.close().catch(() => {});
    try {
      await fsp.unlink(target);
    } catch (cleanupError) {
      throw new Error(err.message + '；清理未完成文件失败：' + cleanupError.message);
    }
    throw err;
  }
}

async function copyPhotos(root, destination, files, job) {
  const sourceRoot = await fsp.realpath(root);
  const targetRoot = await fsp.realpath(destination);
  if (!(await fsp.stat(targetRoot)).isDirectory()) throw new Error('目标必须是已有文件夹');
  if (inside(sourceRoot, targetRoot) || inside(targetRoot, sourceRoot)) {
    throw new Error('目标文件夹与源照片库不能重叠');
  }

  for (const rel of files) {
    job.current = rel;
    try {
      const source = await fsp.realpath(path.resolve(sourceRoot, rel));
      if (!inside(sourceRoot, source)) throw new Error('源文件超出照片库');
      const stat = await fsp.stat(source);
      if (!stat.isFile()) throw new Error('源路径已不是文件');
      const segments = rel.split('/');
      const name = segments.pop();
      let directory = targetRoot;
      for (const segment of segments) {
        directory = path.join(directory, segment);
        try {
          await fsp.mkdir(directory);
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
        }
        if (!(await fsp.lstat(directory)).isDirectory()) throw new Error('目标子目录与现有文件或链接冲突');
      }
      const result = await copyFile(source, path.join(directory, name), stat);
      job[result]++;
      if (result === 'conflict') job.issues.push({ rel, message: '同名但内容不同，保留目标文件' });
    } catch (err) {
      job.failed++;
      job.issues.push({ rel, message: err.message });
    }
    job.done++;
  }
}

module.exports = { copyPhotos };
