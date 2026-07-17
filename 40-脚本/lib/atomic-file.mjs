import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function atomicWriteFile(filePath, content, pendingDirectory, options = {}) {
  const parentDirectory = path.dirname(filePath);
  const parentExisted = fs.existsSync(parentDirectory);
  fs.mkdirSync(parentDirectory, { recursive: true });
  fs.mkdirSync(pendingDirectory, { recursive: true });
  const pending = path.join(pendingDirectory, crypto.randomUUID() + '.tmp');
  try {
    fs.writeFileSync(pending, content, { encoding: 'utf8', flag: 'wx' });
    if (options.replace === false) {
      fs.linkSync(pending, filePath);
      try {
        fs.rmSync(pending);
      } catch {
        // 发布后的 pending 只是同一完整 inode 的非权威残留，不改变发布结果。
      }
    } else {
      fs.renameSync(pending, filePath);
    }
  } catch (error) {
    try {
      fs.rmSync(pending, { force: true });
    } catch {
      // 保留原始写入错误；唯一 pending 文件不会成为权威状态。
    }
    if (!parentExisted) {
      try {
        fs.rmdirSync(parentDirectory);
      } catch {
        // 只清理本次创建且仍为空的目录；并发产生的其他权威内容必须保留。
      }
    }
    throw error;
  }
}
