'use strict';
const nodeFs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, execFile, spawn } = require('node:child_process');

const STAGE_PREFIX = '.tuckin-move-stage-';
const SRC_WORK_PREFIX = '.tuckin-src-work-';
const STAGE_META_FILE = 'meta.json';
const STAGE_WORK_SUBDIR = 'work';
const STAGE_PAYLOAD_SUBDIR = 'payload';
const COPY_CHUNK_BYTES = 256 * 1024;

function normalizePathKey(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePath(a, b) {
  return normalizePathKey(a) === normalizePathKey(b);
}

function makeNonce() {
  return `${process.pid}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

function getStagingDirForPair(src, dest) {
  const key = `${normalizePathKey(src)}|${normalizePathKey(dest)}`;
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
  return path.join(path.dirname(path.resolve(dest)), `${STAGE_PREFIX}${hash}`);
}

function getPayloadDir(stageDir) {
  return path.join(stageDir, STAGE_PAYLOAD_SUBDIR);
}

function getWorkDir(stageDir) {
  return path.join(stageDir, STAGE_WORK_SUBDIR);
}

function getMetaPath(stageDir) {
  return path.join(stageDir, STAGE_META_FILE);
}

function toRelJoin(base, rel) {
  return rel ? path.join(base, ...rel.split('/')) : base;
}

class CrossVolumeMoveError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'CrossVolumeMoveError';
    this.isCrossVolumeMoveError = true;
    this.code = details.code || 'CROSS_VOLUME_MOVE_FAILED';
    this.stage = details.stage || 'unknown';
    this.partial = !!details.partial;
    this.rolledBack = !!details.rolledBack;
    this.sourceIntact = details.sourceIntact !== false;
    this.hadPartialCleanup = !!details.hadPartialCleanup;
    this.sourceDir = details.sourceDir || null;
    this.targetDir = details.targetDir || null;
    this.stagingDir = details.stagingDir || null;
    this.payloadDir = details.payloadDir || (details.stagingDir ? getPayloadDir(details.stagingDir) : null);
    this.quarantineDir = details.quarantineDir || null;
    this.oldBackupPath = details.oldBackupPath || null;
    this.newStagingPath = details.newStagingPath || null;
    this.expectedOldSha256 = details.expectedOldSha256 || null;
    this.expectedNewSha256 = details.expectedNewSha256 || null;
    this.oldRestored = !!details.oldRestored;
    this.oldRestoreFailed = !!details.oldRestoreFailed;
    this.oldBackupPreserved = !!details.oldBackupPreserved;
    this.committed = !!details.committed;
    this.sourcePreserved = !!details.sourcePreserved;
    this.sourceIdentity = details.sourceIdentity || null;
    this.oldBackupIdentity = details.oldBackupIdentity || null;
    this.completedFiles = Array.isArray(details.completedFiles) ? details.completedFiles : [];
    this.remainingInSource = Array.isArray(details.remainingInSource) ? details.remainingInSource : [];
    this.onlyInStaging = Array.isArray(details.onlyInStaging) ? details.onlyInStaging : [];
    this.availableInQuarantine = Array.isArray(details.availableInQuarantine) ? details.availableInQuarantine : [];
    this.recoveredToSource = Array.isArray(details.recoveredToSource) ? details.recoveredToSource : [];
    this.restoreFailed = Array.isArray(details.restoreFailed) ? details.restoreFailed : [];
    this.conflicts = Array.isArray(details.conflicts) ? details.conflicts : [];
    this.lockedEntries = Array.isArray(details.lockedEntries) ? details.lockedEntries : [];
    this.missingInStaging = Array.isArray(details.missingInStaging) ? details.missingInStaging : [];
    this.corruptedInStaging = Array.isArray(details.corruptedInStaging) ? details.corruptedInStaging : [];
    this.missingInTarget = Array.isArray(details.missingInTarget) ? details.missingInTarget : [];
    this.corruptedInTarget = Array.isArray(details.corruptedInTarget) ? details.corruptedInTarget : [];
    this.addedInSource = Array.isArray(details.addedInSource) ? details.addedInSource : [];
    this.modifiedInSource = Array.isArray(details.modifiedInSource) ? details.modifiedInSource : [];
    this.failedEntries = Array.isArray(details.failedEntries) ? details.failedEntries : [];
    if (details.cause) this.cause = details.cause;
  }
}

function safeLstat(fsImpl, p) {
  try {
    return fsImpl.lstatSync(p);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function checkAbortSignal(signal) {
  if (signal && signal.aborted) {
    const err = new Error('跨盘移动已取消，原文件保持完整');
    err.code = 'MOVE_CANCELED';
    throw err;
  }
}

function createExclusiveDir(fsImpl, parentDir, prefix) {
  fsImpl.mkdirSync(parentDir, { recursive: true });
  for (let i = 0; i < 8; i++) {
    const dir = path.join(parentDir, `${prefix}${makeNonce()}`);
    try {
      fsImpl.mkdirSync(dir);
      return dir;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  const err = new Error('无法创建独占工作目录');
  err.code = 'EEXIST';
  throw err;
}

function* computeFileSha256Gen(filePath, fsImpl = nodeFs, sharedBuf = null, signal = null) {
  const hash = crypto.createHash('sha256');
  if (typeof fsImpl.openSync !== 'function' || typeof fsImpl.readSync !== 'function' || typeof fsImpl.closeSync !== 'function') {
    checkAbortSignal(signal);
    const data = fsImpl.readFileSync(filePath);
    hash.update(data);
    yield;
    return { sha256: hash.digest('hex'), size: data.length };
  }
  const buf = sharedBuf || Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const fd = fsImpl.openSync(filePath, 'r');
  let total = 0;
  try {
    while (true) {
      checkAbortSignal(signal);
      const bytesRead = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      total += bytesRead;
      yield;
    }
  } finally {
    try { fsImpl.closeSync(fd); } catch {}
  }
  return { sha256: hash.digest('hex'), size: total };
}

function computeFileSha256Sync(filePath, fsImpl = nodeFs, sharedBuf = null) {
  const g = computeFileSha256Gen(filePath, fsImpl, sharedBuf, null);
  while (true) {
    const s = g.next();
    if (s.done) return s.value;
  }
}

function isValidSha256Hex(s) {
  return typeof s === 'string' && /^[0-9a-f]{64}$/i.test(s);
}

function resolveSafeTargetPath(targetRoot, rel, isSingleFile = false) {
  if (!targetRoot || typeof targetRoot !== 'string') return null;
  const absRoot = path.resolve(targetRoot);
  if (isSingleFile) return absRoot;
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  const parts = rel.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p.includes('\\') || p.includes(':'))) return null;
  const resolved = path.resolve(absRoot, ...parts);
  const relCheck = path.relative(absRoot, resolved);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
  return resolved;
}

function detectNamedAdsWin32Sync(filePath) {
  const esc = s => String(s || '').replace(/'/g, "''");
  const nonce = makeNonce();
  const tmpPs1 = path.join(os.tmpdir(), `tuckin-ads-${nonce}.ps1`);
  const tmpRes = path.join(os.tmpdir(), `tuckin-ads-${nonce}.res.txt`);
  const ps = [
    '$ErrorActionPreference = "Stop"',
    '$cs = @\'',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class TuckInAdsCheck {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  private struct WIN32_FIND_STREAM_DATA {',
    '    public long StreamSize;',
    '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 296)]',
    '    public string cStreamName;',
    '  }',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  private static extern IntPtr FindFirstStreamW(string lpFileName, int InfoLevel, out WIN32_FIND_STREAM_DATA lpFindStreamData, uint dwFlags);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  private static extern bool FindNextStreamW(IntPtr hFindStream, out WIN32_FIND_STREAM_DATA lpFindStreamData);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern bool FindClose(IntPtr hFindFile);',
    '  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);',
    '  public static string Check(string path) {',
    '    WIN32_FIND_STREAM_DATA data;',
    '    IntPtr h = FindFirstStreamW(path, 0, out data, 0);',
    '    if (h == INVALID_HANDLE_VALUE) {',
    '      int err = Marshal.GetLastWin32Error();',
    '      if (err == 38) return "OK";',
    '      return "UNCONFIRMED:" + err;',
    '    }',
    '    try {',
    '      do {',
    '        string nm = data.cStreamName ?? "";',
    '        if (!string.Equals(nm, "::$DATA", StringComparison.OrdinalIgnoreCase)) {',
    '          return "HAS_ADS:" + nm;',
    '        }',
    '      } while (FindNextStreamW(h, out data));',
    '      int err = Marshal.GetLastWin32Error();',
    '      if (err != 38) return "UNCONFIRMED:" + err;',
    '      return "OK";',
    '    } finally {',
    '      FindClose(h);',
    '    }',
    '  }',
    '}',
    '\'@',
    'Add-Type -TypeDefinition $cs',
    `$st = [TuckInAdsCheck]::Check('${esc(path.resolve(filePath))}')`,
    `[System.IO.File]::WriteAllText('${esc(tmpRes)}', $st, (New-Object System.Text.UTF8Encoding($false)))`,
  ].join('\r\n');
  try {
    nodeFs.writeFileSync(tmpPs1, '\uFEFF' + ps, 'utf8');
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1], {
      windowsHide: true,
      stdio: 'pipe',
    });
    if (!nodeFs.existsSync(tmpRes)) return 'UNCONFIRMED:NO_RESULT';
    return String(nodeFs.readFileSync(tmpRes, 'utf8') || '').trim() || 'UNCONFIRMED:EMPTY';
  } catch (err) {
    return `UNCONFIRMED:${err?.code || 'HELPER_ERR'}`;
  } finally {
    try { if (nodeFs.existsSync(tmpPs1)) nodeFs.unlinkSync(tmpPs1); } catch {}
    try { if (nodeFs.existsSync(tmpRes)) nodeFs.unlinkSync(tmpRes); } catch {}
  }
}

function assertNoNamedAdsSync(srcPath, fsImpl = nodeFs, opts = {}) {
  if (typeof fsImpl.listNamedStreamsSync === 'function') {
    let streams;
    try {
      streams = fsImpl.listNamedStreamsSync(srcPath);
    } catch (err) {
      const e = new Error(`无法确认源文件是否包含 NTFS 附加数据流，已安全保留源件：${srcPath}`);
      e.code = 'UNSUPPORTED_NAMED_STREAMS';
      e.cause = err;
      throw e;
    }
    if (Array.isArray(streams) && streams.length > 0) {
      const e = new Error(`检测到源文件包含 NTFS 附加数据流（${streams[0]}），跨卷复制会丢失附加流，已安全保留源件`);
      e.code = 'UNSUPPORTED_NAMED_STREAMS';
      e.namedStreams = streams;
      throw e;
    }
    return;
  }
  // On real Windows NTFS, ADS is checked atomically on the exact exclusive quarantine handle
  // inside the batched Win32 disposal step (disposeQuarantinedAfterCommitGen), avoiding
  // per-file PowerShell C# compilation while preserving recoverable originals if ADS exists or is unconfirmed.
}

function win32MoveFileNoOverwriteSync(srcPath, destPath) {
  const esc = s => String(s || '').replace(/'/g, "''");
  const nonce = makeNonce();
  const tmpPs1 = path.join(os.tmpdir(), `tuckin-mvnoov-${nonce}.ps1`);
  const tmpRes = path.join(os.tmpdir(), `tuckin-mvnoov-${nonce}.res.txt`);
  const ps = [
    '$ErrorActionPreference = "Stop"',
    '$cs = @\'',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class TuckInMoveNoOverwrite {',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  private static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);',
    '  public static string Move(string src, string dst) {',
    '    if (MoveFileExW(src, dst, 0)) return "OK";',
    '    return "ERR:" + Marshal.GetLastWin32Error();',
    '  }',
    '}',
    '\'@',
    'Add-Type -TypeDefinition $cs',
    `$st = [TuckInMoveNoOverwrite]::Move('${esc(path.resolve(srcPath))}', '${esc(path.resolve(destPath))}')`,
    `[System.IO.File]::WriteAllText('${esc(tmpRes)}', $st, (New-Object System.Text.UTF8Encoding($false)))`,
  ].join('\r\n');
  try {
    nodeFs.writeFileSync(tmpPs1, '\uFEFF' + ps, 'utf8');
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1], {
      windowsHide: true,
      stdio: 'pipe',
    });
    const out = nodeFs.existsSync(tmpRes) ? String(nodeFs.readFileSync(tmpRes, 'utf8') || '').trim() : '';
    if (out === 'OK') return;
    if (out.startsWith('ERR:')) {
      const codeNum = Number(out.slice(4));
      let code = 'EPERM';
      if (codeNum === 183 || codeNum === 80) code = 'EEXIST';
      else if (codeNum === 17) code = 'EXDEV';
      else if (codeNum === 2 || codeNum === 3) code = 'ENOENT';
      else if (codeNum === 32 || codeNum === 33) code = 'EBUSY';
      else if (codeNum === 5) code = 'EPERM';
      const e = new Error(`原子重命名失败（Win32=${codeNum}）：${destPath}`);
      e.code = code;
      e.win32Error = codeNum;
      throw e;
    }
    const e = new Error(`原子重命名未返回有效结果：${destPath}`);
    e.code = 'EPERM';
    throw e;
  } finally {
    try { if (nodeFs.existsSync(tmpPs1)) nodeFs.unlinkSync(tmpPs1); } catch {}
    try { if (nodeFs.existsSync(tmpRes)) nodeFs.unlinkSync(tmpRes); } catch {}
  }
}

function captureFileIdentity(fsImpl, targetPath) {
  const st = safeLstat(fsImpl, targetPath);
  if (!st) return null;
  const ino = typeof st.ino === 'number' && Number.isFinite(st.ino) && st.ino > 0 ? st.ino : null;
  const dev = typeof st.dev === 'number' && Number.isFinite(st.dev) ? st.dev : null;
  return {
    path: path.resolve(targetPath),
    dev,
    ino,
    size: typeof st.size === 'number' ? st.size : null,
    isDir: !!(st.isDirectory && st.isDirectory()),
  };
}

function matchesFileIdentity(fsImpl, absDest, expectedIdentity, normDest) {
  if (!expectedIdentity || !expectedIdentity.ino || expectedIdentity.ino <= 0) return false;
  if (normDest && normalizePathKey(absDest) !== normDest) return false;
  const st = safeLstat(fsImpl, absDest);
  if (!st) return false;
  if (typeof st.ino !== 'number' || !Number.isFinite(st.ino) || st.ino <= 0) return false;
  if (st.ino !== expectedIdentity.ino) return false;
  if (expectedIdentity.dev !== null && expectedIdentity.dev !== undefined && typeof st.dev === 'number' && st.dev !== expectedIdentity.dev) {
    return false;
  }
  return true;
}

function win32VerifyAndRenameNoOverwriteSync(srcPath, destPath, expectedSha256) {
  const esc = s => String(s || '').replace(/'/g, "''");
  const nonce = makeNonce();
  const tmpPs1 = path.join(os.tmpdir(), `tuckin-vmv-${nonce}.ps1`);
  const tmpRes = path.join(os.tmpdir(), `tuckin-vmv-${nonce}.res.txt`);
  const ps = [
    '$ErrorActionPreference = "Stop"',
    '$cs = @\'',
    'using System;',
    'using System.IO;',
    'using System.Text;',
    'using System.Runtime.InteropServices;',
    'using System.Security.Cryptography;',
    'using Microsoft.Win32.SafeHandles;',
    'public static class TuckInVerifyRename {',
    '  private const uint GENERIC_READ = 0x80000000;',
    '  private const uint DELETE = 0x00010000;',
    '  private const uint FILE_SHARE_READ = 0x00000001;',
    '  private const uint OPEN_EXISTING = 3;',
    '  private const uint FILE_ATTRIBUTE_NORMAL = 0x80;',
    '  private const int FileRenameInfo = 3;',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  private static extern SafeFileHandle CreateFileW(string p, uint a, uint s, IntPtr sec, uint d, uint f, IntPtr t);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern bool SetFileInformationByHandle(SafeFileHandle h, int c, IntPtr info, uint sz);',
    '  private static string HashHandle(SafeFileHandle h) {',
    '    bool addedRef = false;',
    '    h.DangerousAddRef(ref addedRef);',
    '    try {',
    '      using (var nonOwning = new SafeFileHandle(h.DangerousGetHandle(), false))',
    '      using (var fs = new FileStream(nonOwning, FileAccess.Read, 65536, false))',
    '      using (var sha = SHA256.Create()) {',
    '        fs.Position = 0;',
    '        byte[] hash = sha.ComputeHash(fs);',
    '        return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();',
    '      }',
    '    } finally {',
    '      if (addedRef) h.DangerousRelease();',
    '    }',
    '  }',
    '  public static string VerifyAndRename(string src, string dst, string expectedSha256) {',
    '    using (SafeFileHandle h = CreateFileW(src, GENERIC_READ | DELETE, FILE_SHARE_READ, IntPtr.Zero, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero)) {',
    '      if (h.IsInvalid) return "ERR:" + Marshal.GetLastWin32Error();',
    '      string actual = HashHandle(h);',
    '      if (!string.Equals(actual, expectedSha256, StringComparison.OrdinalIgnoreCase)) {',
    '        return "CORRUPTED:" + actual;',
    '      }',
    '      byte[] nameBytes = Encoding.Unicode.GetBytes(dst);',
    '      int rootOffset = IntPtr.Size;',
    '      int lenOffset = rootOffset + IntPtr.Size;',
    '      int nameOffset = lenOffset + 4;',
    '      int totalSize = nameOffset + nameBytes.Length + 2;',
    '      IntPtr buf = Marshal.AllocHGlobal(totalSize);',
    '      try {',
    '        Marshal.WriteInt32(buf, 0, 0);',
    '        Marshal.WriteIntPtr(buf, rootOffset, IntPtr.Zero);',
    '        Marshal.WriteInt32(buf, lenOffset, nameBytes.Length);',
    '        Marshal.Copy(nameBytes, 0, IntPtr.Add(buf, nameOffset), nameBytes.Length);',
    '        Marshal.WriteInt16(buf, nameOffset + nameBytes.Length, 0);',
    '        if (SetFileInformationByHandle(h, FileRenameInfo, buf, (uint)totalSize)) return "OK";',
    '        return "ERR:" + Marshal.GetLastWin32Error();',
    '      } finally {',
    '        Marshal.FreeHGlobal(buf);',
    '      }',
    '    }',
    '  }',
    '}',
    '\'@',
    'Add-Type -TypeDefinition $cs',
    `$st = [TuckInVerifyRename]::VerifyAndRename('${esc(path.resolve(srcPath))}', '${esc(path.resolve(destPath))}', '${esc(expectedSha256)}')`,
    `[System.IO.File]::WriteAllText('${esc(tmpRes)}', $st, (New-Object System.Text.UTF8Encoding($false)))`,
  ].join('\r\n');
  try {
    nodeFs.writeFileSync(tmpPs1, '\uFEFF' + ps, 'utf8');
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1], {
      windowsHide: true,
      stdio: 'pipe',
    });
    const out = nodeFs.existsSync(tmpRes) ? String(nodeFs.readFileSync(tmpRes, 'utf8') || '').trim() : '';
    if (out === 'OK') return;
    if (out.startsWith('CORRUPTED:')) {
      const actualSha = out.slice('CORRUPTED:'.length);
      const e = new Error(`暂存文件在原子提交前摘要校验不一致：${srcPath}`);
      e.code = 'STAGING_INTEGRITY_FAILED';
      e.actualSha256 = actualSha;
      throw e;
    }
    if (out.startsWith('ERR:')) {
      const codeNum = Number(out.slice(4));
      let code = 'EPERM';
      if (codeNum === 183 || codeNum === 80) code = 'EEXIST';
      else if (codeNum === 17) code = 'EXDEV';
      else if (codeNum === 2 || codeNum === 3) code = 'ENOENT';
      else if (codeNum === 32 || codeNum === 33) code = 'EBUSY';
      else if (codeNum === 5) code = 'EPERM';
      const e = new Error(`受保护原子重命名失败（Win32=${codeNum}）：${destPath}`);
      e.code = code;
      e.win32Error = codeNum;
      throw e;
    }
    const e = new Error(`受保护原子重命名未返回有效结果：${destPath}`);
    e.code = 'EPERM';
    throw e;
  } finally {
    try { if (nodeFs.existsSync(tmpPs1)) nodeFs.unlinkSync(tmpPs1); } catch {}
    try { if (nodeFs.existsSync(tmpRes)) nodeFs.unlinkSync(tmpRes); } catch {}
  }
}

function verifyAndAtomicRenameNoOverwriteSync(fsImpl, srcPath, destPath, expectedSha256, sharedBuf, opts = {}) {
  if (
    fsImpl === nodeFs &&
    process.platform === 'win32' &&
    !opts.disableWin32MoveNoOverwrite &&
    isValidSha256Hex(expectedSha256)
  ) {
    return win32VerifyAndRenameNoOverwriteSync(srcPath, destPath, expectedSha256);
  }
  if (isValidSha256Hex(expectedSha256)) {
    const preHash = computeFileSha256Sync(srcPath, fsImpl, sharedBuf);
    if (preHash.sha256 !== expectedSha256) {
      const e = new Error(`暂存文件在原子提交前摘要校验不一致：${srcPath}`);
      e.code = 'STAGING_INTEGRITY_FAILED';
      e.actualSha256 = preHash.sha256;
      throw e;
    }
  }
  return atomicRenameNoOverwriteSync(fsImpl, srcPath, destPath, opts);
}

const WIN32_MOVE_WORKER_IDLE_MS = 5000;
const WIN32_MOVE_WORKER_PS1 = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)',
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  '$cs = @\'',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class TuckInMoveNoOverwrite {',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  private static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);',
  '  public static string Move(string src, string dst) {',
  '    if (MoveFileExW(src, dst, 0)) return "OK";',
  '    return "ERR:" + Marshal.GetLastWin32Error();',
  '  }',
  '}',
  '\'@',
  'Add-Type -TypeDefinition $cs',
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($null -eq $line) { break }',
  '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
  '  $id = ""',
  '  try {',
  '    $req = $line | ConvertFrom-Json',
  '    $id = [string]$req.id',
  '    $st = [TuckInMoveNoOverwrite]::Move([string]$req.src, [string]$req.dst)',
  '    $resp = @{ id = $id; status = $st } | ConvertTo-Json -Compress',
  '    [Console]::Out.WriteLine($resp)',
  '    [Console]::Out.Flush()',
  '  } catch {',
  '    $resp = @{ id = $id; status = "ERR:5" } | ConvertTo-Json -Compress',
  '    [Console]::Out.WriteLine($resp)',
  '    [Console]::Out.Flush()',
  '  }',
  '}',
].join('\r\n');

function mapWin32MoveError(codeNum, destPath, prefix = '原子重命名失败') {
  let code = 'EPERM';
  if (codeNum === 183 || codeNum === 80) code = 'EEXIST';
  else if (codeNum === 17) code = 'EXDEV';
  else if (codeNum === 2 || codeNum === 3) code = 'ENOENT';
  else if (codeNum === 32 || codeNum === 33) code = 'EBUSY';
  else if (codeNum === 5) code = 'EPERM';
  const e = new Error(`${prefix}（Win32=${codeNum}）：${destPath}`);
  e.code = code;
  e.win32Error = codeNum;
  return e;
}

const win32MoveWorkerState = {
  child: null,
  scriptPath: null,
  stdoutBuf: '',
  idleTimer: null,
  inFlight: null,
  queue: [],
  nextId: 1,
};

function clearWin32MoveWorkerIdleTimer() {
  if (win32MoveWorkerState.idleTimer) {
    clearTimeout(win32MoveWorkerState.idleTimer);
    win32MoveWorkerState.idleTimer = null;
  }
}

function scheduleWin32MoveWorkerIdleShutdown() {
  clearWin32MoveWorkerIdleTimer();
  if (!win32MoveWorkerState.child || win32MoveWorkerState.inFlight || win32MoveWorkerState.queue.length > 0) return;
  const timer = setTimeout(() => {
    win32MoveWorkerState.idleTimer = null;
    if (!win32MoveWorkerState.inFlight && win32MoveWorkerState.queue.length === 0 && win32MoveWorkerState.child) {
      const ch = win32MoveWorkerState.child;
      win32MoveWorkerState.child = null;
      win32MoveWorkerState.scriptPath = null;
      win32MoveWorkerState.stdoutBuf = '';
      try { ch.stdin.end(); } catch {}
    }
  }, WIN32_MOVE_WORKER_IDLE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  win32MoveWorkerState.idleTimer = timer;
}

function cleanupWin32MoveWorkerScript(scriptPath) {
  if (!scriptPath) return;
  try { if (nodeFs.existsSync(scriptPath)) nodeFs.unlinkSync(scriptPath); } catch {}
}

function handleWin32MoveWorkerTermination(errReason, targetChild = null) {
  if (targetChild && win32MoveWorkerState.child !== targetChild) return;
  clearWin32MoveWorkerIdleTimer();
  const ch = win32MoveWorkerState.child;
  win32MoveWorkerState.child = null;
  win32MoveWorkerState.scriptPath = null;
  win32MoveWorkerState.stdoutBuf = '';
  if (ch && ch.stdin && !ch.stdin.destroyed && !ch.stdin.writableEnded) {
    try { ch.stdin.end(); } catch {}
  }

  // NEVER resend an in-flight MoveFileExW operation whose outcome is uncertain!
  if (win32MoveWorkerState.inFlight) {
    const req = win32MoveWorkerState.inFlight;
    win32MoveWorkerState.inFlight = null;
    const e = new Error(`原子重命名助手进程异常退出，操作状态不确定（未重发）：${req.dst}`);
    e.code = 'EPERM';
    e.uncertain = true;
    if (errReason) e.cause = errReason;
    req.reject(e);
  }

  // Queued requests that were NEVER written to stdin can safely proceed on a fresh worker
  if (win32MoveWorkerState.queue.length > 0 && !errReason?.spawnFailed) {
    pumpWin32MoveWorker();
  } else if (win32MoveWorkerState.queue.length > 0) {
    const pending = win32MoveWorkerState.queue.splice(0);
    for (const req of pending) {
      const e = new Error(`无法启动原子重命名助手进程：${req.dst}`);
      e.code = 'EPERM';
      if (errReason) e.cause = errReason;
      req.reject(e);
    }
  }
}

function ensureWin32MoveWorker() {
  if (win32MoveWorkerState.child) {
    const st = win32MoveWorkerState.child.stdin;
    if (st && !st.destroyed && !st.writableEnded && st.writable) return true;
    const stale = win32MoveWorkerState.child;
    win32MoveWorkerState.child = null;
    win32MoveWorkerState.scriptPath = null;
    win32MoveWorkerState.stdoutBuf = '';
    if (stale && stale.stdin && !stale.stdin.destroyed && !stale.stdin.writableEnded) {
      try { stale.stdin.end(); } catch {}
    }
  }
  const nonce = makeNonce();
  const scriptPath = path.join(os.tmpdir(), `tuckin-mvworker-${nonce}.ps1`);
  try {
    nodeFs.writeFileSync(scriptPath, '\uFEFF' + WIN32_MOVE_WORKER_PS1, 'utf8');
  } catch (err) {
    cleanupWin32MoveWorkerScript(scriptPath);
    err.spawnFailed = true;
    handleWin32MoveWorkerTermination(err);
    return false;
  }

  let child;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    cleanupWin32MoveWorkerScript(scriptPath);
    err.spawnFailed = true;
    handleWin32MoveWorkerTermination(err);
    return false;
  }

  let scriptCleaned = false;
  const cleanupThisScript = () => {
    if (scriptCleaned) return;
    scriptCleaned = true;
    cleanupWin32MoveWorkerScript(scriptPath);
  };

  win32MoveWorkerState.child = child;
  win32MoveWorkerState.scriptPath = scriptPath;
  win32MoveWorkerState.stdoutBuf = '';

  if (child.stdin) {
    child.stdin.on('error', err => {
      if (win32MoveWorkerState.child !== child) return;
      handleWin32MoveWorkerTermination(err, child);
    });
  }
  if (child.stderr) {
    child.stderr.on('error', () => {});
  }
  if (child.stdout) {
    child.stdout.on('error', err => {
      if (win32MoveWorkerState.child !== child) return;
      handleWin32MoveWorkerTermination(err, child);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (win32MoveWorkerState.child !== child) return;
      win32MoveWorkerState.stdoutBuf += chunk;
      let idx;
      while ((idx = win32MoveWorkerState.stdoutBuf.indexOf('\n')) !== -1) {
        const line = win32MoveWorkerState.stdoutBuf.slice(0, idx).trim();
        win32MoveWorkerState.stdoutBuf = win32MoveWorkerState.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const req = win32MoveWorkerState.inFlight;
        if (!req || String(msg.id) !== String(req.id)) continue;
        win32MoveWorkerState.inFlight = null;
        const st = String(msg.status || '');
        if (st === 'OK') {
          req.resolve();
        } else if (st.startsWith('ERR:')) {
          req.reject(mapWin32MoveError(Number(st.slice(4)), req.dst));
        } else {
          const e = new Error(`原子重命名未返回有效结果：${req.dst}`);
          e.code = 'EPERM';
          req.reject(e);
        }
        pumpWin32MoveWorker();
      }
    });
  }

  child.on('error', err => {
    cleanupThisScript();
    if (win32MoveWorkerState.child !== child) return;
    err.spawnFailed = true;
    handleWin32MoveWorkerTermination(err, child);
  });

  child.on('close', code => {
    cleanupThisScript();
    if (win32MoveWorkerState.child !== child) return;
    handleWin32MoveWorkerTermination(code ? new Error(`exit ${code}`) : null, child);
  });

  return true;
}

function pumpWin32MoveWorker() {
  if (win32MoveWorkerState.inFlight) return;
  if (win32MoveWorkerState.queue.length === 0) {
    scheduleWin32MoveWorkerIdleShutdown();
    return;
  }
  clearWin32MoveWorkerIdleTimer();
  if (!ensureWin32MoveWorker()) return;
  const activeChild = win32MoveWorkerState.child;
  const req = win32MoveWorkerState.queue.shift();
  win32MoveWorkerState.inFlight = req;
  try {
    activeChild.stdin.write(
      JSON.stringify({ id: req.id, src: req.src, dst: req.dst }) + '\n',
      'utf8'
    );
  } catch (err) {
    handleWin32MoveWorkerTermination(err, activeChild);
  }
}

function win32MoveFileNoOverwriteAsync(srcPath, destPath) {
  return new Promise((resolve, reject) => {
    const id = String(win32MoveWorkerState.nextId++);
    win32MoveWorkerState.queue.push({
      id,
      src: path.resolve(srcPath),
      dst: path.resolve(destPath),
      resolve,
      reject,
    });
    pumpWin32MoveWorker();
  });
}

function atomicRenameNoOverwriteSync(fsImpl, srcPath, destPath, opts = {}) {
  if (typeof fsImpl.renameNoOverwriteSync === 'function') {
    return fsImpl.renameNoOverwriteSync(srcPath, destPath);
  }
  if (fsImpl === nodeFs && process.platform === 'win32' && !opts.disableWin32MoveNoOverwrite) {
    return win32MoveFileNoOverwriteSync(srcPath, destPath);
  }
  if (safeLstat(fsImpl, destPath)) {
    const e = new Error(`目标路径已存在其他文件或目录：${destPath}`);
    e.code = 'EEXIST';
    throw e;
  }
  fsImpl.renameSync(srcPath, destPath);
}

async function atomicRenameNoOverwriteAsync(fsImpl, srcPath, destPath, opts = {}) {
  if (typeof fsImpl.renameNoOverwriteAsync === 'function') {
    return fsImpl.renameNoOverwriteAsync(srcPath, destPath);
  }
  if (typeof fsImpl.renameNoOverwriteSync === 'function') {
    return fsImpl.renameNoOverwriteSync(srcPath, destPath);
  }
  if (fsImpl === nodeFs && process.platform === 'win32' && !opts.disableWin32MoveNoOverwrite) {
    return win32MoveFileNoOverwriteAsync(srcPath, destPath);
  }
  if (safeLstat(fsImpl, destPath)) {
    const e = new Error(`目标路径已存在其他文件或目录：${destPath}`);
    e.code = 'EEXIST';
    throw e;
  }
  fsImpl.renameSync(srcPath, destPath);
}

function* copyFileExclusiveAndHashGen(srcPath, exclusiveDestPath, fsImpl = nodeFs, sharedBuf = null, signal = null, onChunk = null, opts = {}) {
  assertNoNamedAdsSync(srcPath, fsImpl, opts);
  const hash = crypto.createHash('sha256');
  if (
    typeof fsImpl.openSync !== 'function' ||
    typeof fsImpl.readSync !== 'function' ||
    typeof fsImpl.writeSync !== 'function' ||
    typeof fsImpl.closeSync !== 'function'
  ) {
    checkAbortSignal(signal);
    if (fsImpl.existsSync(exclusiveDestPath)) {
      const e = new Error(`临时文件已存在：${exclusiveDestPath}`);
      e.code = 'EEXIST';
      throw e;
    }
    const data = fsImpl.readFileSync(srcPath);
    hash.update(data);
    fsImpl.writeFileSync(exclusiveDestPath, data, { flag: 'wx' });
    const copiedSha256 = hash.digest('hex');
    yield;
    const verify = yield* computeFileSha256Gen(exclusiveDestPath, fsImpl, sharedBuf, signal);
    if (verify.size !== data.length || verify.sha256 !== copiedSha256) {
      const err = new Error('目标文件写入校验不一致');
      err.code = 'COPY_VERIFY_FAILED';
      throw err;
    }
    return { sha256: copiedSha256, size: data.length };
  }

  const buf = sharedBuf || Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const rfd = fsImpl.openSync(srcPath, 'r');
  let wfd = null;
  let total = 0;
  try {
    wfd = fsImpl.openSync(exclusiveDestPath, 'wx');
    while (true) {
      checkAbortSignal(signal);
      const bytesRead = fsImpl.readSync(rfd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) {
        checkAbortSignal(signal);
        const written = fsImpl.writeSync(wfd, buf, offset, bytesRead - offset, null);
        if (written <= 0) {
          const err = new Error('写入目标文件中断');
          err.code = 'EIO';
          throw err;
        }
        offset += written;
      }
      total += bytesRead;
      if (typeof onChunk === 'function') onChunk(total);
      yield;
    }
  } finally {
    if (wfd !== null) {
      try { fsImpl.closeSync(wfd); } catch {}
    }
    try { fsImpl.closeSync(rfd); } catch {}
  }

  const copiedSha256 = hash.digest('hex');
  const verify = yield* computeFileSha256Gen(exclusiveDestPath, fsImpl, buf, signal);
  if (verify.size !== total || verify.sha256 !== copiedSha256) {
    const err = new Error('目标文件写入校验不一致');
    err.code = 'COPY_VERIFY_FAILED';
    throw err;
  }
  return { sha256: copiedSha256, size: total };
}

function copyFileExclusiveAndHashSync(srcPath, exclusiveDestPath, fsImpl = nodeFs, sharedBuf = null, opts = {}) {
  const g = copyFileExclusiveAndHashGen(srcPath, exclusiveDestPath, fsImpl, sharedBuf, null, null, opts);
  while (true) {
    const s = g.next();
    if (s.done) return s.value;
  }
}

function detectSymlinkIsDir(fsImpl, linkPath, linkTarget) {
  try {
    const st = fsImpl.statSync(linkPath);
    if (st && st.isDirectory()) return true;
  } catch {
    if (/[\\/]$/.test(String(linkTarget || ''))) return true;
  }
  return false;
}

function createSymlinkSafe(fsImpl, linkTarget, destPath, isDirTarget) {
  if (process.platform === 'win32') {
    if (isDirTarget) {
      try {
        fsImpl.symlinkSync(linkTarget, destPath, 'junction');
        return;
      } catch {
        const absTarget = path.resolve(path.dirname(destPath), linkTarget);
        try {
          fsImpl.symlinkSync(absTarget, destPath, 'junction');
          return;
        } catch {
          fsImpl.symlinkSync(linkTarget, destPath, 'dir');
          return;
        }
      }
    }
    fsImpl.symlinkSync(linkTarget, destPath, 'file');
    return;
  }
  fsImpl.symlinkSync(linkTarget, destPath);
}

function removeSymlinkSafe(fsImpl, linkPath) {
  const st = safeLstat(fsImpl, linkPath);
  if (!st) return;
  if (!st.isSymbolicLink()) {
    const err = new Error(`路径已不再是符号链接：${linkPath}`);
    err.code = 'SRC_MODIFIED_DURING_MOVE';
    throw err;
  }
  try {
    fsImpl.unlinkSync(linkPath);
  } catch (err) {
    if (process.platform === 'win32' && err && (err.code === 'EPERM' || err.code === 'EISDIR' || err.code === 'EACCES')) {
      fsImpl.rmdirSync(linkPath);
      return;
    }
    throw err;
  }
}

function buildDirectoryManifest(rootDir, fsImpl = nodeFs) {
  const dirs = [];
  const files = [];
  const symlinks = [];

  function walk(absDir, relDir) {
    const names = fsImpl.readdirSync(absDir);
    names.sort();
    for (const name of names) {
      const absPath = path.join(absDir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;
      const st = fsImpl.lstatSync(absPath);
      if (st.isSymbolicLink()) {
        const linkTarget = fsImpl.readlinkSync(absPath);
        const isDirTarget = detectSymlinkIsDir(fsImpl, absPath, linkTarget);
        symlinks.push({ rel: relPath, linkTarget, isDirTarget });
        continue;
      }
      if (st.isDirectory()) {
        dirs.push(relPath);
        walk(absPath, relPath);
        continue;
      }
      if (st.isFile()) {
        files.push({
          rel: relPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
          ino: st.ino || 0,
          dev: st.dev || 0,
          copiedSha256: null,
        });
        continue;
      }
      const err = new Error(`不支持移动特殊文件系统对象：${relPath}`);
      err.code = 'UNSUPPORTED_ENTRY_TYPE';
      throw err;
    }
  }

  walk(rootDir, '');
  return { dirs, files, symlinks };
}

function readStageMeta(fsImpl, stageDir) {
  const metaPath = getMetaPath(stageDir);
  try {
    if (!fsImpl.existsSync(metaPath)) return null;
    const raw = JSON.parse(fsImpl.readFileSync(metaPath, 'utf8'));
    if (raw && typeof raw === 'object' && (raw.version === 2 || raw.version === 1)) return raw;
  } catch {}
  return null;
}

function writeStageMetaStrict(fsImpl, stageDir, meta) {
  const metaPath = getMetaPath(stageDir);
  const tmpPath = path.join(stageDir, `meta.${makeNonce()}.tmp`);
  const text = JSON.stringify(meta, null, 2);
  try {
    fsImpl.writeFileSync(tmpPath, text, { encoding: 'utf8', flag: 'wx' });
    const parsed = JSON.parse(fsImpl.readFileSync(tmpPath, 'utf8'));
    if (!parsed || parsed.version !== meta.version) {
      throw Object.assign(new Error('恢复日志回读校验失败'), { code: 'JOURNAL_VERIFY_FAILED' });
    }
    fsImpl.renameSync(tmpPath, metaPath);
  } catch (err) {
    try { if (fsImpl.existsSync(tmpPath)) fsImpl.unlinkSync(tmpPath); } catch {}
    const jErr = new Error(`无法可靠写入跨盘恢复日志：${err?.message || err}`);
    jErr.code = 'JOURNAL_WRITE_FAILED';
    jErr.cause = err;
    throw jErr;
  }
}

function* verifyPayloadTreeGen(fsImpl, payloadDir, expectedFilesMap, expectedDirs, expectedSymlinksMap, sharedBuf, signal) {
  const missing = [];
  const corrupted = [];
  const extra = [];
  const presentVerified = [];

  if (!fsImpl.existsSync(payloadDir)) {
    return { ok: false, missing: [...expectedFilesMap.keys()], corrupted: [], extra: [], presentVerified: [] };
  }

  let actual;
  try {
    actual = buildDirectoryManifest(payloadDir, fsImpl);
  } catch (err) {
    return { ok: false, missing: [], corrupted: [{ rel: '.', reason: err?.message || 'manifest-error' }], extra: [], presentVerified: [] };
  }

  const actualFileSet = new Set(actual.files.map(f => f.rel));
  const actualDirSet = new Set(actual.dirs);
  const actualSymMap = new Map(actual.symlinks.map(s => [s.rel, s.linkTarget]));

  for (const [rel, rec] of expectedFilesMap.entries()) {
    if (!actualFileSet.has(rel)) {
      missing.push(rel);
      continue;
    }
    const full = toRelJoin(payloadDir, rel);
    try {
      const cur = yield* computeFileSha256Gen(full, fsImpl, sharedBuf, signal);
      if (cur.sha256 !== rec.sha256) {
        corrupted.push({ rel, expectedSha256: rec.sha256, actualSha256: cur.sha256 });
      } else {
        presentVerified.push(rel);
      }
    } catch (readErr) {
      corrupted.push({ rel, expectedSha256: rec.sha256, reason: readErr?.code || readErr?.message || 'read-failed' });
    }
  }

  for (const relDir of expectedDirs) {
    if (!actualDirSet.has(relDir)) missing.push(relDir + '/');
  }

  for (const [rel, target] of expectedSymlinksMap.entries()) {
    if (!actualSymMap.has(rel)) {
      missing.push(rel);
    } else if (actualSymMap.get(rel) !== target) {
      corrupted.push({ rel, expectedTarget: target, actualTarget: actualSymMap.get(rel) });
    }
  }

  for (const f of actual.files) {
    if (!expectedFilesMap.has(f.rel)) extra.push(f.rel);
  }
  for (const s of actual.symlinks) {
    if (!expectedSymlinksMap.has(s.rel)) extra.push(s.rel);
  }

  return {
    ok: missing.length === 0 && corrupted.length === 0 && extra.length === 0,
    missing,
    corrupted,
    extra,
    presentVerified,
  };
}

function verifyStagingCompletenessSync(stageDir, fsImpl = nodeFs) {
  const meta = readStageMeta(fsImpl, stageDir);
  if (!meta) return { ok: false, reason: 'missing-meta', presentVerified: [], missing: [], corrupted: [] };
  const payloadDir = getPayloadDir(stageDir);
  const expectedFiles = new Map(Object.entries(meta.originalManifest?.files || meta.copiedFiles || {}));
  const expectedDirs = Array.isArray(meta.originalManifest?.dirs) ? meta.originalManifest.dirs : [];
  const expectedSyms = new Map(Object.entries(meta.originalManifest?.symlinks || meta.copiedSymlinks || {}));
  const sharedBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const g = verifyPayloadTreeGen(fsImpl, payloadDir, expectedFiles, expectedDirs, expectedSyms, sharedBuf, null);
  while (true) {
    const s = g.next();
    if (s.done) return { ...s.value, complete: !!s.value.ok, meta };
  }
}

function removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf) {
  if (!fsImpl.existsSync(stageDir)) return { removed: true, untouchedFiles: [] };
  const untouchedFiles = [];
  const payloadDir = getPayloadDir(stageDir);
  const workDir = getWorkDir(stageDir);

  if (fsImpl.existsSync(workDir)) {
    try {
      for (const name of fsImpl.readdirSync(workDir)) {
        const full = path.join(workDir, name);
        try {
          const st = safeLstat(fsImpl, full);
          if (st && st.isFile() && name.startsWith('part.')) fsImpl.unlinkSync(full);
          else untouchedFiles.push(`work/${name}`);
        } catch { untouchedFiles.push(`work/${name}`); }
      }
      if (fsImpl.readdirSync(workDir).length === 0) fsImpl.rmdirSync(workDir);
    } catch {}
  }

  if (fsImpl.existsSync(payloadDir)) {
    function walkCleanPayload(absDir, relDir) {
      let entries = [];
      try { entries = fsImpl.readdirSync(absDir); } catch { return; }
      for (const name of entries) {
        const full = path.join(absDir, name);
        const rel = relDir ? `${relDir}/${name}` : name;
        const st = safeLstat(fsImpl, full);
        if (!st) continue;
        if (st.isSymbolicLink()) {
          const expected = symlinkMap.get(rel);
          let curTarget = null;
          try { curTarget = fsImpl.readlinkSync(full); } catch {}
          if (expected !== undefined && curTarget === expected) {
            try { removeSymlinkSafe(fsImpl, full); } catch { untouchedFiles.push(rel); }
          } else {
            untouchedFiles.push(rel);
          }
          continue;
        }
        if (st.isDirectory()) {
          walkCleanPayload(full, rel);
          try {
            if (fsImpl.readdirSync(full).length === 0) fsImpl.rmdirSync(full);
          } catch {}
          continue;
        }
        if (st.isFile()) {
          const rec = copiedMap.get(rel);
          if (!rec) {
            untouchedFiles.push(rel);
            continue;
          }
          try {
            const cur = computeFileSha256Sync(full, fsImpl, sharedBuf);
            if (cur.sha256 === rec.sha256) {
              fsImpl.unlinkSync(full);
            } else {
              untouchedFiles.push(rel);
            }
          } catch {
            untouchedFiles.push(rel);
          }
        }
      }
    }
    walkCleanPayload(payloadDir, '');
    try {
      if (fsImpl.existsSync(payloadDir) && fsImpl.readdirSync(payloadDir).length === 0) fsImpl.rmdirSync(payloadDir);
    } catch {}
  }

  if (untouchedFiles.length === 0) {
    const metaPath = getMetaPath(stageDir);
    try { if (fsImpl.existsSync(metaPath)) fsImpl.unlinkSync(metaPath); } catch {}
    try {
      for (const name of fsImpl.readdirSync(stageDir)) {
        if (name.startsWith('meta.') && name.endsWith('.tmp')) {
          try { fsImpl.unlinkSync(path.join(stageDir, name)); } catch {}
        }
      }
    } catch {}
    try {
      if (fsImpl.existsSync(stageDir) && fsImpl.readdirSync(stageDir).length === 0) {
        fsImpl.rmdirSync(stageDir);
        return { removed: true, untouchedFiles: [] };
      }
    } catch {}
  }
  return { removed: !fsImpl.existsSync(stageDir), untouchedFiles };
}

function cleanupEmptyStageWrapper(fsImpl, stageDir) {
  try {
    const metaPath = getMetaPath(stageDir);
    if (fsImpl.existsSync(metaPath)) fsImpl.unlinkSync(metaPath);
    const workDir = getWorkDir(stageDir);
    if (fsImpl.existsSync(workDir)) {
      for (const n of fsImpl.readdirSync(workDir)) {
        if (n.startsWith('part.')) {
          try { fsImpl.unlinkSync(path.join(workDir, n)); } catch {}
        }
      }
      if (fsImpl.readdirSync(workDir).length === 0) fsImpl.rmdirSync(workDir);
    }
    for (const n of fsImpl.readdirSync(stageDir)) {
      if (n.startsWith('meta.') && n.endsWith('.tmp')) {
        try { fsImpl.unlinkSync(path.join(stageDir, n)); } catch {}
      }
    }
    if (fsImpl.readdirSync(stageDir).length === 0) fsImpl.rmdirSync(stageDir);
  } catch {}
}

function cleanupEmptyDirIfEmpty(fsImpl, dir) {
  if (!dir) return;
  try {
    if (fsImpl.existsSync(dir) && fsImpl.readdirSync(dir).length === 0) {
      fsImpl.rmdirSync(dir);
    }
  } catch {}
}

function buildWin32ExclusiveDisposePs1(manifestPath, resultPath) {
  const esc = s => String(s || '').replace(/'/g, "''");
  return [
    '$ErrorActionPreference = "Stop"',
    '$cs = @\'',
    'using System;',
    'using System.IO;',
    'using System.Runtime.InteropServices;',
    'using System.Security.Cryptography;',
    'using Microsoft.Win32.SafeHandles;',
    'public static class TuckInExDispose {',
    '  private const uint GENERIC_READ = 0x80000000;',
    '  private const uint DELETE = 0x00010000;',
    '  private const uint FILE_SHARE_READ = 0x00000001;',
    '  private const uint OPEN_EXISTING = 3;',
    '  private const uint FILE_ATTRIBUTE_NORMAL = 0x80;',
    '  private const int FileDispositionInfo = 4;',
    '  private const int FileStreamInfo = 7;',
    '  private const int ERROR_MORE_DATA = 234;',
    '  private const int ERROR_HANDLE_EOF = 38;',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  private struct FILE_DISPOSITION_INFO { [MarshalAs(UnmanagedType.U1)] public bool DeleteFile; }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  private struct FILETIME { public uint dwLowDateTime; public uint dwHighDateTime; }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  private struct BY_HANDLE_FILE_INFORMATION {',
    '    public uint dwFileAttributes;',
    '    public FILETIME ftCreationTime;',
    '    public FILETIME ftLastAccessTime;',
    '    public FILETIME ftLastWriteTime;',
    '    public uint dwVolumeSerialNumber;',
    '    public uint nFileSizeHigh;',
    '    public uint nFileSizeLow;',
    '    public uint nNumberOfLinks;',
    '    public uint nFileIndexHigh;',
    '    public uint nFileIndexLow;',
    '  }',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  private static extern SafeFileHandle CreateFileW(string p, uint a, uint s, IntPtr sec, uint d, uint f, IntPtr t);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern bool SetFileInformationByHandle(SafeFileHandle h, int c, ref FILE_DISPOSITION_INFO i, int sz);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern bool GetFileInformationByHandleEx(SafeFileHandle hFile, int FileInformationClass, IntPtr lpFileInformation, uint dwBufferSize);',
    '  private static string CheckAdsByHandle(SafeFileHandle h) {',
    '    int bufSize = 16384;',
    '    while (bufSize <= 1048576) {',
    '      IntPtr buf = Marshal.AllocHGlobal(bufSize);',
    '      try {',
    '        if (GetFileInformationByHandleEx(h, FileStreamInfo, buf, (uint)bufSize)) {',
    '          int pos = 0;',
    '          while (pos >= 0 && pos + 24 <= bufSize) {',
    '            int nextOffset = Marshal.ReadInt32(buf, pos);',
    '            int nameBytes = Marshal.ReadInt32(buf, pos + 4);',
    '            if (nameBytes <= 0 || pos + 24 + nameBytes > bufSize) break;',
    '            string nm = Marshal.PtrToStringUni(IntPtr.Add(buf, pos + 24), nameBytes / 2) ?? "";',
    '            if (!string.Equals(nm, "::$DATA", StringComparison.OrdinalIgnoreCase)) {',
    '              return "HAS_ADS:" + nm;',
    '            }',
    '            if (nextOffset == 0) break;',
    '            pos += nextOffset;',
    '          }',
    '          return "OK";',
    '        }',
    '        int err = Marshal.GetLastWin32Error();',
    '        if (err == ERROR_HANDLE_EOF) return "OK";',
    '        if (err == ERROR_MORE_DATA) {',
    '          bufSize *= 2;',
    '          continue;',
    '        }',
    '        return "ADS_UNCONFIRMED:" + err;',
    '      } finally {',
    '        Marshal.FreeHGlobal(buf);',
    '      }',
    '    }',
    '    return "ADS_UNCONFIRMED:BUFFER_TOO_LARGE";',
    '  }',
    '  private static string HashHandle(SafeFileHandle h) {',
    '    bool addedRef = false;',
    '    h.DangerousAddRef(ref addedRef);',
    '    try {',
    '      using (var nonOwning = new SafeFileHandle(h.DangerousGetHandle(), false))',
    '      using (var fs = new FileStream(nonOwning, FileAccess.Read, 65536, false))',
    '      using (var sha = SHA256.Create()) {',
    '        fs.Position = 0;',
    '        byte[] hash = sha.ComputeHash(fs);',
    '        return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();',
    '      }',
    '    } finally {',
    '      if (addedRef) h.DangerousRelease();',
    '    }',
    '  }',
    '  public static string VerifyAndDispose(string qPath, string targetPath, string expectedSha256, string expectedTargetSha256, double expectedIno, double expectedDev) {',
    '    if (string.IsNullOrEmpty(targetPath)) return "TARGET_INVALID";',
    '    string effTargetSha = string.IsNullOrEmpty(expectedTargetSha256) ? expectedSha256 : expectedTargetSha256;',
    '    using (SafeFileHandle th = CreateFileW(targetPath, GENERIC_READ, FILE_SHARE_READ, IntPtr.Zero, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero)) {',
    '      if (th.IsInvalid) {',
    '        return "TARGET_PROTECT_FAILED:" + Marshal.GetLastWin32Error();',
    '      }',
    '      string tHex = HashHandle(th);',
    '      if (!string.Equals(tHex, effTargetSha, StringComparison.OrdinalIgnoreCase)) {',
    '        return "TARGET_MISMATCH:" + tHex;',
    '      }',
    '      using (SafeFileHandle qh = CreateFileW(qPath, GENERIC_READ | DELETE, 0, IntPtr.Zero, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero)) {',
    '        if (qh.IsInvalid) {',
    '          int err = Marshal.GetLastWin32Error();',
    '          if (err == 2 || err == 3) return "MISSING";',
    '          return "LOCKED:" + err;',
    '        }',
    '        if (expectedIno > 0) {',
    '          BY_HANDLE_FILE_INFORMATION fi;',
    '          if (!GetFileInformationByHandle(qh, out fi)) {',
    '            return "IDENTITY_UNCONFIRMED:" + Marshal.GetLastWin32Error();',
    '          }',
    '          double actualIno = (double)(((ulong)fi.nFileIndexHigh << 32) | (ulong)fi.nFileIndexLow);',
    '          if (actualIno != expectedIno) {',
    '            return "IDENTITY_MISMATCH:" + actualIno;',
    '          }',
    '          if (expectedDev > 0 && (double)fi.dwVolumeSerialNumber != expectedDev) {',
    '            return "IDENTITY_MISMATCH:DEV";',
    '          }',
    '        }',
    '        string ads = CheckAdsByHandle(qh);',
    '        if (ads != "OK") return ads;',
    '        string qHex = HashHandle(qh);',
    '        if (!string.Equals(qHex, expectedSha256, StringComparison.OrdinalIgnoreCase)) {',
    '          return "MUTATED:" + qHex;',
    '        }',
    '        var disp = new FILE_DISPOSITION_INFO { DeleteFile = true };',
    '        if (!SetFileInformationByHandle(qh, FileDispositionInfo, ref disp, Marshal.SizeOf(disp))) {',
    '          return "LOCKED:" + Marshal.GetLastWin32Error();',
    '        }',
    '      }',
    '      GC.KeepAlive(th);',
    '      return "DELETED";',
    '    }',
    '  }',
    '}',
    '\'@',
    'Add-Type -TypeDefinition $cs',
    `$raw = Get-Content -LiteralPath '${esc(manifestPath)}' -Raw -Encoding UTF8`,
    '$parsed = $raw | ConvertFrom-Json',
    '$items = if ($parsed -is [System.Array]) { $parsed } elseif ($null -ne $parsed) { @($parsed) } else { @() }',
    '$out = New-Object System.Collections.ArrayList',
    'foreach ($it in $items) {',
    '  $tSha = if ($it.targetSha256) { [string]$it.targetSha256 } else { [string]$it.sha256 }',
    '  $eIno = if ($null -ne $it.expectedIno) { [double]$it.expectedIno } else { 0.0 }',
    '  $eDev = if ($null -ne $it.expectedDev) { [double]$it.expectedDev } else { 0.0 }',
    '  $st = [TuckInExDispose]::VerifyAndDispose([string]$it.qPath, [string]$it.targetPath, [string]$it.sha256, $tSha, $eIno, $eDev)',
    '  [void]$out.Add([PSCustomObject]@{ rel = [string]$it.rel; qPath = [string]$it.qPath; targetPath = [string]$it.targetPath; sha256 = [string]$it.sha256; status = $st })',
    '}',
    '$json = @($out.ToArray()) | ConvertTo-Json -Depth 4',
    `[System.IO.File]::WriteAllText('${esc(resultPath)}', $json, (New-Object System.Text.UTF8Encoding($false)))`,
  ].join('\r\n');
}

function parseWin32DisposeResults(qFiles, rawJsonText) {
  const preservedConflicts = [];
  const lockedEntries = [];
  const targetFailures = [];
  const remainingQFiles = [];
  let rows = [];
  try {
    const p = JSON.parse(rawJsonText);
    rows = Array.isArray(p) ? p : (p ? [p] : []);
  } catch {
    rows = [];
  }
  const byPath = new Map(rows.map(r => [normalizePathKey(r.qPath), r]));
  for (const q of qFiles) {
    if (!q || !q.qPath) continue;
    const r = byPath.get(normalizePathKey(q.qPath));
    const st = String(r?.status || 'LOCKED:NO_RESULT');
    if (st === 'DELETED' || st === 'MISSING') continue;
    remainingQFiles.push(q);
    if (st.startsWith('MUTATED:')) {
      preservedConflicts.push({
        rel: q.rel,
        reason: 'quarantine-modified-post-commit',
        savedAt: q.qPath,
        expectedSha256: q.sha256,
        actualSha256: st.slice('MUTATED:'.length),
      });
    } else if (st.startsWith('IDENTITY_MISMATCH:') || st.startsWith('IDENTITY_UNCONFIRMED:')) {
      preservedConflicts.push({
        rel: q.rel,
        reason: 'source-identity-mismatch',
        savedAt: q.qPath,
        expectedSha256: q.sha256,
        code: st,
      });
    } else if (st.startsWith('HAS_ADS:') || st.startsWith('ADS_UNCONFIRMED:')) {
      preservedConflicts.push({
        rel: q.rel,
        reason: 'quarantine-ads-preserved',
        savedAt: q.qPath,
        expectedSha256: q.sha256,
        code: st,
      });
    } else if (st.startsWith('TARGET_MISMATCH:') || st.startsWith('TARGET_PROTECT_FAILED:') || st === 'TARGET_INVALID') {
      targetFailures.push({
        rel: q.rel,
        reason: st.startsWith('TARGET_MISMATCH:') ? 'target-mutated-before-dispose' : 'target-protection-failed',
        savedAt: q.qPath,
        targetPath: q.targetPath || null,
        expectedSha256: q.sha256,
        actualSha256: st.startsWith('TARGET_MISMATCH:') ? st.slice('TARGET_MISMATCH:'.length) : null,
        code: st,
      });
    } else {
      lockedEntries.push({
        rel: q.rel,
        reason: 'quarantine-exclusive-lock-denied',
        savedAt: q.qPath,
        code: st,
      });
    }
  }
  return { preservedConflicts, lockedEntries, targetFailures, remainingQFiles };
}

function runWin32ExclusiveDisposeSync(qFiles) {
  const nonce = makeNonce();
  const tmpMan = path.join(os.tmpdir(), `tuckin-exdisp-${nonce}.json`);
  const tmpRes = path.join(os.tmpdir(), `tuckin-exdisp-${nonce}.res.json`);
  const tmpPs1 = path.join(os.tmpdir(), `tuckin-exdisp-${nonce}.ps1`);
  try {
    nodeFs.writeFileSync(tmpMan, JSON.stringify(qFiles.map(q => ({
      rel: q.rel,
      qPath: q.qPath,
      targetPath: q.targetPath || '',
      sha256: q.sha256,
      targetSha256: q.targetSha256 || q.sha256,
      expectedIno: q.expectedIdentity?.ino || 0,
      expectedDev: q.expectedIdentity?.dev || 0,
    }))), 'utf8');
    nodeFs.writeFileSync(tmpPs1, '\uFEFF' + buildWin32ExclusiveDisposePs1(tmpMan, tmpRes), 'utf8');
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1], {
      windowsHide: true,
      stdio: 'pipe',
    });
    if (!nodeFs.existsSync(tmpRes)) {
      return parseWin32DisposeResults(qFiles, '[]');
    }
    return parseWin32DisposeResults(qFiles, nodeFs.readFileSync(tmpRes, 'utf8'));
  } catch (err) {
    return {
      preservedConflicts: [],
      targetFailures: [],
      lockedEntries: qFiles.filter(q => q && q.qPath && nodeFs.existsSync(q.qPath)).map(q => ({
        rel: q.rel,
        reason: 'quarantine-exclusive-helper-failed',
        savedAt: q.qPath,
        code: err?.code || 'HELPER_ERR',
      })),
      remainingQFiles: qFiles.filter(q => q && q.qPath && nodeFs.existsSync(q.qPath)),
    };
  } finally {
    try { if (nodeFs.existsSync(tmpPs1)) nodeFs.unlinkSync(tmpPs1); } catch {}
    try { if (nodeFs.existsSync(tmpMan)) nodeFs.unlinkSync(tmpMan); } catch {}
    try { if (nodeFs.existsSync(tmpRes)) nodeFs.unlinkSync(tmpRes); } catch {}
  }
}

function runWin32ExclusiveDisposeAsync(qFiles) {
  return new Promise(resolve => {
    const nonce = makeNonce();
    const tmpMan = path.join(os.tmpdir(), `tuckin-exdisp-${nonce}.json`);
    const tmpRes = path.join(os.tmpdir(), `tuckin-exdisp-${nonce}.res.json`);
    const tmpPs1 = path.join(os.tmpdir(), `tuckin-exdisp-${nonce}.ps1`);
    const cleanup = () => {
      try { if (nodeFs.existsSync(tmpPs1)) nodeFs.unlinkSync(tmpPs1); } catch {}
      try { if (nodeFs.existsSync(tmpMan)) nodeFs.unlinkSync(tmpMan); } catch {}
      try { if (nodeFs.existsSync(tmpRes)) nodeFs.unlinkSync(tmpRes); } catch {}
    };
    try {
      nodeFs.writeFileSync(tmpMan, JSON.stringify(qFiles.map(q => ({
      rel: q.rel,
      qPath: q.qPath,
      targetPath: q.targetPath || '',
      sha256: q.sha256,
      targetSha256: q.targetSha256 || q.sha256,
      expectedIno: q.expectedIdentity?.ino || 0,
      expectedDev: q.expectedIdentity?.dev || 0,
    }))), 'utf8');
      nodeFs.writeFileSync(tmpPs1, '\uFEFF' + buildWin32ExclusiveDisposePs1(tmpMan, tmpRes), 'utf8');
    } catch (err) {
      cleanup();
      return resolve({
        preservedConflicts: [],
        targetFailures: [],
        lockedEntries: qFiles.filter(q => q && q.qPath && nodeFs.existsSync(q.qPath)).map(q => ({
          rel: q.rel, reason: 'quarantine-exclusive-helper-failed', savedAt: q.qPath, code: err?.code || 'HELPER_ERR',
        })),
        remainingQFiles: qFiles.filter(q => q && q.qPath && nodeFs.existsSync(q.qPath)),
      });
    }
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1], { windowsHide: true }, err => {
      try {
        if (!err && nodeFs.existsSync(tmpRes)) {
          resolve(parseWin32DisposeResults(qFiles, nodeFs.readFileSync(tmpRes, 'utf8')));
        } else {
          resolve({
            preservedConflicts: [],
            targetFailures: [],
            lockedEntries: qFiles.filter(q => q && q.qPath && nodeFs.existsSync(q.qPath)).map(q => ({
              rel: q.rel, reason: 'quarantine-exclusive-helper-failed', savedAt: q.qPath, code: err?.code || 'HELPER_ERR',
            })),
            remainingQFiles: qFiles.filter(q => q && q.qPath && nodeFs.existsSync(q.qPath)),
          });
        }
      } finally {
        cleanup();
      }
    });
  });
}

function hashOpenFdFromStart(fsImpl, fd, sharedBuf) {
  const buf = sharedBuf || Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const hash = crypto.createHash('sha256');
  let offset = 0;
  while (true) {
    const n = fsImpl.readSync(fd, buf, 0, buf.length, offset);
    if (n <= 0) break;
    hash.update(n === buf.length ? buf : buf.subarray(0, n));
    offset += n;
  }
  return { sha256: hash.digest('hex'), size: offset };
}

function materializeFdToExclusiveFile(fsImpl, fd, destPath, sharedBuf) {
  const buf = sharedBuf || Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const outFd = fsImpl.openSync(destPath, 'wx');
  try {
    let offset = 0;
    while (true) {
      const n = fsImpl.readSync(fd, buf, 0, buf.length, offset);
      if (n <= 0) break;
      fsImpl.writeSync(outFd, buf, 0, n);
      offset += n;
    }
  } finally {
    try { fsImpl.closeSync(outFd); } catch {}
  }
}

/**
 * Item 2: Zero-write-window quarantine disposal AFTER post-commit target verification!
 * - Real Windows NTFS (`fsImpl === nodeFs`): acquires kernel-enforced `CreateFileW(dwShareMode=0)`
 *   exclusive handle, hashes through that exact handle, and deletes via `SetFileInformationByHandle(FileDispositionInfo)`
 *   while STILL holding exclusive share=0! Blocks BOTH exclusive locks AND shared-write handles!
 * - Injected `fs` proxy (`fsImpl !== nodeFs`): uses `fsImpl.exclusiveVerifyAndUnlinkSync` if present;
 *   otherwise keeps `fd` OPEN across hash -> `unlinkSync` -> post-unlink re-read -> `closeSync` ->
 *   post-close `safeLstat` detection so mutations during OR right after close NEVER lose v2!
 * - Strictly distinguishes `preservedConflicts` (content mutated) vs `lockedEntries` (EPERM/LOCKED).
 */
function isDedicatedQuarantineDir(dirPath) {
  if (!dirPath) return false;
  const base = path.basename(path.resolve(dirPath));
  return base.startsWith(SRC_WORK_PREFIX) || base.startsWith(STAGE_PREFIX);
}

function* disposeQuarantinedAfterCommitGen(fsImpl, quarantineDir, quarantinedFiles, sharedBuf, opts = {}) {
  const preservedConflicts = [];
  const lockedEntries = [];
  const targetFailures = [];
  const remainingQFiles = [];
  const targetRoot = opts.targetRoot ? path.resolve(opts.targetRoot) : null;
  const isSingleFile = opts.targetKind === 'file';
  const shouldCleanupQuarantineDir = opts.cleanupQuarantineDir === false
    ? false
    : (opts.cleanupQuarantineDir === true || isDedicatedQuarantineDir(quarantineDir));
  const activeQ = Array.isArray(quarantinedFiles)
    ? quarantinedFiles.filter(q => q && q.qPath && fsImpl.existsSync(q.qPath)).map(q => ({
        ...q,
        targetPath: targetRoot ? resolveSafeTargetPath(targetRoot, q.rel, isSingleFile) : null,
      }))
    : [];

  if (!quarantineDir || !activeQ.length) {
    if (shouldCleanupQuarantineDir) cleanupEmptyDirIfEmpty(fsImpl, quarantineDir);
    return { preservedConflicts, lockedEntries, targetFailures, remainingQFiles };
  }

  const validQ = [];
  for (const q of activeQ) {
    if (!q.targetPath) {
      targetFailures.push({
        rel: q.rel,
        reason: 'target-path-invalid',
        savedAt: q.qPath,
        expectedSha256: q.sha256,
        code: 'TARGET_INVALID',
      });
      remainingQFiles.push(q);
    } else {
      validQ.push(q);
    }
  }
  if (!validQ.length) {
    return { preservedConflicts, lockedEntries, targetFailures, remainingQFiles };
  }

  // Path 1: Explicit exclusive dispose primitive on injected fs
  if (typeof fsImpl.exclusiveVerifyAndUnlinkSync === 'function') {
    for (const q of validQ) {
      const r = fsImpl.exclusiveVerifyAndUnlinkSync(q.qPath, q.sha256, q.targetPath);
      if (!r || r.status === 'deleted' || r.status === 'missing') continue;
      remainingQFiles.push(q);
      if (r.status === 'mutated') {
        preservedConflicts.push({ rel: q.rel, reason: 'quarantine-modified-post-commit', savedAt: q.qPath, expectedSha256: q.sha256, actualSha256: r.actualSha256 });
      } else if (r.status === 'ads' || r.status === 'has_ads') {
        preservedConflicts.push({ rel: q.rel, reason: 'quarantine-ads-preserved', savedAt: q.qPath, expectedSha256: q.sha256, code: r.code || 'HAS_ADS' });
      } else if (r.status === 'target_mismatch' || r.status === 'target_missing' || r.status === 'target_protect_failed') {
        targetFailures.push({ rel: q.rel, reason: r.status, savedAt: q.qPath, targetPath: q.targetPath, expectedSha256: q.sha256, actualSha256: r.actualSha256 || null, code: r.code || r.status });
      } else {
        lockedEntries.push({ rel: q.rel, reason: 'quarantine-exclusive-lock-denied', savedAt: q.qPath, code: r.code || r.status });
      }
    }
    if (remainingQFiles.length === 0 && shouldCleanupQuarantineDir) cleanupEmptyDirIfEmpty(fsImpl, quarantineDir);
    return { preservedConflicts, lockedEntries, targetFailures, remainingQFiles };
  }

  // Path 2: Real Windows NTFS -> kernel-enforced CreateFileW(dwShareMode=0) + target FILE_SHARE_READ + ADS check + FileDispositionInfo
  if (fsImpl === nodeFs && process.platform === 'win32' && !opts.disableWin32Exclusive) {
    const res = opts.isAsync
      ? (yield { __asyncExec: () => runWin32ExclusiveDisposeAsync(validQ) })
      : runWin32ExclusiveDisposeSync(validQ);
    res.targetFailures = [...targetFailures, ...(res.targetFailures || [])];
    res.remainingQFiles = [...remainingQFiles, ...(res.remainingQFiles || [])];
    if (res.remainingQFiles.length === 0 && shouldCleanupQuarantineDir) cleanupEmptyDirIfEmpty(fsImpl, quarantineDir);
    return res;
  }

  // Path 3: Injected / non-Windows fs proxy -> hold target fd + quarantine fd open across unlink + re-read + post-close check!
  for (const q of validQ) {
    if (!fsImpl.existsSync(q.qPath)) continue;
    if (typeof fsImpl.openSync !== 'function' || typeof fsImpl.readSync !== 'function' || typeof fsImpl.closeSync !== 'function') {
      lockedEntries.push({ rel: q.rel, reason: 'quarantine-no-fd-support', savedAt: q.qPath, code: 'NO_FD_LOCK' });
      remainingQFiles.push(q);
      continue;
    }
    let tfd = null;
    let fd = null;
    try {
      // Open and verify target handle FIRST, keep open until quarantine disposal completes
      try {
        tfd = fsImpl.openSync(q.targetPath, 'r');
      } catch (tErr) {
        targetFailures.push({
          rel: q.rel,
          reason: 'target-protection-failed',
          savedAt: q.qPath,
          targetPath: q.targetPath,
          expectedSha256: q.sha256,
          code: tErr?.code || 'TARGET_OPEN_FAILED',
        });
        remainingQFiles.push(q);
        continue;
      }
      const expectedTargetSha = q.targetSha256 || q.sha256;
      const th1 = hashOpenFdFromStart(fsImpl, tfd, sharedBuf);
      if (th1.sha256 !== expectedTargetSha) {
        fsImpl.closeSync(tfd);
        tfd = null;
        targetFailures.push({
          rel: q.rel,
          reason: 'target-mutated-before-dispose',
          savedAt: q.qPath,
          targetPath: q.targetPath,
          expectedSha256: expectedTargetSha,
          actualSha256: th1.sha256,
          code: 'TARGET_MISMATCH',
        });
        remainingQFiles.push(q);
        continue;
      }

      // Check ADS on quarantine file before unlinking
      try {
        assertNoNamedAdsSync(q.qPath, fsImpl, opts);
      } catch (adsErr) {
        fsImpl.closeSync(tfd);
        tfd = null;
        preservedConflicts.push({
          rel: q.rel,
          reason: 'quarantine-ads-preserved',
          savedAt: q.qPath,
          expectedSha256: q.sha256,
          code: adsErr?.code || 'UNSUPPORTED_NAMED_STREAMS',
        });
        remainingQFiles.push(q);
        continue;
      }

      fd = fsImpl.openSync(q.qPath, 'r');
      if (q.expectedIdentity && q.expectedIdentity.ino > 0) {
        let idOk = false;
        try {
          if (typeof fsImpl.fstatSync === 'function') {
            const fst = fsImpl.fstatSync(fd);
            idOk = !!(fst && fst.ino === q.expectedIdentity.ino && (q.expectedIdentity.dev === null || q.expectedIdentity.dev === undefined || fst.dev === q.expectedIdentity.dev));
          } else {
            idOk = matchesFileIdentity(fsImpl, q.qPath, q.expectedIdentity);
          }
        } catch {}
        if (!idOk) {
          fsImpl.closeSync(fd);
          fd = null;
          fsImpl.closeSync(tfd);
          tfd = null;
          preservedConflicts.push({
            rel: q.rel,
            reason: 'source-identity-mismatch',
            savedAt: q.qPath,
            expectedSha256: q.sha256,
            code: 'IDENTITY_MISMATCH',
          });
          remainingQFiles.push(q);
          continue;
        }
      }
      const h1 = hashOpenFdFromStart(fsImpl, fd, sharedBuf);
      if (h1.sha256 !== q.sha256) {
        fsImpl.closeSync(fd);
        fd = null;
        fsImpl.closeSync(tfd);
        tfd = null;
        preservedConflicts.push({
          rel: q.rel,
          reason: 'quarantine-modified-post-commit',
          savedAt: q.qPath,
          expectedSha256: q.sha256,
          actualSha256: h1.sha256,
        });
        remainingQFiles.push(q);
        continue;
      }

      // Re-check target path still exists right before unlink
      if (!safeLstat(fsImpl, q.targetPath)) {
        fsImpl.closeSync(fd);
        fd = null;
        fsImpl.closeSync(tfd);
        tfd = null;
        targetFailures.push({
          rel: q.rel,
          reason: 'target-moved-before-dispose',
          savedAt: q.qPath,
          targetPath: q.targetPath,
          expectedSha256: q.sha256,
          code: 'TARGET_MISSING',
        });
        remainingQFiles.push(q);
        continue;
      }

      // Unlink WHILE both tfd and fd are STILL OPEN (zero gap after closeSync!)
      let unlinkErr = null;
      try {
        fsImpl.unlinkSync(q.qPath);
      } catch (uErr) {
        unlinkErr = uErr;
      }
      if (unlinkErr) {
        fsImpl.closeSync(fd);
        fd = null;
        fsImpl.closeSync(tfd);
        tfd = null;
        lockedEntries.push({
          rel: q.rel,
          reason: 'quarantine-unlink-blocked',
          savedAt: q.qPath,
          code: unlinkErr?.code || 'EPERM',
          message: unlinkErr?.message || String(unlinkErr),
        });
        remainingQFiles.push(q);
        continue;
      }

      // Re-verify open fd content BEFORE closing — catches writes that raced right before unlink!
      let postMutated = null;
      try {
        const h2 = hashOpenFdFromStart(fsImpl, fd, sharedBuf);
        if (h2.sha256 !== q.sha256) {
          const rescuedPath = path.join(quarantineDir, `preserved.${makeNonce()}.${path.basename(q.rel)}`);
          materializeFdToExclusiveFile(fsImpl, fd, rescuedPath, sharedBuf);
          postMutated = { savedAt: rescuedPath, actualSha256: h2.sha256 };
        }
      } catch {}

      fsImpl.closeSync(fd);
      fd = null;
      fsImpl.closeSync(tfd);
      tfd = null;

      if (postMutated) {
        preservedConflicts.push({
          rel: q.rel,
          reason: 'quarantine-modified-during-unlink',
          savedAt: postMutated.savedAt,
          expectedSha256: q.sha256,
          actualSha256: postMutated.actualSha256,
        });
        remainingQFiles.push({ ...q, qPath: postMutated.savedAt });
        continue;
      }

      // Immediately after closeSync: if q.qPath re-appeared (e.g. written on close!), NEVER delete it!
      if (safeLstat(fsImpl, q.qPath)) {
        let actualSha = null;
        try { actualSha = computeFileSha256Sync(q.qPath, fsImpl, sharedBuf).sha256; } catch {}
        preservedConflicts.push({
          rel: q.rel,
          reason: 'quarantine-recreated-after-close',
          savedAt: q.qPath,
          expectedSha256: q.sha256,
          actualSha256: actualSha,
        });
        remainingQFiles.push(q);
      }
    } catch (err) {
      if (fd !== null) {
        try { fsImpl.closeSync(fd); } catch {}
      }
      if (tfd !== null) {
        try { fsImpl.closeSync(tfd); } catch {}
      }
      lockedEntries.push({
        rel: q.rel,
        reason: 'quarantine-dispose-failed',
        savedAt: q.qPath,
        code: err?.code || 'ERR',
        message: err?.message || String(err),
      });
      remainingQFiles.push(q);
    }
    yield;
  }

  if (preservedConflicts.length === 0 && lockedEntries.length === 0 && targetFailures.length === 0 && remainingQFiles.length === 0 && shouldCleanupQuarantineDir) {
    cleanupEmptyDirIfEmpty(fsImpl, quarantineDir);
  }
  return { preservedConflicts, lockedEntries, targetFailures, remainingQFiles };
}

function cleanupAbandonedStagingSync(stageDir, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const meta = readStageMeta(fsImpl, stageDir);
  if (!meta || !meta.sourceDir) {
    return { ok: false, removed: false, reason: 'missing-meta' };
  }
  if (!fsImpl.existsSync(meta.sourceDir)) {
    return { ok: false, removed: false, reason: 'source-missing' };
  }
  if (Array.isArray(meta.onlyInStaging) && meta.onlyInStaging.length > 0) {
    return { ok: false, removed: false, reason: 'has-unique-staged-files', onlyInStaging: meta.onlyInStaging };
  }
  const sharedBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const copiedMap = new Map(Object.entries(meta.copiedFiles || {}));
  const symlinkMap = new Map(Object.entries(meta.copiedSymlinks || {}));
  const isSingleFile = meta.kind === 'file';
  for (const [rel, rec] of copiedMap.entries()) {
    const srcFull = isSingleFile ? meta.sourceDir : toRelJoin(meta.sourceDir, rel);
    const st = safeLstat(fsImpl, srcFull);
    if (!st || !st.isFile()) {
      return { ok: false, removed: false, reason: 'source-file-missing', rel };
    }
    const cur = computeFileSha256Sync(srcFull, fsImpl, sharedBuf);
    if (cur.sha256 !== rec.sha256) {
      return { ok: false, removed: false, reason: 'source-file-differs', rel };
    }
  }
  const cleanRes = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf);
  return { ok: cleanRes.removed, removed: cleanRes.removed, untouchedFiles: cleanRes.untouchedFiles };
}

/**
 * Resume commit-only when source no longer exists (Items 1, 2, 3: post-commit verify,
 * offline source-volume quarantine check, quarantine-pending retry, post-commit-mismatch guard!).
 */
function* resumeCommitOnlyGen(fsImpl, stageDir, meta, absDest, sharedBuf, signal, opts = {}) {
  const payloadDir = getPayloadDir(stageDir);
  const expectedFiles = new Map(Object.entries(meta.originalManifest?.files || meta.copiedFiles || {}));
  const expectedDirs = Array.isArray(meta.originalManifest?.dirs) ? meta.originalManifest.dirs : [];
  const expectedSyms = new Map(Object.entries(meta.originalManifest?.symlinks || meta.copiedSymlinks || {}));
  const qDir = meta.quarantineDir || null;
  const rawQFiles = Array.isArray(meta.quarantinedFiles) ? [...meta.quarantinedFiles] : [];
  if (meta.pendingQuarantine && meta.pendingQuarantine.qPath) {
    const pqKey = normalizePathKey(meta.pendingQuarantine.qPath);
    if (!rawQFiles.some(q => q && q.qPath && normalizePathKey(q.qPath) === pqKey)) {
      rawQFiles.push(meta.pendingQuarantine);
    }
  }
  const qFiles = rawQFiles;
  const dispOpts = { ...opts, targetRoot: absDest, targetKind: meta.kind === 'file' ? 'file' : 'dir' };

  // Item 3: If quarantineDir is recorded with pending qFiles and qDir itself is UNREACHABLE (source volume offline!),
  // NEVER silently commit stale staging and clear the index while v2 may live on the offline source volume!
  if (qDir && qFiles.length > 0 && !fsImpl.existsSync(qDir)) {
    throw new CrossVolumeMoveError('源磁盘或隔离目录当前离线，无法核实源隔离件是否发生变更，已中止提交并保留记录', {
      code: 'QUARANTINE_VOLUME_OFFLINE',
      stage: 'commit',
      partial: true,
      rolledBack: false,
      sourceIntact: false,
      sourceDir: meta.sourceDir,
      targetDir: absDest,
      stagingDir: stageDir,
      quarantineDir: qDir,
      onlyInStaging: [],
    });
  }

  const availQ = qFiles.filter(q => q && q.qPath && fsImpl.existsSync(q.qPath)).map(q => ({ rel: q.rel, savedAt: q.qPath }));

  // If a prior commit left target mismatched against manifest, NEVER discard quarantineDir!
  if (meta.phase === 'post-commit-mismatch') {
    throw new CrossVolumeMoveError('上次提交后的目标内容校验未通过，已保留隔离区全部原件与日志供核对', {
      code: 'STAGING_INTEGRITY_FAILED',
      stage: 'post-commit-verify',
      partial: true,
      rolledBack: false,
      sourceIntact: false,
      sourceDir: meta.sourceDir,
      targetDir: absDest,
      stagingDir: stageDir,
      quarantineDir: availQ.length ? qDir : null,
      availableInQuarantine: availQ,
      missingInTarget: meta.missingInTarget || [],
      corruptedInTarget: meta.corruptedInTarget || [],
    });
  }

  // If target already committed & verified earlier and ONLY quarantine disposal remained pending:
  if (meta.phase === 'quarantine-pending') {
    if (meta.kind === 'file') {
      const baseName = path.basename(absDest);
      const rec = expectedFiles.get(baseName);
      const dstSt = safeLstat(fsImpl, absDest);
      if (!dstSt || !dstSt.isFile() || !rec) {
        throw new CrossVolumeMoveError('目标文件缺失，已保留源隔离区副本供核对', {
          code: 'STAGING_INTEGRITY_FAILED',
          stage: 'post-commit-verify',
          partial: true,
          sourceIntact: false,
          sourceDir: meta.sourceDir,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: availQ.length ? qDir : null,
          availableInQuarantine: availQ,
        });
      }
      const dh = yield* computeFileSha256Gen(absDest, fsImpl, sharedBuf, signal);
      if (dh.sha256 !== rec.sha256) {
        throw new CrossVolumeMoveError('目标文件内容与清单不一致，已保留源隔离区副本供核对', {
          code: 'STAGING_INTEGRITY_FAILED',
          stage: 'post-commit-verify',
          partial: true,
          sourceIntact: false,
          sourceDir: meta.sourceDir,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: availQ.length ? qDir : null,
          availableInQuarantine: availQ,
          corruptedInTarget: [{ rel: baseName, expectedSha256: rec.sha256, actualSha256: dh.sha256 }],
        });
      }
    } else {
      const tCheck = yield* verifyPayloadTreeGen(fsImpl, absDest, expectedFiles, expectedDirs, expectedSyms, sharedBuf, signal);
      if (!tCheck.ok) {
        throw new CrossVolumeMoveError('目标目录与原始清单不一致，已保留源隔离区副本供核对', {
          code: 'STAGING_INTEGRITY_FAILED',
          stage: 'post-commit-verify',
          partial: true,
          sourceIntact: false,
          sourceDir: meta.sourceDir,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: availQ.length ? qDir : null,
          availableInQuarantine: availQ,
          missingInTarget: tCheck.missing,
          corruptedInTarget: tCheck.corrupted,
        });
      }
    }
    const disp = yield* disposeQuarantinedAfterCommitGen(fsImpl, qDir, qFiles, sharedBuf, dispOpts);
    if ((disp.targetFailures && disp.targetFailures.length) || disp.preservedConflicts.length || disp.lockedEntries.length) {
      const hasTargetFail = !!(disp.targetFailures && disp.targetFailures.length > 0);
      meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
      meta.quarantinedFiles = disp.remainingQFiles;
      meta.conflicts = disp.preservedConflicts;
      meta.failedEntries = disp.lockedEntries;
      if (hasTargetFail) meta.corruptedInTarget = disp.targetFailures;
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      const hasMut = disp.preservedConflicts.length > 0;
      throw new CrossVolumeMoveError(
        hasTargetFail
          ? '清理源隔离件前核对或保护最终目标失败，已保留源隔离区原件供恢复'
          : (hasMut ? '目标已提交，但源隔离区检测到变更版本，已保留于隔离目录供核对' : '目标已提交，但源隔离件被占用或无权限清理，已保留于隔离目录供稍后重试'),
        {
          code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
          stage: hasTargetFail ? 'post-commit-verify' : 'commit',
          partial: true,
          rolledBack: false,
          sourceIntact: false,
          sourceDir: meta.sourceDir,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: qDir,
          availableInQuarantine: disp.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
          conflicts: disp.preservedConflicts,
          lockedEntries: disp.lockedEntries,
          failedEntries: disp.lockedEntries,
          corruptedInTarget: disp.targetFailures || [],
        }
      );
    }
    cleanupEmptyDirIfEmpty(fsImpl, payloadDir);
    cleanupEmptyStageWrapper(fsImpl, stageDir);
    return { dest: absDest, filesMoved: expectedFiles.size, dirsMoved: expectedDirs.length, symlinksMoved: expectedSyms.size, resumedCommit: true };
  }

  // Pre-commit quarantine mutation guard on resume: NEVER commit stale staging if a quarantined source copy mutated!
  const mutatedQ = [];
  for (const q of qFiles) {
    if (!q || !q.qPath || !fsImpl.existsSync(q.qPath)) continue;
    try {
      const qh = yield* computeFileSha256Gen(q.qPath, fsImpl, sharedBuf, signal);
      if (q.sha256 && qh.sha256 !== q.sha256) {
        mutatedQ.push({ rel: q.rel, reason: 'quarantine-mutated-before-resume-commit', savedAt: q.qPath, expectedSha256: q.sha256, actualSha256: qh.sha256 });
      }
    } catch (qErr) {
      mutatedQ.push({ rel: q.rel, reason: 'quarantine-unreadable-before-resume-commit', savedAt: q.qPath, error: qErr?.code || qErr?.message });
    }
  }
  if (mutatedQ.length > 0) {
    throw new CrossVolumeMoveError('恢复提交前检测到源隔离区文件发生变更或无法读取，已中止提交并保留隔离区内容供核对', {
      code: 'SRC_MODIFIED_DURING_MOVE',
      stage: 'commit',
      partial: true,
      rolledBack: false,
      sourceIntact: false,
      sourceDir: meta.sourceDir,
      targetDir: absDest,
      stagingDir: stageDir,
      quarantineDir: qDir,
      availableInQuarantine: availQ,
      conflicts: mutatedQ,
    });
  }

  if (meta.kind === 'file') {
    const baseName = path.basename(absDest);
    const stagedFile = path.join(payloadDir, baseName);
    const rec = expectedFiles.get(baseName);
    const st = safeLstat(fsImpl, stagedFile);

    // Crash-after-commit recovery: if commit rename already moved stagedFile -> absDest before crash,
    // verify BOTH file identity (dev/ino + path) from this round's commit intent AND expected sha256!
    // Never claim a pre-existing file solely by matching sha256!
    if ((!st || !st.isFile()) && rec && meta.phase === 'committing' && safeLstat(fsImpl, absDest)?.isFile()) {
      const idMatched = matchesFileIdentity(fsImpl, absDest, meta.commitTargetIdentity, meta.normDest);
      const dstHash = yield* computeFileSha256Gen(absDest, fsImpl, sharedBuf, signal);
      if (idMatched && dstHash.sha256 === rec.sha256) {
        const disp = yield* disposeQuarantinedAfterCommitGen(fsImpl, qDir, qFiles, sharedBuf, dispOpts);
        if ((disp.targetFailures && disp.targetFailures.length) || disp.preservedConflicts.length || disp.lockedEntries.length) {
          const hasTargetFail = !!(disp.targetFailures && disp.targetFailures.length > 0);
          meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
          meta.quarantinedFiles = disp.remainingQFiles;
          meta.conflicts = disp.preservedConflicts;
          meta.failedEntries = disp.lockedEntries;
          if (hasTargetFail) meta.corruptedInTarget = disp.targetFailures;
          meta.updatedAt = Date.now();
          try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
          const hasMut = disp.preservedConflicts.length > 0;
          throw new CrossVolumeMoveError(
            hasTargetFail
              ? '清理源隔离件前核对或保护最终目标失败，已保留源隔离区原件供恢复'
              : (hasMut ? '目标文件已提交，但源隔离区检测到并发写入的新版本，已保留于隔离目录供核对' : '目标文件已提交，但源隔离件被占用或无权限清理，已保留于隔离目录供稍后重试'),
            {
              code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
              stage: hasTargetFail ? 'post-commit-verify' : 'commit',
              partial: true,
              rolledBack: false,
              sourceIntact: false,
              sourceDir: meta.sourceDir,
              targetDir: absDest,
              stagingDir: stageDir,
              quarantineDir: qDir,
              availableInQuarantine: disp.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
              conflicts: disp.preservedConflicts,
              lockedEntries: disp.lockedEntries,
              failedEntries: disp.lockedEntries,
              corruptedInTarget: disp.targetFailures || [],
            }
          );
        }
        cleanupEmptyDirIfEmpty(fsImpl, payloadDir);
        cleanupEmptyStageWrapper(fsImpl, stageDir);
        return { dest: absDest, filesMoved: 1, dirsMoved: 0, symlinksMoved: 0, resumedCommit: true };
      }
      throw new CrossVolumeMoveError(`目标路径已存在内容不符的文件，无法确认本轮提交，已保留源隔离区原件供核对：${absDest}`, {
        code: 'CROSS_VOLUME_RESUME_CONFLICT',
        stage: 'commit',
        partial: true,
        sourceIntact: false,
        sourceDir: meta.sourceDir,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: availQ.length ? qDir : null,
        availableInQuarantine: availQ,
        corruptedInTarget: [{ rel: baseName, expectedSha256: rec.sha256, actualSha256: dstHash.sha256 }],
        conflicts: [{ rel: baseName, reason: 'target-belongs-to-other-file' }],
      });
    }

    if (!st || !st.isFile() || !rec) {
      throw new CrossVolumeMoveError(`暂存副本缺失或损坏，无法继续提交：${baseName}`, {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'commit',
        partial: true,
        sourceIntact: false,
        sourceDir: meta.sourceDir,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: availQ.length ? qDir : null,
        availableInQuarantine: availQ,
        onlyInStaging: [],
        missingInStaging: [baseName],
      });
    }
    const cur = yield* computeFileSha256Gen(stagedFile, fsImpl, sharedBuf, signal);
    if (cur.sha256 !== rec.sha256) {
      throw new CrossVolumeMoveError(`暂存副本内容已变化，无法继续提交：${baseName}`, {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'commit',
        partial: true,
        sourceIntact: false,
        sourceDir: meta.sourceDir,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: availQ.length ? qDir : null,
        availableInQuarantine: availQ,
        onlyInStaging: [],
        corruptedInStaging: [{ rel: baseName, expectedSha256: rec.sha256, actualSha256: cur.sha256 }],
      });
    }
    meta.phase = 'committing';
    meta.commitTargetIdentity = captureFileIdentity(fsImpl, stagedFile);
    meta.updatedAt = Date.now();
    try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
    try {
      atomicRenameNoOverwriteSync(fsImpl, stagedFile, absDest, opts);
    } catch (renErr) {
      if (renErr && renErr.code === 'EEXIST') {
        throw new CrossVolumeMoveError(`目标路径已存在其他文件，已保留暂存副本供核对：${absDest}`, {
          code: 'CROSS_VOLUME_RESUME_CONFLICT',
          stage: 'commit',
          partial: true,
          sourceIntact: false,
          sourceDir: meta.sourceDir,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: availQ.length ? qDir : null,
          availableInQuarantine: availQ,
          onlyInStaging: availQ.length ? [] : [baseName],
          conflicts: [{ rel: baseName, reason: 'target-already-exists' }],
          cause: renErr,
        });
      }
      throw renErr;
    }
    // Item 1: Verify final committed absDest BEFORE removing stageDir & quarantine!
    let postOk = false;
    let postActualSha = null;
    try {
      const dstSt = safeLstat(fsImpl, absDest);
      if (dstSt && dstSt.isFile()) {
        const dh = yield* computeFileSha256Gen(absDest, fsImpl, sharedBuf, null);
        postActualSha = dh.sha256;
        postOk = dh.sha256 === rec.sha256;
      }
    } catch {}
    if (!postOk) {
      meta.phase = 'post-commit-mismatch';
      meta.corruptedInTarget = [{ rel: baseName, expectedSha256: rec.sha256, actualSha256: postActualSha }];
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      throw new CrossVolumeMoveError('提交后核对目标文件发现缺失或内容不符，已保留源隔离区原件供恢复', {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'post-commit-verify',
        partial: true,
        rolledBack: false,
        sourceIntact: false,
        sourceDir: meta.sourceDir,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: availQ.length ? qDir : null,
        availableInQuarantine: availQ,
        corruptedInTarget: meta.corruptedInTarget,
      });
    }

    const disp = yield* disposeQuarantinedAfterCommitGen(fsImpl, qDir, qFiles, sharedBuf, dispOpts);
    if ((disp.targetFailures && disp.targetFailures.length) || disp.preservedConflicts.length || disp.lockedEntries.length) {
      const hasTargetFail = !!(disp.targetFailures && disp.targetFailures.length > 0);
      meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
      meta.quarantinedFiles = disp.remainingQFiles;
      meta.conflicts = disp.preservedConflicts;
      meta.failedEntries = disp.lockedEntries;
      if (hasTargetFail) meta.corruptedInTarget = disp.targetFailures;
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      const hasMut = disp.preservedConflicts.length > 0;
      throw new CrossVolumeMoveError(
        hasTargetFail
          ? '清理源隔离件前核对或保护最终目标失败，已保留源隔离区原件供恢复'
          : (hasMut ? '目标文件已提交，但源隔离区检测到并发写入的新版本，已保留于隔离目录供核对' : '目标文件已提交，但源隔离件被占用或无权限清理，已保留于隔离目录供稍后重试'),
        {
          code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
          stage: hasTargetFail ? 'post-commit-verify' : 'commit',
          partial: true,
          rolledBack: false,
          sourceIntact: false,
          sourceDir: meta.sourceDir,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: qDir,
          availableInQuarantine: disp.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
          conflicts: disp.preservedConflicts,
          lockedEntries: disp.lockedEntries,
          failedEntries: disp.lockedEntries,
          corruptedInTarget: disp.targetFailures || [],
        }
      );
    }
    cleanupEmptyDirIfEmpty(fsImpl, payloadDir);
    cleanupEmptyStageWrapper(fsImpl, stageDir);
    return { dest: absDest, filesMoved: 1, dirsMoved: 0, symlinksMoved: 0, resumedCommit: true };
  }

  // Crash-after-commit recovery for directories: require BOTH directory identity (dev/ino + path) AND tree sha256!
  if (!fsImpl.existsSync(payloadDir) && meta.phase === 'committing' && safeLstat(fsImpl, absDest)?.isDirectory()) {
    const idMatched = matchesFileIdentity(fsImpl, absDest, meta.commitTargetIdentity, meta.normDest);
    const tCheck = yield* verifyPayloadTreeGen(fsImpl, absDest, expectedFiles, expectedDirs, expectedSyms, sharedBuf, signal);
    if (idMatched && tCheck.ok) {
      const disp = yield* disposeQuarantinedAfterCommitGen(fsImpl, qDir, qFiles, sharedBuf, dispOpts);
      if ((disp.targetFailures && disp.targetFailures.length) || disp.preservedConflicts.length || disp.lockedEntries.length) {
        const hasTargetFail = !!(disp.targetFailures && disp.targetFailures.length > 0);
        meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
        meta.quarantinedFiles = disp.remainingQFiles;
        meta.conflicts = disp.preservedConflicts;
        meta.failedEntries = disp.lockedEntries;
        if (hasTargetFail) meta.corruptedInTarget = disp.targetFailures;
        meta.updatedAt = Date.now();
        try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
        const hasMut = disp.preservedConflicts.length > 0;
        throw new CrossVolumeMoveError(
          hasTargetFail
            ? '清理源隔离件前核对或保护最终目标失败，已保留源隔离区原件供恢复'
            : (hasMut ? '目标目录已提交，但源隔离区检测到变更版本，已保留于隔离目录供核对' : '目标目录已提交，但源隔离件被占用或无权限清理，已保留于隔离目录供稍后重试'),
          {
            code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
            stage: hasTargetFail ? 'post-commit-verify' : 'commit',
            partial: true,
            rolledBack: false,
            sourceIntact: false,
            sourceDir: meta.sourceDir,
            targetDir: absDest,
            stagingDir: stageDir,
            quarantineDir: qDir,
            availableInQuarantine: disp.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
            conflicts: disp.preservedConflicts,
            lockedEntries: disp.lockedEntries,
            failedEntries: disp.lockedEntries,
            corruptedInTarget: disp.targetFailures || [],
          }
        );
      }
      cleanupEmptyDirIfEmpty(fsImpl, payloadDir);
      cleanupEmptyStageWrapper(fsImpl, stageDir);
      return { dest: absDest, filesMoved: expectedFiles.size, dirsMoved: expectedDirs.length, symlinksMoved: expectedSyms.size, resumedCommit: true };
    }
    throw new CrossVolumeMoveError(`目标目录内容与本轮清单不一致，无法确认本轮提交，已保留源隔离区原件供核对：${absDest}`, {
      code: 'CROSS_VOLUME_RESUME_CONFLICT',
      stage: 'commit',
      partial: true,
      sourceIntact: false,
      sourceDir: meta.sourceDir,
      targetDir: absDest,
      stagingDir: stageDir,
      quarantineDir: availQ.length ? qDir : null,
      availableInQuarantine: availQ,
      missingInTarget: tCheck.missing,
      corruptedInTarget: tCheck.corrupted,
      conflicts: [{ rel: '.', reason: 'target-belongs-to-other-dir' }],
    });
  }

  const check = yield* verifyPayloadTreeGen(fsImpl, payloadDir, expectedFiles, expectedDirs, expectedSyms, sharedBuf, signal);
  if (!check.ok) {
    throw new CrossVolumeMoveError('暂存目录完整性校验未通过，已保留现场供核对', {
      code: 'STAGING_INTEGRITY_FAILED',
      stage: 'commit',
      partial: true,
      sourceIntact: false,
      sourceDir: meta.sourceDir,
      targetDir: absDest,
      stagingDir: stageDir,
      quarantineDir: availQ.length ? qDir : null,
      availableInQuarantine: availQ,
      onlyInStaging: availQ.length ? [] : check.presentVerified,
      missingInStaging: check.missing,
      corruptedInStaging: check.corrupted,
      conflicts: check.extra.map(rel => ({ rel, reason: 'unexpected-file-in-staging' })),
    });
  }
  meta.phase = 'committing';
  meta.commitTargetIdentity = captureFileIdentity(fsImpl, payloadDir);
  meta.updatedAt = Date.now();
  try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
  try {
    atomicRenameNoOverwriteSync(fsImpl, payloadDir, absDest, opts);
  } catch (renErr) {
    if (renErr && renErr.code === 'EEXIST') {
      throw new CrossVolumeMoveError(`目标目录已存在，已保留暂存目录供核对：${absDest}`, {
        code: 'CROSS_VOLUME_RESUME_CONFLICT',
        stage: 'commit',
        partial: true,
        sourceIntact: false,
        sourceDir: meta.sourceDir,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: availQ.length ? qDir : null,
        availableInQuarantine: availQ,
        onlyInStaging: availQ.length ? [] : check.presentVerified,
        conflicts: [{ rel: '.', reason: 'target-already-exists' }],
        cause: renErr,
      });
    }
    throw renErr;
  }
  // Item 1: Post-commit target verification BEFORE disposing quarantine or removing stageDir!
  const postTargetCheck = yield* verifyPayloadTreeGen(fsImpl, absDest, expectedFiles, expectedDirs, expectedSyms, sharedBuf, null);
  if (!postTargetCheck.ok) {
    meta.phase = 'post-commit-mismatch';
    meta.missingInTarget = postTargetCheck.missing;
    meta.corruptedInTarget = postTargetCheck.corrupted;
    meta.updatedAt = Date.now();
    try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
    throw new CrossVolumeMoveError('提交后核对目标目录发现缺件或内容不符，已保留源隔离区全部原件与日志供恢复', {
      code: 'STAGING_INTEGRITY_FAILED',
      stage: 'post-commit-verify',
      partial: true,
      rolledBack: false,
      sourceIntact: false,
      sourceDir: meta.sourceDir,
      targetDir: absDest,
      stagingDir: stageDir,
      quarantineDir: availQ.length ? qDir : null,
      availableInQuarantine: availQ,
      missingInTarget: postTargetCheck.missing,
      corruptedInTarget: postTargetCheck.corrupted,
    });
  }

  const disp = yield* disposeQuarantinedAfterCommitGen(fsImpl, qDir, qFiles, sharedBuf, dispOpts);
  if ((disp.targetFailures && disp.targetFailures.length) || disp.preservedConflicts.length || disp.lockedEntries.length) {
    meta.phase = 'quarantine-pending';
    meta.quarantinedFiles = disp.remainingQFiles;
    meta.conflicts = disp.preservedConflicts;
    meta.failedEntries = disp.lockedEntries;
    meta.updatedAt = Date.now();
    try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
    const hasMut = disp.preservedConflicts.length > 0;
    throw new CrossVolumeMoveError(
      hasMut ? '目标目录已提交，但源隔离区检测到并发写入的新版本，已保留于隔离目录供核对' : '目标目录已提交，但源隔离件被占用或无权限清理，已保留于隔离目录供稍后重试',
      {
        code: hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED',
        stage: 'commit',
        partial: true,
        rolledBack: false,
        sourceIntact: false,
        sourceDir: meta.sourceDir,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: qDir,
        availableInQuarantine: disp.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
        conflicts: disp.preservedConflicts,
        lockedEntries: disp.lockedEntries,
        failedEntries: disp.lockedEntries,
      }
    );
  }
  cleanupEmptyStageWrapper(fsImpl, stageDir);
  return {
    dest: absDest,
    filesMoved: expectedFiles.size,
    dirsMoved: expectedDirs.length,
    symlinksMoved: expectedSyms.size,
    resumedCommit: true,
  };
}

/**
 * Cross-volume directory move state machine (v3 — Deferred Quarantine Disposal):
 * - NEVER unlinks ANY quarantined source file until payloadDir is verified AND atomically committed to absDest!
 * - If staging disappears/corrupts at ANY point before commit (Item A), every original file is STILL alive in
 *   srcWorkDir and instantaneously restored to absSrc via same-volume renameSync!
 * - If a quarantined file mutates via an open handle (Item B2), pre-commit & post-commit re-checks catch v2
 *   and NEVER delete v2!
 * - If a new file v3 occupies vacated absSrc/rel (Item B1), old a1 stays preserved in srcWorkDir & stageDir,
 *   and rolledBack/sourceIntact are strictly false with explicit conflict details!
 */
function* moveDirectoryCrossVolumeGen(src, dest, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const hooks = opts.hooks || {};
  const signal = opts.signal || null;
  const sharedBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);

  const absSrc = path.resolve(src);
  const absDest = path.resolve(dest);
  const stageDir = getStagingDirForPair(absSrc, absDest);
  const payloadDir = getPayloadDir(stageDir);
  const workDir = getWorkDir(stageDir);
  const normSrc = normalizePathKey(absSrc);
  const normDest = normalizePathKey(absDest);

  let priorMeta = null;
  if (fsImpl.existsSync(stageDir)) {
    const candidate = readStageMeta(fsImpl, stageDir);
    if (candidate && candidate.normSrc === normSrc && candidate.normDest === normDest && candidate.kind === 'dir') {
      priorMeta = candidate;
    } else {
      throw new CrossVolumeMoveError('目标目录存在未识别或损坏的暂存目录，已停止操作以保护数据，请核对源目录与暂存目录', {
        code: 'STAGE_CONFLICT',
        stage: 'stage-init',
        partial: true,
        sourceIntact: false,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageDir,
      });
    }
  }

  if (!fsImpl.existsSync(absSrc)) {
    if (priorMeta && (priorMeta.phase === 'commit-failed' || priorMeta.phase === 'quarantine-pending' || priorMeta.phase === 'post-commit-mismatch' || (Array.isArray(priorMeta.onlyInStaging) && priorMeta.onlyInStaging.length > 0) || (Array.isArray(priorMeta.quarantinedFiles) && priorMeta.quarantinedFiles.length > 0))) {
      return yield* resumeCommitOnlyGen(fsImpl, stageDir, priorMeta, absDest, sharedBuf, signal, opts);
    }
    const e = new Error(`源目录不存在：${absSrc}`);
    e.code = 'ENOENT';
    throw e;
  }

  const priorCopied = new Map(Object.entries(priorMeta?.copiedFiles || {}));
  const priorOnlyInStaging = new Set(Array.isArray(priorMeta?.onlyInStaging) ? priorMeta.onlyInStaging : []);
  const priorOrigFiles = new Map(Object.entries(priorMeta?.originalManifest?.files || priorMeta?.copiedFiles || {}));
  const priorQDir = priorMeta?.quarantineDir || null;
  const priorQFiles = Array.isArray(priorMeta?.quarantinedFiles) ? priorMeta.quarantinedFiles : [];

  // Phase 1: Enumerate current source manifest
  let manifest;
  try {
    manifest = buildDirectoryManifest(absSrc, fsImpl);
  } catch (err) {
    throw new CrossVolumeMoveError(`枚举源文件夹失败：${err?.message || err}`, {
      code: err?.code || 'MANIFEST_FAILED',
      stage: 'manifest',
      partial: priorOnlyInStaging.size > 0,
      sourceIntact: priorOnlyInStaging.size === 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: priorMeta ? stageDir : null,
      onlyInStaging: [...priorOnlyInStaging],
      cause: err,
    });
  }

  // Reconcile prior quarantined / unique staged files on resume (NEVER skip missing staged files!)
  const preStagedOnly = new Map();
  const resumeConflicts = [];
  const missingInStaging = [];
  const corruptedInStaging = [];

  for (const rel of priorOnlyInStaging) {
    const stagedFull = toRelJoin(payloadDir, rel);
    const srcFull = toRelJoin(absSrc, rel);
    const rec = priorOrigFiles.get(rel) || priorCopied.get(rel);
    const stagedStat = safeLstat(fsImpl, stagedFull);
    const srcStat = safeLstat(fsImpl, srcFull);

    if (!stagedStat || !stagedStat.isFile()) {
      missingInStaging.push(rel);
      continue;
    }
    const stagedHash = yield* computeFileSha256Gen(stagedFull, fsImpl, sharedBuf, signal);
    if (rec && stagedHash.sha256 !== rec.sha256) {
      corruptedInStaging.push({ rel, expectedSha256: rec.sha256, actualSha256: stagedHash.sha256 });
      continue;
    }

    if (!srcStat) {
      preStagedOnly.set(rel, { sha256: stagedHash.sha256, size: stagedHash.size });
    } else if (srcStat.isFile()) {
      const srcHash = yield* computeFileSha256Gen(srcFull, fsImpl, sharedBuf, signal);
      if (srcHash.sha256 !== stagedHash.sha256) {
        resumeConflicts.push({ rel, reason: 'source-recreated-with-different-content' });
      }
    } else {
      resumeConflicts.push({ rel, reason: 'source-type-changed' });
    }
  }

  // Also check if a prior crash left any uncleaned quarantine files with conflicting or mutated content
  for (const pq of priorQFiles) {
    if (!pq || !pq.qPath || !fsImpl.existsSync(pq.qPath)) continue;
    const srcFull = toRelJoin(absSrc, pq.rel);
    const stagedFull = toRelJoin(payloadDir, pq.rel);
    const srcStat = safeLstat(fsImpl, srcFull);
    const qH = yield* computeFileSha256Gen(pq.qPath, fsImpl, sharedBuf, signal);
    if (pq.sha256 && qH.sha256 !== pq.sha256) {
      resumeConflicts.push({ rel: pq.rel, reason: 'quarantine-modified-after-crash', savedAt: pq.qPath, expectedSha256: pq.sha256, actualSha256: qH.sha256 });
      continue;
    }
    if (srcStat && srcStat.isFile()) {
      const srcH = yield* computeFileSha256Gen(srcFull, fsImpl, sharedBuf, signal);
      if (srcH.sha256 !== qH.sha256) {
        resumeConflicts.push({ rel: pq.rel, reason: 'quarantine-differs-from-source', savedAt: pq.qPath, stagedAt: fsImpl.existsSync(stagedFull) ? stagedFull : null });
      }
    } else if (!srcStat && !preStagedOnly.has(pq.rel)) {
      const stgSt = safeLstat(fsImpl, stagedFull);
      if (stgSt && stgSt.isFile()) {
        const stgH = yield* computeFileSha256Gen(stagedFull, fsImpl, sharedBuf, signal);
        if (!pq.sha256 || stgH.sha256 === pq.sha256) {
          preStagedOnly.set(pq.rel, { sha256: stgH.sha256, size: stgH.size });
        } else {
          corruptedInStaging.push({ rel: pq.rel, expectedSha256: pq.sha256, actualSha256: stgH.sha256 });
        }
      } else {
        missingInStaging.push(pq.rel);
      }
    }
  }

  if (missingInStaging.length > 0 || corruptedInStaging.length > 0) {
    const availQ = priorQFiles.filter(q => q && q.qPath && fsImpl.existsSync(q.qPath)).map(q => ({ rel: q.rel, savedAt: q.qPath }));
    throw new CrossVolumeMoveError(
      `暂存目录中存在缺失或被改写的唯一副本（${missingInStaging.concat(corruptedInStaging.map(c => c.rel)).slice(0, 3).join('、')}），已中止移动以防继续清理剩余源文件`,
      {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'manifest',
        partial: true,
        sourceIntact: false,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: availQ.length ? priorQDir : null,
        availableInQuarantine: availQ,
        onlyInStaging: [...preStagedOnly.keys()],
        remainingInSource: manifest.files.map(f => f.rel),
        missingInStaging,
        corruptedInStaging,
      }
    );
  }

  if (resumeConflicts.length > 0) {
    throw new CrossVolumeMoveError(
      `恢复跨盘移动时发现 ${resumeConflicts.length} 处冲突，已保留源目录与暂存目录中的两份内容，请手动核对`,
      {
        code: 'CROSS_VOLUME_RESUME_CONFLICT',
        stage: 'manifest',
        partial: true,
        sourceIntact: false,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: priorQDir && fsImpl.existsSync(priorQDir) ? priorQDir : null,
        onlyInStaging: [...preStagedOnly.keys()],
        remainingInSource: manifest.files.map(f => f.rel),
        conflicts: resumeConflicts,
      }
    );
  }

  try {
    fsImpl.mkdirSync(payloadDir, { recursive: true });
    fsImpl.mkdirSync(workDir, { recursive: true });
    for (const relDir of manifest.dirs) {
      fsImpl.mkdirSync(toRelJoin(payloadDir, relDir), { recursive: true });
    }
  } catch (err) {
    throw new CrossVolumeMoveError(`无法在目标卷创建暂存目录：${err?.message || err}`, {
      code: err?.code || 'STAGE_INIT_FAILED',
      stage: 'stage-init',
      partial: preStagedOnly.size > 0,
      sourceIntact: preStagedOnly.size === 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: priorMeta ? stageDir : null,
      onlyInStaging: [...preStagedOnly.keys()],
      cause: err,
    });
  }

  const copiedMap = new Map(preStagedOnly);
  const symlinkMap = new Map();
  let reusedCount = preStagedOnly.size;

  const meta = {
    version: 2,
    kind: 'dir',
    sourceDir: absSrc,
    targetDir: absDest,
    normSrc,
    normDest,
    phase: 'copy',
    startedAt: priorMeta?.startedAt || Date.now(),
    updatedAt: Date.now(),
    quarantineDir: null,
    quarantinedFiles: [],
    originalManifest: {
      dirs: [...new Set([...(priorMeta?.originalManifest?.dirs || []), ...manifest.dirs])],
      files: Object.fromEntries(priorOrigFiles.entries()),
      symlinks: { ...(priorMeta?.originalManifest?.symlinks || {}) },
    },
    copiedFiles: Object.fromEntries(copiedMap.entries()),
    copiedSymlinks: {},
    onlyInStaging: [...preStagedOnly.keys()],
    recoveredToSource: [],
    restoreFailed: [],
    conflicts: [],
    failedEntries: [],
  };
  try {
    writeStageMetaStrict(fsImpl, stageDir, meta);
    if (typeof opts.onStageInit === 'function') {
      opts.onStageInit({ stageDir, sourceDir: absSrc, targetDir: absDest, kind: 'dir' });
    }
  } catch (jErr) {
    let cleaned = false;
    if (preStagedOnly.size === 0) {
      try { cleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf).removed; } catch {}
    }
    throw new CrossVolumeMoveError(jErr.message, {
      code: jErr.code || 'JOURNAL_WRITE_FAILED',
      stage: 'stage-init',
      partial: preStagedOnly.size > 0,
      rolledBack: cleaned && preStagedOnly.size === 0,
      sourceIntact: preStagedOnly.size === 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: cleaned ? null : stageDir,
      onlyInStaging: [...preStagedOnly.keys()],
      cause: jErr,
    });
  }

  // Phase 2: Copy & SHA-256 verify into stageDir/payload (temps strictly inside stageDir/work)
  let currentWorkFile = null;
  try {
    for (let idx = 0; idx < manifest.files.length; idx++) {
      checkAbortSignal(signal);
      const f = manifest.files[idx];
      const srcFull = toRelJoin(absSrc, f.rel);
      const dstFull = toRelJoin(payloadDir, f.rel);
      fsImpl.mkdirSync(path.dirname(dstFull), { recursive: true });

      let reused = false;
      const priorRec = priorCopied.get(f.rel);
      const existingDst = safeLstat(fsImpl, dstFull);
      if (priorRec && existingDst && existingDst.isFile()) {
        try {
          const dstCheck = yield* computeFileSha256Gen(dstFull, fsImpl, sharedBuf, signal);
          if (dstCheck.sha256 === priorRec.sha256) {
            const srcCheck = yield* computeFileSha256Gen(srcFull, fsImpl, sharedBuf, signal);
            if (srcCheck.sha256 === priorRec.sha256) {
              f.copiedSha256 = priorRec.sha256;
              copiedMap.set(f.rel, { sha256: priorRec.sha256, size: priorRec.size });
              reused = true;
              reusedCount++;
            }
          }
        } catch {}
      }

      if (!reused) {
        const workPart = path.join(workDir, `part.${idx}.${makeNonce()}`);
        currentWorkFile = workPart;
        const { sha256, size } = yield* copyFileExclusiveAndHashGen(srcFull, workPart, fsImpl, sharedBuf, signal);
        if (fsImpl.existsSync(dstFull)) {
          try { fsImpl.unlinkSync(dstFull); } catch {}
        }
        fsImpl.renameSync(workPart, dstFull);
        currentWorkFile = null;
        f.copiedSha256 = sha256;
        copiedMap.set(f.rel, { sha256, size });
      }

      if (typeof opts.onProgress === 'function') {
        opts.onProgress({ phase: 'copy', done: idx + 1, total: manifest.files.length, rel: f.rel });
      }
      yield;
    }

    for (const sym of manifest.symlinks) {
      checkAbortSignal(signal);
      const dstSym = toRelJoin(payloadDir, sym.rel);
      fsImpl.mkdirSync(path.dirname(dstSym), { recursive: true });
      const existingSym = safeLstat(fsImpl, dstSym);
      let needCreate = true;
      if (existingSym && existingSym.isSymbolicLink()) {
        try {
          if (fsImpl.readlinkSync(dstSym) === sym.linkTarget) needCreate = false;
          else removeSymlinkSafe(fsImpl, dstSym);
        } catch {
          removeSymlinkSafe(fsImpl, dstSym);
        }
      }
      if (needCreate) createSymlinkSafe(fsImpl, sym.linkTarget, dstSym, sym.isDirTarget);
      if (fsImpl.readlinkSync(dstSym) !== sym.linkTarget) {
        throw Object.assign(new Error(`符号链接校验失败：${sym.rel}`), { code: 'COPY_VERIFY_FAILED' });
      }
      symlinkMap.set(sym.rel, sym.linkTarget);
      yield;
    }

    meta.originalManifest.files = Object.fromEntries(copiedMap.entries());
    meta.originalManifest.symlinks = Object.fromEntries(symlinkMap.entries());
    meta.copiedFiles = Object.fromEntries(copiedMap.entries());
    meta.copiedSymlinks = Object.fromEntries(symlinkMap.entries());
    meta.updatedAt = Date.now();
    writeStageMetaStrict(fsImpl, stageDir, meta);
  } catch (err) {
    if (currentWorkFile) {
      try { if (fsImpl.existsSync(currentWorkFile)) fsImpl.unlinkSync(currentWorkFile); } catch {}
    }
    meta.copiedFiles = Object.fromEntries(copiedMap.entries());
    meta.copiedSymlinks = Object.fromEntries(symlinkMap.entries());
    meta.updatedAt = Date.now();
    try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}

    let stageCleaned = false;
    const isEnospcOrCancel = err && (err.code === 'ENOSPC' || err.code === 'MOVE_CANCELED' || err.code === 'JOURNAL_WRITE_FAILED');
    if (preStagedOnly.size === 0 && isEnospcOrCancel && fsImpl.existsSync(absSrc)) {
      try { stageCleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf).removed; } catch {}
    }
    throw new CrossVolumeMoveError(
      err?.code === 'MOVE_CANCELED'
        ? '跨盘移动已取消，原文件夹保持完整'
        : `跨盘复制阶段失败（${err?.code || 'ERR'}）：${err?.message || err}，原文件夹保持完整`,
      {
        code: err?.code || 'COPY_FAILED',
        stage: 'copy',
        partial: preStagedOnly.size > 0,
        rolledBack: stageCleaned && preStagedOnly.size === 0,
        sourceIntact: preStagedOnly.size === 0,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageCleaned ? null : stageDir,
        onlyInStaging: [...preStagedOnly.keys()],
        remainingInSource: manifest.files.map(f => f.rel),
        cause: err,
      }
    );
  }

  // Phase 2.5: Pre-cleanup full-tree verification of source
  const addedInSource = [];
  const modifiedInSource = [];
  try {
    const manifestFileSet = new Set(manifest.files.map(f => f.rel));
    const manifestDirSet = new Set(manifest.dirs);
    const manifestSymSet = new Set(manifest.symlinks.map(s => s.rel));

    const currentManifest = buildDirectoryManifest(absSrc, fsImpl);
    for (const f of currentManifest.files) if (!manifestFileSet.has(f.rel)) addedInSource.push(f.rel);
    for (const d of currentManifest.dirs) if (!manifestDirSet.has(d)) addedInSource.push(d + '/');
    for (const s of currentManifest.symlinks) if (!manifestSymSet.has(s.rel)) addedInSource.push(s.rel);

    for (const f of manifest.files) {
      checkAbortSignal(signal);
      const srcFull = toRelJoin(absSrc, f.rel);
      const st = safeLstat(fsImpl, srcFull);
      if (!st || !st.isFile()) { modifiedInSource.push(f.rel); continue; }
      const cur = yield* computeFileSha256Gen(srcFull, fsImpl, sharedBuf, signal);
      if (cur.sha256 !== f.copiedSha256) modifiedInSource.push(f.rel);
    }
    for (const sym of manifest.symlinks) {
      const srcSym = toRelJoin(absSrc, sym.rel);
      const st = safeLstat(fsImpl, srcSym);
      if (!st || !st.isSymbolicLink() || fsImpl.readlinkSync(srcSym) !== sym.linkTarget) modifiedInSource.push(sym.rel);
    }
  } catch (err) {
    let stageCleaned = false;
    if (preStagedOnly.size === 0 && fsImpl.existsSync(absSrc)) {
      try { stageCleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf).removed; } catch {}
    }
    throw new CrossVolumeMoveError(`清理前校验源文件夹失败：${err?.message || err}`, {
      code: err?.code || 'VERIFY_FAILED',
      stage: 'verify',
      partial: preStagedOnly.size > 0,
      rolledBack: stageCleaned && preStagedOnly.size === 0,
      sourceIntact: preStagedOnly.size === 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: stageCleaned ? null : stageDir,
      onlyInStaging: [...preStagedOnly.keys()],
      cause: err,
    });
  }

  if (addedInSource.length > 0 || modifiedInSource.length > 0) {
    let stageCleaned = false;
    if (preStagedOnly.size === 0) {
      try { stageCleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf).removed; } catch {}
    }
    const code = modifiedInSource.length > 0 ? 'SRC_MODIFIED_DURING_MOVE' : 'SRC_CHANGED_DURING_MOVE';
    const msg = modifiedInSource.length > 0
      ? `移动过程中源文件被修改（${modifiedInSource.slice(0, 3).join('、')}），已中止移动并保留原文件夹最新内容`
      : `移动过程中源文件夹出现新增内容（${addedInSource.slice(0, 3).join('、')}），已中止移动并保留原文件夹完整内容`;
    throw new CrossVolumeMoveError(msg, {
      code,
      stage: 'verify',
      partial: preStagedOnly.size > 0,
      rolledBack: stageCleaned && preStagedOnly.size === 0,
      sourceIntact: preStagedOnly.size === 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: stageCleaned ? null : stageDir,
      onlyInStaging: [...preStagedOnly.keys()],
      remainingInSource: manifest.files.map(f => f.rel),
      addedInSource,
      modifiedInSource,
    });
  }

  if (typeof hooks.afterPhase2Verify === 'function') {
    hooks.afterPhase2Verify({ absSrc, absDest, stageDir, payloadDir, manifest });
  }

  const preCleanupStageCheck = yield* verifyPayloadTreeGen(
    fsImpl, payloadDir, copiedMap, meta.originalManifest.dirs, symlinkMap, sharedBuf, signal
  );
  if (!preCleanupStageCheck.ok) {
    throw new CrossVolumeMoveError('清理源文件前检测到暂存副本缺失或被外部修改，已中止清理并保留源文件夹完整内容', {
      code: 'STAGING_INTEGRITY_FAILED',
      stage: 'verify',
      partial: preStagedOnly.size > 0,
      rolledBack: false,
      sourceIntact: preStagedOnly.size === 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: stageDir,
      onlyInStaging: preCleanupStageCheck.presentVerified.filter(r => preStagedOnly.has(r)),
      remainingInSource: manifest.files.map(f => f.rel),
      missingInStaging: preCleanupStageCheck.missing,
      corruptedInStaging: preCleanupStageCheck.corrupted,
    });
  }

  let srcWorkDir = null;
  try {
    srcWorkDir = createExclusiveDir(fsImpl, path.dirname(absSrc), SRC_WORK_PREFIX);
  } catch (wErr) {
    let stageCleaned = false;
    if (preStagedOnly.size === 0) {
      try { stageCleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf).removed; } catch {}
    }
    throw new CrossVolumeMoveError(`无法在源卷创建安全隔离工作区：${wErr?.message || wErr}`, {
      code: wErr?.code || 'SRC_WORK_INIT_FAILED',
      stage: 'source-cleanup',
      partial: preStagedOnly.size > 0,
      rolledBack: stageCleaned && preStagedOnly.size === 0,
      sourceIntact: preStagedOnly.size === 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: stageCleaned ? null : stageDir,
      onlyInStaging: [...preStagedOnly.keys()],
      cause: wErr,
    });
  }

  meta.phase = 'cleanup';
  meta.quarantineDir = srcWorkDir;
  meta.quarantinedFiles = [];
  meta.updatedAt = Date.now();
  try {
    writeStageMetaStrict(fsImpl, stageDir, meta);
  } catch (jErr) {
    cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);
    let stageCleaned = false;
    if (preStagedOnly.size === 0) {
      try { stageCleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf).removed; } catch {}
    }
    throw new CrossVolumeMoveError(jErr.message, {
      code: 'JOURNAL_WRITE_FAILED',
      stage: 'verify',
      partial: preStagedOnly.size > 0,
      rolledBack: stageCleaned && preStagedOnly.size === 0,
      sourceIntact: preStagedOnly.size === 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: stageCleaned ? null : stageDir,
      onlyInStaging: [...preStagedOnly.keys()],
      remainingInSource: manifest.files.map(f => f.rel),
      cause: jErr,
    });
  }

  // =========================================================================
  // Phase 3: Atomic Same-Volume Quarantine ONLY (DEFERRED DISPOSAL!)
  // ZERO unlinkSync of qPath until Phase 5 commits & verifies absDest!
  // =========================================================================
  const quarantinedFiles = []; // { rel, qPath, sha256 }
  const removedSymlinks = [];
  const removedDirs = [];
  const failedEntries = [];
  const cleanupModified = [];
  const cleanupAdded = [];
  const cleanupStageCorrupt = [];
  const cleanupStageMissing = [];
  const cleanupConflicts = [];
  let cleanupError = null;

  for (let idx = 0; idx < manifest.files.length; idx++) {
    const f = manifest.files[idx];
    const srcFull = toRelJoin(absSrc, f.rel);
    const stagedFull = toRelJoin(payloadDir, f.rel);

    try {
      if (typeof hooks.beforeSourceUnlink === 'function') {
        hooks.beforeSourceUnlink({ rel: f.rel, srcFull, stageDir, payloadDir });
      }

      const stagedStat = safeLstat(fsImpl, stagedFull);
      if (!stagedStat || !stagedStat.isFile()) {
        cleanupStageMissing.push(f.rel);
        cleanupError = Object.assign(new Error(`暂存副本缺失：${f.rel}`), { code: 'STAGING_INTEGRITY_FAILED' });
        break;
      }
      const stagedCheck = yield* computeFileSha256Gen(stagedFull, fsImpl, sharedBuf, null);
      if (stagedCheck.sha256 !== f.copiedSha256) {
        cleanupStageCorrupt.push({ rel: f.rel, expectedSha256: f.copiedSha256, actualSha256: stagedCheck.sha256 });
        cleanupError = Object.assign(new Error(`暂存副本内容被改写：${f.rel}`), { code: 'STAGING_INTEGRITY_FAILED' });
        break;
      }

      const srcStat = safeLstat(fsImpl, srcFull);
      if (!srcStat || !srcStat.isFile()) {
        cleanupModified.push(f.rel);
        cleanupError = Object.assign(new Error(`源文件已变化或不存在：${f.rel}`), { code: 'SRC_MODIFIED_DURING_MOVE' });
        break;
      }

      const qPath = path.join(srcWorkDir, `q.${idx}.${makeNonce()}`);
      const qEntry = { rel: f.rel, qPath, sha256: f.copiedSha256 };
      // Persist quarantine intent & path BEFORE renaming srcFull -> qPath!
      meta.quarantineDir = srcWorkDir;
      meta.pendingQuarantine = qEntry;
      meta.updatedAt = Date.now();
      try {
        writeStageMetaStrict(fsImpl, stageDir, meta);
      } catch (jErr) {
        failedEntries.push({ rel: f.rel, code: 'JOURNAL_WRITE_FAILED', message: jErr.message });
        cleanupError = jErr;
        break;
      }
      try {
        fsImpl.renameSync(srcFull, qPath);
      } catch (qErr) {
        meta.pendingQuarantine = null;
        try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
        failedEntries.push({ rel: f.rel, code: qErr?.code || 'QUARANTINE_FAILED', message: qErr?.message || String(qErr) });
        cleanupError = qErr;
        break;
      }
      // Track IMMEDIATELY so rollback ALWAYS knows qPath lives in srcWorkDir!
      quarantinedFiles.push(qEntry);
      meta.pendingQuarantine = null;

      const qHash = yield* computeFileSha256Gen(qPath, fsImpl, sharedBuf, null);
      if (qHash.sha256 !== f.copiedSha256) {
        cleanupModified.push(f.rel);
        cleanupError = Object.assign(new Error(`源文件在清理前被改写，已保留最新内容：${f.rel}`), { code: 'SRC_MODIFIED_DURING_MOVE' });
        break;
      }

      // Item B case 1: A brand-new file appeared at vacated srcFull!
      // NEVER delete qPath (a1) — preserve BOTH v3 (at srcFull) AND a1 (in qPath & stageDir)!
      if (safeLstat(fsImpl, srcFull)) {
        cleanupAdded.push(f.rel);
        cleanupConflicts.push({
          rel: f.rel,
          reason: 'source-recreated-during-quarantine',
          savedAt: qPath,
          stagedAt: stagedFull,
          expectedSha256: f.copiedSha256,
        });
        cleanupError = Object.assign(new Error(`清理期间源路径出现新建同名文件，已同时保留新旧两版：${f.rel}`), { code: 'SRC_MODIFIED_DURING_MOVE' });
        break;
      }

      meta.quarantinedFiles = quarantinedFiles;
      meta.onlyInStaging = [...preStagedOnly.keys(), ...quarantinedFiles.map(q => q.rel)];
      meta.updatedAt = Date.now();
      if (manifest.files.length <= 64 || quarantinedFiles.length === 1 || quarantinedFiles.length % 64 === 0) {
        try {
          writeStageMetaStrict(fsImpl, stageDir, meta);
        } catch (jErr) {
          failedEntries.push({ rel: f.rel, code: 'JOURNAL_WRITE_FAILED', message: jErr.message });
          cleanupError = jErr;
          break;
        }
      }
    } catch (err) {
      failedEntries.push({ rel: f.rel, code: err?.code || 'CLEANUP_FAILED', message: err?.message || String(err) });
      cleanupError = err;
      break;
    }
    yield;
  }

  if (!cleanupError) {
    for (const sym of manifest.symlinks) {
      const srcSym = toRelJoin(absSrc, sym.rel);
      const dstSym = toRelJoin(payloadDir, sym.rel);
      try {
        const dstSt = safeLstat(fsImpl, dstSym);
        if (!dstSt || !dstSt.isSymbolicLink() || fsImpl.readlinkSync(dstSym) !== sym.linkTarget) {
          cleanupStageMissing.push(sym.rel);
          cleanupError = Object.assign(new Error(`暂存符号链接校验失败：${sym.rel}`), { code: 'STAGING_INTEGRITY_FAILED' });
          break;
        }
        const st = safeLstat(fsImpl, srcSym);
        if (!st || !st.isSymbolicLink() || fsImpl.readlinkSync(srcSym) !== sym.linkTarget) {
          cleanupModified.push(sym.rel);
          cleanupError = Object.assign(new Error(`源符号链接已变化：${sym.rel}`), { code: 'SRC_MODIFIED_DURING_MOVE' });
          break;
        }
        removeSymlinkSafe(fsImpl, srcSym);
        removedSymlinks.push(sym);
      } catch (err) {
        failedEntries.push({ rel: sym.rel, code: err?.code || 'UNLINK_FAILED', message: err?.message || String(err) });
        cleanupError = err;
        break;
      }
      yield;
    }
  }

  // Phase 4: Remove ONLY verified-empty directories bottom-up
  if (!cleanupError) {
    const dirsBottomUp = [...manifest.dirs].sort((a, b) => b.split('/').length - a.split('/').length);
    for (const relDir of dirsBottomUp) {
      const absDir = toRelJoin(absSrc, relDir);
      try {
        const remaining = fsImpl.readdirSync(absDir);
        if (remaining.length > 0) {
          for (const rem of remaining) cleanupAdded.push(`${relDir}/${rem}`);
          cleanupError = Object.assign(new Error(`子目录非空（存在新增文件）：${relDir}`), { code: 'SRC_CHANGED_DURING_MOVE' });
          break;
        }
        fsImpl.rmdirSync(absDir);
        removedDirs.push(relDir);
      } catch (err) {
        failedEntries.push({ rel: relDir + '/', code: err?.code || 'RMDIR_FAILED', message: err?.message || String(err) });
        cleanupError = err;
        break;
      }
    }
    if (!cleanupError) {
      try {
        const rootRemaining = fsImpl.readdirSync(absSrc);
        if (rootRemaining.length > 0) {
          for (const rem of rootRemaining) cleanupAdded.push(rem);
          cleanupError = Object.assign(new Error(`源目录非空（存在新增文件）：${rootRemaining.slice(0, 3).join('、')}`), { code: 'SRC_CHANGED_DURING_MOVE' });
        } else {
          fsImpl.rmdirSync(absSrc);
        }
      } catch (err) {
        failedEntries.push({ rel: '.', code: err?.code || 'RMDIR_FAILED', message: err?.message || String(err) });
        cleanupError = err;
      }
    }
  }

  // =========================================================================
  // Phase 5: Pre-Commit Dual Verification (payloadDir + quarantinedFiles!)
  // If EITHER fails -> jump straight to Safe Rollback while ALL originals are STILL alive in srcWorkDir!
  // =========================================================================
  if (!cleanupError) {
    const finalStageCheck = yield* verifyPayloadTreeGen(
      fsImpl, payloadDir, copiedMap, meta.originalManifest.dirs, symlinkMap, sharedBuf, null
    );
    if (!finalStageCheck.ok) {
      cleanupStageMissing.push(...finalStageCheck.missing);
      cleanupStageCorrupt.push(...finalStageCheck.corrupted);
      cleanupError = Object.assign(new Error('提交前检测到暂存目录缺失或损坏，正在从源卷隔离区恢复原件'), { code: 'STAGING_INTEGRITY_FAILED' });
    }
  }

  // Re-verify every quarantined file BEFORE committing absDest (catches Item B case 2 lingering write handle!)
  if (!cleanupError) {
    for (const q of quarantinedFiles) {
      try {
        const cur = yield* computeFileSha256Gen(q.qPath, fsImpl, sharedBuf, null);
        if (cur.sha256 !== q.sha256) {
          cleanupModified.push(q.rel);
          cleanupError = Object.assign(new Error(`隔离区源文件在提交前仍被写入更新，已中止提交并保住新版：${q.rel}`), { code: 'SRC_MODIFIED_DURING_MOVE' });
          break;
        }
      } catch (qReadErr) {
        failedEntries.push({ rel: q.rel, code: qReadErr?.code || 'QUARANTINE_READ_FAILED', message: qReadErr?.message || String(qReadErr) });
        cleanupError = qReadErr;
        break;
      }
    }
  }

  // Commit atomically ONLY when both payloadDir and quarantinedFiles passed 100%!
  if (!cleanupError) {
    meta.phase = 'committing';
    meta.commitId = meta.commitId || makeNonce();
    meta.commitTargetIdentity = captureFileIdentity(fsImpl, payloadDir);
    meta.quarantineDir = srcWorkDir;
    meta.quarantinedFiles = quarantinedFiles;
    meta.onlyInStaging = [...copiedMap.keys()];
    meta.updatedAt = Date.now();
    writeStageMetaStrict(fsImpl, stageDir, meta);

    try {
      try {
        atomicRenameNoOverwriteSync(fsImpl, payloadDir, absDest, opts);
      } catch (renErr) {
        if (renErr && renErr.code === 'EEXIST') {
          meta.phase = 'commit-failed';
          meta.updatedAt = Date.now();
          try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
          throw new CrossVolumeMoveError(`目标目录已存在其他文件或目录，已保留双方与隔离副本供核对：${absDest}`, {
            code: 'CROSS_VOLUME_RESUME_CONFLICT',
            stage: 'commit',
            partial: true,
            rolledBack: false,
            sourceIntact: false,
            hadPartialCleanup: true,
            sourceDir: absSrc,
            targetDir: absDest,
            stagingDir: stageDir,
            quarantineDir: srcWorkDir,
            availableInQuarantine: quarantinedFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
            conflicts: [{ rel: '.', reason: 'target-already-exists' }],
            cause: renErr,
          });
        }
        throw renErr;
      }
      // Item 1: KEEP stageDir & quarantineDir alive until post-commit target verification passes 100%!
      const postTargetCheck = yield* verifyPayloadTreeGen(
        fsImpl, absDest, copiedMap, meta.originalManifest.dirs, symlinkMap, sharedBuf, null
      );
      if (!postTargetCheck.ok) {
        meta.phase = 'post-commit-mismatch';
        meta.quarantineDir = srcWorkDir;
        meta.quarantinedFiles = quarantinedFiles;
        meta.missingInTarget = postTargetCheck.missing;
        meta.corruptedInTarget = postTargetCheck.corrupted;
        meta.updatedAt = Date.now();
        try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
        throw new CrossVolumeMoveError(
          '目标目录提交后完整性核对未通过（存在缺件或内容不一致），已完整保留源卷隔离原件与日志供恢复',
          {
            code: 'STAGING_INTEGRITY_FAILED',
            stage: 'post-commit-verify',
            partial: true,
            rolledBack: false,
            sourceIntact: false,
            hadPartialCleanup: true,
            sourceDir: absSrc,
            targetDir: absDest,
            stagingDir: stageDir,
            quarantineDir: srcWorkDir,
            availableInQuarantine: quarantinedFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
            missingInTarget: postTargetCheck.missing,
            corruptedInTarget: postTargetCheck.corrupted,
            missingInStaging: postTargetCheck.missing,
            corruptedInStaging: postTargetCheck.corrupted,
          }
        );
      }

      // Item 2: NOW (and ONLY after final target is verified!) dispose quarantined originals with exclusive + target protection!
      const dispOpts = { ...opts, targetRoot: absDest, targetKind: 'dir' };
      const disp = yield* disposeQuarantinedAfterCommitGen(fsImpl, srcWorkDir, quarantinedFiles, sharedBuf, dispOpts);
      if ((disp.targetFailures && disp.targetFailures.length > 0) || disp.preservedConflicts.length > 0 || disp.lockedEntries.length > 0) {
        const hasTargetFail = !!(disp.targetFailures && disp.targetFailures.length > 0);
        meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
        meta.quarantineDir = srcWorkDir;
        meta.quarantinedFiles = disp.remainingQFiles;
        meta.onlyInStaging = [];
        meta.conflicts = disp.preservedConflicts;
        meta.failedEntries = disp.lockedEntries;
        if (hasTargetFail) meta.corruptedInTarget = disp.targetFailures;
        meta.updatedAt = Date.now();
        try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
        const hasMut = disp.preservedConflicts.length > 0;
        throw new CrossVolumeMoveError(
          hasTargetFail
            ? '清理源隔离件前核对或保护最终目标失败，已保留源隔离区原件供恢复'
            : (hasMut
              ? '目标目录已提交并核验完整，但源隔离区检测到并发写入的新版本，已保留于隔离目录供核对'
              : '目标目录已提交并核验完整，但源隔离件被占用或无权限清理，已保留于隔离目录供稍后重试'),
          {
            code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
            stage: hasTargetFail ? 'post-commit-verify' : 'commit',
            partial: true,
            rolledBack: false,
            sourceIntact: false,
            hadPartialCleanup: true,
            sourceDir: absSrc,
            targetDir: absDest,
            stagingDir: stageDir,
            quarantineDir: srcWorkDir,
            availableInQuarantine: disp.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
            conflicts: disp.preservedConflicts,
            lockedEntries: disp.lockedEntries,
            failedEntries: disp.lockedEntries,
            corruptedInTarget: disp.targetFailures || [],
          }
        );
      }
      if (priorQDir && priorQDir !== srcWorkDir) {
        const priorDisp = yield* disposeQuarantinedAfterCommitGen(fsImpl, priorQDir, priorQFiles, sharedBuf, dispOpts);
        if ((priorDisp.targetFailures && priorDisp.targetFailures.length > 0) || priorDisp.preservedConflicts.length > 0 || priorDisp.lockedEntries.length > 0) {
          const hasTargetFail = !!(priorDisp.targetFailures && priorDisp.targetFailures.length > 0);
          meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
          meta.quarantineDir = priorQDir;
          meta.quarantinedFiles = priorDisp.remainingQFiles;
          meta.conflicts = priorDisp.preservedConflicts;
          meta.failedEntries = priorDisp.lockedEntries;
          if (hasTargetFail) meta.corruptedInTarget = priorDisp.targetFailures;
          meta.updatedAt = Date.now();
          try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
          const hasMut = priorDisp.preservedConflicts.length > 0;
          throw new CrossVolumeMoveError(
            hasTargetFail
              ? '清理上次遗留隔离件前核对或保护最终目标失败，已保留隔离区原件'
              : (hasMut ? '目标目录已提交，但上次中断遗留的源隔离区检测到变更版本，已保留于隔离目录供核对' : '目标目录已提交，但上次中断遗留的源隔离件被占用，已保留于隔离目录'),
            {
              code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
              stage: hasTargetFail ? 'post-commit-verify' : 'commit',
              partial: true,
              rolledBack: false,
              sourceIntact: false,
              hadPartialCleanup: true,
              sourceDir: absSrc,
              targetDir: absDest,
              stagingDir: stageDir,
              quarantineDir: priorQDir,
              availableInQuarantine: priorDisp.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
              conflicts: priorDisp.preservedConflicts,
              lockedEntries: priorDisp.lockedEntries,
              failedEntries: priorDisp.lockedEntries,
              corruptedInTarget: priorDisp.targetFailures || [],
            }
          );
        }
      }
      cleanupEmptyStageWrapper(fsImpl, stageDir);
      return {
        dest: absDest,
        filesMoved: manifest.files.length + preStagedOnly.size,
        dirsMoved: manifest.dirs.length,
        symlinksMoved: manifest.symlinks.length,
        reusedCount,
      };
    } catch (commitErr) {
      if (commitErr instanceof CrossVolumeMoveError) throw commitErr;
      // Commit rename failed -> keep BOTH payloadDir AND srcWorkDir intact until recovery succeeds!
      meta.phase = 'commit-failed';
      meta.quarantineDir = srcWorkDir;
      meta.quarantinedFiles = quarantinedFiles;
      meta.onlyInStaging = [...copiedMap.keys()];
      meta.failedEntries = [{ rel: '.', code: commitErr?.code || 'COMMIT_RENAME_FAILED', message: commitErr?.message || String(commitErr) }];
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      throw new CrossVolumeMoveError(
        `文件已全部安全复制到暂存目录，但最终重命名到目标路径失败（${commitErr?.code || 'ERR'}），已完整保留暂存与隔离副本供恢复重试`,
        {
          code: 'CROSS_VOLUME_PARTIAL_MOVE',
          stage: 'commit',
          partial: true,
          rolledBack: false,
          sourceIntact: false,
          hadPartialCleanup: true,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: srcWorkDir,
          availableInQuarantine: quarantinedFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
          onlyInStaging: [...copiedMap.keys()],
          failedEntries: meta.failedEntries,
          cause: commitErr,
        }
      );
    }
  }

  // =========================================================================
  // Safe Rollback (Items A & B):
  // Restore directly from same-volume quarantinedFiles FIRST (works even if payloadDir is damaged!)
  // =========================================================================
  const recoveredToSource = [];
  const restoreFailed = [];
  const conflicts = [...cleanupConflicts];
  const quarantinedSet = new Set(quarantinedFiles.map(q => q.rel));

  try {
    if (!fsImpl.existsSync(absSrc)) fsImpl.mkdirSync(absSrc, { recursive: true });
    const dirsTopDown = [...removedDirs].sort((a, b) => a.split('/').length - b.split('/').length);
    for (const relDir of dirsTopDown) {
      fsImpl.mkdirSync(toRelJoin(absSrc, relDir), { recursive: true });
    }
  } catch (dirErr) {
    restoreFailed.push({ rel: '.', code: dirErr?.code || 'MKDIR_FAILED', message: dirErr?.message || String(dirErr) });
  }

  const stillInQuarantine = [];
  for (let rIdx = 0; rIdx < quarantinedFiles.length; rIdx++) {
    const q = quarantinedFiles[rIdx];
    const srcFull = toRelJoin(absSrc, q.rel);
    const stagedFull = toRelJoin(payloadDir, q.rel);
    try {
      if (typeof hooks.beforeRestoreFile === 'function') {
        hooks.beforeRestoreFile({ rel: q.rel, srcFull, stagedFull, qPath: q.qPath });
      }
      fsImpl.mkdirSync(path.dirname(srcFull), { recursive: true });
      const existingSrc = safeLstat(fsImpl, srcFull);
      if (existingSrc) {
        // Item B1: srcFull is occupied! Check if identical to quarantined qPath; if different (v3 vs a1),
        // NEVER overwrite v3 AND NEVER delete qPath (a1)!
        if (existingSrc.isFile() && fsImpl.existsSync(q.qPath)) {
          const curSrcH = yield* computeFileSha256Gen(srcFull, fsImpl, sharedBuf, null);
          const qH = yield* computeFileSha256Gen(q.qPath, fsImpl, sharedBuf, null);
          if (curSrcH.sha256 === qH.sha256) {
            try { fsImpl.unlinkSync(q.qPath); } catch {}
            recoveredToSource.push(q.rel);
            continue;
          }
        }
        if (!conflicts.some(c => c.rel === q.rel)) {
          conflicts.push({
            rel: q.rel,
            reason: 'target-exists-with-different-content',
            savedAt: q.qPath,
            stagedAt: fsImpl.existsSync(stagedFull) ? stagedFull : null,
          });
        }
        if (fsImpl.existsSync(q.qPath)) stillInQuarantine.push(q);
        continue;
      }

      // Restore directly from same-volume qPath via atomic renameSync!
      if (fsImpl.existsSync(q.qPath)) {
        fsImpl.renameSync(q.qPath, srcFull);
        recoveredToSource.push(q.rel);
        continue;
      }

      // Fallback only if qPath somehow vanished: copy from verified staging payload via exclusive srcWorkDir temp
      if (fsImpl.existsSync(stagedFull)) {
        const restoreWorkTmp = path.join(srcWorkDir, `restore.${rIdx}.${makeNonce()}`);
        const copied = yield* copyFileExclusiveAndHashGen(stagedFull, restoreWorkTmp, fsImpl, sharedBuf, null);
        if (copied.sha256 !== q.sha256) {
          try { fsImpl.unlinkSync(restoreWorkTmp); } catch {}
          restoreFailed.push({ rel: q.rel, code: 'RESTORE_VERIFY_FAILED', message: '恢复回写源端校验不一致' });
          continue;
        }
        if (safeLstat(fsImpl, srcFull)) {
          try { fsImpl.unlinkSync(restoreWorkTmp); } catch {}
          conflicts.push({ rel: q.rel, reason: 'target-created-during-rollback', stagedAt: stagedFull });
          continue;
        }
        fsImpl.renameSync(restoreWorkTmp, srcFull);
        recoveredToSource.push(q.rel);
      } else {
        restoreFailed.push({ rel: q.rel, code: 'RESTORE_SOURCE_MISSING', message: '隔离件与暂存副本均缺失' });
      }
    } catch (rErr) {
      restoreFailed.push({ rel: q.rel, code: rErr?.code || 'RESTORE_FAILED', message: rErr?.message || String(rErr) });
      if (fsImpl.existsSync(q.qPath)) stillInQuarantine.push(q);
    }
  }

  for (const sym of removedSymlinks) {
    const srcSym = toRelJoin(absSrc, sym.rel);
    try {
      if (!safeLstat(fsImpl, srcSym)) {
        fsImpl.mkdirSync(path.dirname(srcSym), { recursive: true });
        createSymlinkSafe(fsImpl, sym.linkTarget, srcSym, sym.isDirTarget);
      }
    } catch (rErr) {
      restoreFailed.push({ rel: sym.rel, code: rErr?.code || 'RESTORE_SYMLINK_FAILED', message: rErr?.message || String(rErr) });
    }
  }

  const srcWorkHasSavedFiles = (() => {
    try { return fsImpl.existsSync(srcWorkDir) && fsImpl.readdirSync(srcWorkDir).length > 0; } catch { return false; }
  })();
  if (!srcWorkHasSavedFiles) cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);

  // Honest verification of ACTUAL files remaining in absSrc AND ACTUAL verified files in payloadDir!
  const remainingInSource = [];
  const actualOnlyInStaging = [];
  const actualMissingInStaging = [...cleanupStageMissing];
  let allAccountedInSource =
    restoreFailed.length === 0 &&
    conflicts.length === 0 &&
    preStagedOnly.size === 0 &&
    !srcWorkHasSavedFiles;

  for (const f of manifest.files) {
    const srcFull = toRelJoin(absSrc, f.rel);
    const stagedFull = toRelJoin(payloadDir, f.rel);
    const st = safeLstat(fsImpl, srcFull);
    if (st && st.isFile()) {
      remainingInSource.push(f.rel);
      try {
        const cur = yield* computeFileSha256Gen(srcFull, fsImpl, sharedBuf, null);
        if (cur.sha256 !== f.copiedSha256) {
          // If this file had been quarantined & restored directly from qPath with newer v2, v2 is safely in src!
          // If NOT in recoveredToSource and was quarantined -> conflict (another file v3 took its slot)!
          if (quarantinedSet.has(f.rel) && !recoveredToSource.includes(f.rel)) {
            allAccountedInSource = false;
            if (!conflicts.some(c => c.rel === f.rel)) {
              conflicts.push({ rel: f.rel, reason: 'source-replaced-with-different-version' });
            }
          }
        }
      } catch {
        allAccountedInSource = false;
      }
    } else {
      allAccountedInSource = false;
      // Only claim f.rel is in onlyInStaging if payloadDir/f.rel ACTUALLY exists and verifies! (Item A!)
      const dstSt = safeLstat(fsImpl, stagedFull);
      if (dstSt && dstSt.isFile()) {
        try {
          const dh = yield* computeFileSha256Gen(stagedFull, fsImpl, sharedBuf, null);
          if (dh.sha256 === f.copiedSha256) actualOnlyInStaging.push(f.rel);
          else cleanupStageCorrupt.push({ rel: f.rel, expectedSha256: f.copiedSha256, actualSha256: dh.sha256 });
        } catch {
          actualMissingInStaging.push(f.rel);
        }
      } else {
        if (!actualMissingInStaging.includes(f.rel)) actualMissingInStaging.push(f.rel);
      }
    }
  }
  for (const rel of preStagedOnly.keys()) {
    const stagedFull = toRelJoin(payloadDir, rel);
    if (safeLstat(fsImpl, stagedFull)?.isFile() && !actualOnlyInStaging.includes(rel)) {
      actualOnlyInStaging.push(rel);
    }
  }

  let stageRemoved = false;
  if (allAccountedInSource && actualOnlyInStaging.length === 0) {
    const cleanRes = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, symlinkMap, sharedBuf);
    stageRemoved = cleanRes.removed && cleanRes.untouchedFiles.length === 0;
    if (!stageRemoved) {
      for (const u of cleanRes.untouchedFiles) conflicts.push({ rel: u, reason: 'staging-modified-externally' });
    }
  }

  if (stageRemoved) {
    const errCode = actualMissingInStaging.length > 0 || cleanupStageCorrupt.length > 0
      ? 'STAGING_INTEGRITY_FAILED'
      : cleanupModified.length > 0
        ? 'SRC_MODIFIED_DURING_MOVE'
        : cleanupAdded.length > 0
          ? 'SRC_CHANGED_DURING_MOVE'
          : (cleanupError?.code || 'SOURCE_CLEANUP_FAILED');
    const detailMsg = errCode === 'STAGING_INTEGRITY_FAILED'
      ? '提交前检测到暂存副本缺失或损坏，已从源卷隔离区完整恢复源文件夹'
      : errCode === 'SRC_MODIFIED_DURING_MOVE'
        ? `移动过程中源文件被修改（${cleanupModified.slice(0, 3).join('、')}），已安全回滚并保留原文件夹最新内容`
        : errCode === 'SRC_CHANGED_DURING_MOVE'
          ? `移动过程中源文件夹新增了文件（${cleanupAdded.slice(0, 3).join('、')}），已安全回滚并保留原文件夹全部内容`
          : `源文件夹部分文件被占用或无权限（${failedEntries.slice(0, 3).map(e => e.rel).join('、') || errCode}），已安全恢复原文件夹，未丢失文件`;
    throw new CrossVolumeMoveError(detailMsg, {
      code: errCode,
      stage: 'source-cleanup',
      partial: false,
      rolledBack: true,
      sourceIntact: true,
      hadPartialCleanup: quarantinedFiles.length > 0,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: null,
      remainingInSource,
      recoveredToSource,
      addedInSource: cleanupAdded,
      modifiedInSource: cleanupModified,
      missingInStaging: actualMissingInStaging,
      corruptedInStaging: cleanupStageCorrupt,
      failedEntries,
      cause: cleanupError,
    });
  }

  // Partial / Conflict state: PRESERVE stageDir AND srcWorkDir (if any files remain inside)!
  meta.phase = 'cleanup-partial';
  meta.quarantineDir = srcWorkHasSavedFiles ? srcWorkDir : null;
  meta.quarantinedFiles = stillInQuarantine;
  meta.onlyInStaging = actualOnlyInStaging;
  meta.recoveredToSource = recoveredToSource;
  meta.restoreFailed = restoreFailed;
  meta.conflicts = conflicts;
  meta.failedEntries = failedEntries;
  meta.updatedAt = Date.now();
  try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}

  const hasSourceSideConflict = conflicts.some(c => c.reason !== 'staging-modified-externally');
  const partialCode = hasSourceSideConflict
    ? 'SRC_MODIFIED_DURING_MOVE'
    : (actualMissingInStaging.length > 0 || cleanupStageCorrupt.length > 0)
      ? 'STAGING_INTEGRITY_FAILED'
      : 'CROSS_VOLUME_PARTIAL_MOVE';

  throw new CrossVolumeMoveError(
    `跨盘移动未全部完成或存在版本冲突：已保留源目录、隔离区与暂存目录中的可用副本，请核对后再处理（源目录：${absSrc}，暂存目录：${stageDir}）`,
    {
      code: partialCode,
      stage: 'rollback',
      partial: true,
      rolledBack: false,
      sourceIntact: allAccountedInSource,
      hadPartialCleanup: true,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: stageDir,
      quarantineDir: srcWorkHasSavedFiles ? srcWorkDir : null,
      availableInQuarantine: stillInQuarantine.map(q => ({ rel: q.rel, savedAt: q.qPath })),
      onlyInStaging: actualOnlyInStaging,
      remainingInSource,
      recoveredToSource,
      restoreFailed,
      conflicts,
      addedInSource: cleanupAdded,
      modifiedInSource: cleanupModified,
      missingInStaging: actualMissingInStaging,
      corruptedInStaging: cleanupStageCorrupt,
      failedEntries,
      cause: cleanupError,
    }
  );
}

/**
 * Unified single-file cross-volume move generator (v3 — Deferred Quarantine Disposal!)
 */
function* moveSingleFileCrossVolumeGen(src, dest, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const hooks = opts.hooks || {};
  const signal = opts.signal || null;
  const sharedBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);

  const absSrc = path.resolve(src);
  const absDest = path.resolve(dest);
  const baseName = path.basename(absDest);
  const stageDir = getStagingDirForPair(absSrc, absDest);
  const payloadDir = getPayloadDir(stageDir);
  const workDir = getWorkDir(stageDir);
  const stagedFile = path.join(payloadDir, baseName);
  const normSrc = normalizePathKey(absSrc);
  const normDest = normalizePathKey(absDest);

  if (fsImpl.existsSync(stageDir)) {
    const prior = readStageMeta(fsImpl, stageDir);
    if (!prior || prior.normSrc !== normSrc || prior.normDest !== normDest) {
      throw new CrossVolumeMoveError('目标目录存在未处理的同名暂存副本，已停止操作以防覆盖旧版', {
        code: 'STAGE_CONFLICT',
        stage: 'stage-init',
        partial: true,
        sourceIntact: false,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageDir,
      });
    }
    const priorRec = prior.originalManifest?.files?.[baseName] || prior.copiedFiles?.[baseName];
    const priorQList = Array.isArray(prior.quarantinedFiles) ? prior.quarantinedFiles : [];
    const stagedStat = safeLstat(fsImpl, stagedFile);
    if (!fsImpl.existsSync(absSrc)) {
      return yield* resumeCommitOnlyGen(fsImpl, stageDir, prior, absDest, sharedBuf, signal, opts);
    }
    const hasPriorUnique =
      (Array.isArray(prior.onlyInStaging) && prior.onlyInStaging.includes(baseName)) ||
      priorQList.some(q => q && q.qPath && fsImpl.existsSync(q.qPath));
    for (const pq of priorQList) {
      if (pq && pq.qPath && fsImpl.existsSync(pq.qPath)) {
        const qh = yield* computeFileSha256Gen(pq.qPath, fsImpl, sharedBuf, signal);
        if (pq.sha256 && qh.sha256 !== pq.sha256) {
          throw new CrossVolumeMoveError(`上次中断遗留的隔离文件「${baseName}」内容已变更，已保留两份内容请手动核对`, {
            code: 'CROSS_VOLUME_RESUME_CONFLICT',
            stage: 'stage-init',
            partial: true,
            sourceIntact: false,
            sourceDir: absSrc,
            targetDir: absDest,
            stagingDir: stageDir,
            quarantineDir: prior.quarantineDir || null,
            availableInQuarantine: [{ rel: baseName, savedAt: pq.qPath }],
            conflicts: [{ rel: baseName, reason: 'quarantine-modified-after-crash', savedAt: pq.qPath }],
          });
        }
      }
    }
    if (stagedStat && stagedStat.isFile() && hasPriorUnique) {
      const stagedHash = yield* computeFileSha256Gen(stagedFile, fsImpl, sharedBuf, signal);
      const srcHash = yield* computeFileSha256Gen(absSrc, fsImpl, sharedBuf, signal);
      if (stagedHash.sha256 !== srcHash.sha256) {
        throw new CrossVolumeMoveError(`暂存区已保留未提交的旧版副本「${baseName}」，与当前源文件不同，已保留两份内容请手动核对`, {
          code: 'CROSS_VOLUME_RESUME_CONFLICT',
          stage: 'stage-init',
          partial: true,
          sourceIntact: false,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: prior.quarantineDir || null,
          onlyInStaging: [baseName],
          remainingInSource: [baseName],
          conflicts: [{ rel: baseName, reason: 'existing-unique-staged-copy-differs', priorSha256: priorRec?.sha256 || stagedHash.sha256, currentSha256: srcHash.sha256 }],
        });
      }
    }
  }

  fsImpl.mkdirSync(payloadDir, { recursive: true });
  fsImpl.mkdirSync(workDir, { recursive: true });

  const workPart = path.join(workDir, `part.0.${makeNonce()}`);
  let copied;
  try {
    copied = yield* copyFileExclusiveAndHashGen(absSrc, workPart, fsImpl, sharedBuf, signal, bytes => {
      if (typeof opts.onProgress === 'function') opts.onProgress({ phase: 'copy', bytes, rel: baseName });
    });
    if (fsImpl.existsSync(stagedFile)) fsImpl.unlinkSync(stagedFile);
    fsImpl.renameSync(workPart, stagedFile);
  } catch (err) {
    try { if (fsImpl.existsSync(workPart)) fsImpl.unlinkSync(workPart); } catch {}
    let cleaned = false;
    try { cleaned = removeVerifiedStagingDir(fsImpl, stageDir, new Map(), new Map(), sharedBuf).removed; } catch {}
    throw new CrossVolumeMoveError(
      err?.code === 'MOVE_CANCELED' ? '跨盘移动已取消，原文件保持完整' : `跨盘复制文件失败：${err?.message || err}`,
      {
        code: err?.code || 'COPY_FAILED',
        stage: 'copy',
        partial: false,
        rolledBack: cleaned,
        sourceIntact: true,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: cleaned ? null : stageDir,
        cause: err,
      }
    );
  }

  const copiedMap = new Map([[baseName, { sha256: copied.sha256, size: copied.size }]]);
  const meta = {
    version: 2,
    kind: 'file',
    sourceDir: absSrc,
    targetDir: absDest,
    normSrc,
    normDest,
    phase: 'cleanup',
    quarantineDir: null,
    quarantinedFiles: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
    originalManifest: { dirs: [], files: { [baseName]: { sha256: copied.sha256, size: copied.size } }, symlinks: {} },
    copiedFiles: { [baseName]: { sha256: copied.sha256, size: copied.size } },
    copiedSymlinks: {},
    onlyInStaging: [],
    failedEntries: [],
  };
  try {
    writeStageMetaStrict(fsImpl, stageDir, meta);
    if (typeof opts.onStageInit === 'function') {
      opts.onStageInit({ stageDir, sourceDir: absSrc, targetDir: absDest, kind: 'file' });
    }
  } catch (jErr) {
    const cleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, new Map(), sharedBuf).removed;
    throw new CrossVolumeMoveError(jErr.message, {
      code: jErr.code || 'JOURNAL_WRITE_FAILED',
      stage: 'verify',
      partial: false,
      rolledBack: cleaned,
      sourceIntact: true,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: cleaned ? null : stageDir,
      cause: jErr,
    });
  }

  if (typeof hooks.afterPhase2Verify === 'function') {
    hooks.afterPhase2Verify({ absSrc, absDest, stageDir, stagedFile });
  }

  // Quarantine absSrc on source volume WITHOUT unlinking until commit succeeds!
  // Persist quarantine intent & path BEFORE renaming absSrc -> qPath!
  let srcWorkDir = null;
  let qPath = null;
  try {
    srcWorkDir = createExclusiveDir(fsImpl, path.dirname(absSrc), SRC_WORK_PREFIX);
    qPath = path.join(srcWorkDir, `q.0.${makeNonce()}`);
    meta.quarantineDir = srcWorkDir;
    meta.pendingQuarantine = { rel: baseName, qPath, sha256: copied.sha256 };
    meta.updatedAt = Date.now();
    writeStageMetaStrict(fsImpl, stageDir, meta);
    if (typeof hooks.beforeSourceUnlink === 'function') {
      hooks.beforeSourceUnlink({ rel: baseName, srcFull: absSrc, stageDir, stagedFile });
    }
    fsImpl.renameSync(absSrc, qPath);
    meta.pendingQuarantine = null;
  } catch (qErr) {
    meta.pendingQuarantine = null;
    cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);
    const cleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, new Map(), sharedBuf).removed;
    if (cleaned) throw qErr;
    throw new CrossVolumeMoveError(`无法隔离源文件：${qErr?.message || qErr}`, {
      code: qErr?.code || 'QUARANTINE_FAILED',
      stage: 'source-cleanup',
      partial: false,
      rolledBack: cleaned,
      sourceIntact: true,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: cleaned ? null : stageDir,
      cause: qErr,
    });
  }

  const qFiles = [{ rel: baseName, qPath, sha256: copied.sha256 }];

  // Helper to restore single file safely from qPath without overwriting any newly created absSrc (v3/v4)!
  const rollbackSingle = (errCode, errMsg, extra = {}) => {
    const conflicts = [...(extra.conflicts || [])];
    let restored = false;
    if (!safeLstat(fsImpl, absSrc)) {
      try {
        fsImpl.renameSync(qPath, absSrc);
        restored = true;
      } catch (rErr) {
        conflicts.push({ rel: baseName, reason: 'quarantine-restore-failed', savedAt: qPath, error: rErr?.code });
      }
    } else {
      conflicts.push({ rel: baseName, reason: 'source-recreated-during-quarantine', savedAt: qPath, stagedAt: fsImpl.existsSync(stagedFile) ? stagedFile : null });
    }
    const qStillHasFile = fsImpl.existsSync(qPath);
    if (!qStillHasFile) cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);
    let stageCleaned = false;
    if (restored && !qStillHasFile && conflicts.length === 0) {
      stageCleaned = removeVerifiedStagingDir(fsImpl, stageDir, copiedMap, new Map(), sharedBuf).removed;
    }
    const stagedExists = safeLstat(fsImpl, stagedFile)?.isFile();
    if (!stageCleaned) {
      meta.phase = 'cleanup-partial';
      meta.quarantineDir = qStillHasFile ? srcWorkDir : null;
      meta.quarantinedFiles = qStillHasFile ? qFiles : [];
      meta.onlyInStaging = (!restored && !qStillHasFile && stagedExists) ? [baseName] : [];
      meta.conflicts = conflicts;
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
    }
    throw new CrossVolumeMoveError(errMsg, {
      code: errCode,
      stage: extra.stage || 'source-cleanup',
      partial: !stageCleaned,
      rolledBack: restored && stageCleaned && conflicts.length === 0,
      sourceIntact: restored && conflicts.length === 0,
      hadPartialCleanup: true,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: stageCleaned ? null : stageDir,
      quarantineDir: qStillHasFile ? srcWorkDir : null,
      availableInQuarantine: qStillHasFile ? [{ rel: baseName, savedAt: qPath }] : [],
      onlyInStaging: (!restored && !qStillHasFile && stagedExists) ? [baseName] : [],
      conflicts,
      missingInStaging: extra.missingInStaging || [],
      corruptedInStaging: extra.corruptedInStaging || [],
      modifiedInSource: extra.modifiedInSource || [],
      addedInSource: extra.addedInSource || [],
      cause: extra.cause,
    });
  };

  // Item 3: STRICTLY persist quarantine location immediately — NEVER swallow journal EACCES!
  meta.quarantineDir = srcWorkDir;
  meta.quarantinedFiles = qFiles;
  meta.onlyInStaging = [baseName];
  meta.updatedAt = Date.now();
  try {
    writeStageMetaStrict(fsImpl, stageDir, meta);
  } catch (jErr) {
    rollbackSingle('JOURNAL_WRITE_FAILED', `写入隔离恢复日志失败，已中止提交并尝试归位源文件：${jErr?.message || jErr}`, { stage: 'verify', cause: jErr });
  }

  // Item 3: Wrap ALL post-quarantine reads & checks in try/catch so EIO enters rollbackSingle!
  try {
    const qHash1 = yield* computeFileSha256Gen(qPath, fsImpl, sharedBuf, null);
    if (qHash1.sha256 !== copied.sha256) {
      rollbackSingle('SRC_MODIFIED_DURING_MOVE', '复制期间原文件内容已变化，已中止移动并保留最新原文件', { modifiedInSource: [baseName] });
    }
    if (safeLstat(fsImpl, absSrc)) {
      rollbackSingle('SRC_MODIFIED_DURING_MOVE', '清理期间源路径出现新建同名文件，已同时保留新旧两版', { addedInSource: [baseName] });
    }
    const stgStat = safeLstat(fsImpl, stagedFile);
    if (!stgStat || !stgStat.isFile()) {
      rollbackSingle('STAGING_INTEGRITY_FAILED', '提交前检测到暂存副本缺失，已恢复原文件', { missingInStaging: [baseName] });
    }
    const stgHash = yield* computeFileSha256Gen(stagedFile, fsImpl, sharedBuf, null);
    if (stgHash.sha256 !== copied.sha256) {
      rollbackSingle('STAGING_INTEGRITY_FAILED', '提交前检测到暂存副本被改写，已恢复原文件', { corruptedInStaging: [{ rel: baseName, expectedSha256: copied.sha256, actualSha256: stgHash.sha256 }] });
    }
    const qHash2 = yield* computeFileSha256Gen(qPath, fsImpl, sharedBuf, null);
    if (qHash2.sha256 !== copied.sha256) {
      rollbackSingle('SRC_MODIFIED_DURING_MOVE', '隔离区原文件在提交前被修改，已中止提交并保住新版', { modifiedInSource: [baseName] });
    }
  } catch (readErr) {
    if (readErr instanceof CrossVolumeMoveError) throw readErr;
    rollbackSingle(readErr?.code || 'QUARANTINE_READ_FAILED', `校验隔离件或暂存副本时发生读取异常（${readErr?.code || 'ERR'}），已安全处理并保留可用副本`, { stage: 'source-cleanup', cause: readErr });
  }

  meta.phase = 'committing';
  meta.commitId = meta.commitId || makeNonce();
  meta.commitTargetIdentity = captureFileIdentity(fsImpl, stagedFile);
  meta.quarantineDir = srcWorkDir;
  meta.quarantinedFiles = qFiles;
  meta.onlyInStaging = [baseName];
  meta.updatedAt = Date.now();
  try {
    writeStageMetaStrict(fsImpl, stageDir, meta);
  } catch (jErr) {
    rollbackSingle('JOURNAL_WRITE_FAILED', `提交前更新恢复日志失败，已中止提交并归位源文件：${jErr?.message || jErr}`, { stage: 'commit', cause: jErr });
  }

  try {
    try {
      atomicRenameNoOverwriteSync(fsImpl, stagedFile, absDest, opts);
    } catch (renErr) {
      if (renErr && renErr.code === 'EEXIST') {
        meta.phase = 'commit-failed';
        meta.updatedAt = Date.now();
        try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
        throw new CrossVolumeMoveError(`目标路径已存在其他文件，已保留双方与隔离副本供核对：${absDest}`, {
          code: 'CROSS_VOLUME_RESUME_CONFLICT',
          stage: 'commit',
          partial: true,
          rolledBack: false,
          sourceIntact: false,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: srcWorkDir,
          availableInQuarantine: [{ rel: baseName, savedAt: qPath }],
          conflicts: [{ rel: baseName, reason: 'target-already-exists' }],
          cause: renErr,
        });
      }
      throw renErr;
    }
    // Item 1: Post-commit target verification BEFORE disposing quarantine or removing stageDir!
    let postOk = false;
    let postActualSha = null;
    try {
      const dstSt = safeLstat(fsImpl, absDest);
      if (dstSt && dstSt.isFile()) {
        const dh = yield* computeFileSha256Gen(absDest, fsImpl, sharedBuf, null);
        postActualSha = dh.sha256;
        postOk = dh.sha256 === copied.sha256;
      }
    } catch {}
    if (!postOk) {
      meta.phase = 'post-commit-mismatch';
      meta.corruptedInTarget = [{ rel: baseName, expectedSha256: copied.sha256, actualSha256: postActualSha }];
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      throw new CrossVolumeMoveError('目标文件提交后校验发现缺失或内容被改写，已完整保留源卷隔离原件与日志供恢复', {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'post-commit-verify',
        partial: true,
        rolledBack: false,
        sourceIntact: false,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageDir,
        quarantineDir: srcWorkDir,
        availableInQuarantine: [{ rel: baseName, savedAt: qPath }],
        corruptedInTarget: meta.corruptedInTarget,
        corruptedInStaging: meta.corruptedInTarget,
      });
    }

    // Item 2: Exclusive quarantine disposal AFTER post-commit target verification with target protection!
    const disp = yield* disposeQuarantinedAfterCommitGen(fsImpl, srcWorkDir, qFiles, sharedBuf, { ...opts, targetRoot: absDest, targetKind: 'file' });
    if ((disp.targetFailures && disp.targetFailures.length > 0) || disp.preservedConflicts.length > 0 || disp.lockedEntries.length > 0) {
      const hasTargetFail = !!(disp.targetFailures && disp.targetFailures.length > 0);
      meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
      meta.quarantineDir = srcWorkDir;
      meta.quarantinedFiles = disp.remainingQFiles;
      meta.onlyInStaging = [];
      meta.conflicts = disp.preservedConflicts;
      meta.failedEntries = disp.lockedEntries;
      if (hasTargetFail) meta.corruptedInTarget = disp.targetFailures;
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      const hasMut = disp.preservedConflicts.length > 0;
      throw new CrossVolumeMoveError(
        hasTargetFail
          ? '清理源隔离件前核对或保护最终目标失败，已保留源隔离区原件供恢复'
          : (hasMut
            ? '目标文件已提交并核验完整，但源隔离区检测到并发写入的新版本，已保留于隔离目录供核对'
            : '目标文件已提交并核验完整，但源隔离件被占用或无权限清理，已保留于隔离目录供稍后重试'),
        {
          code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
          stage: hasTargetFail ? 'post-commit-verify' : 'commit',
          partial: true,
          rolledBack: false,
          sourceIntact: false,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: stageDir,
          quarantineDir: srcWorkDir,
          availableInQuarantine: disp.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
          conflicts: disp.preservedConflicts,
          lockedEntries: disp.lockedEntries,
          failedEntries: disp.lockedEntries,
          corruptedInTarget: disp.targetFailures || [],
        }
      );
    }
    cleanupEmptyDirIfEmpty(fsImpl, payloadDir);
    cleanupEmptyStageWrapper(fsImpl, stageDir);
    return absDest;
  } catch (commitErr) {
    if (commitErr instanceof CrossVolumeMoveError) throw commitErr;
    meta.failedEntries = [{ rel: baseName, code: commitErr?.code || 'COMMIT_RENAME_FAILED', message: commitErr?.message || String(commitErr) }];
    meta.updatedAt = Date.now();
    try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
    throw new CrossVolumeMoveError(`文件已安全暂存，但重命名到目标路径失败，已保留暂存与隔离副本供恢复：${stageDir}`, {
      code: 'CROSS_VOLUME_PARTIAL_MOVE',
      stage: 'commit',
      partial: true,
      rolledBack: false,
      sourceIntact: false,
      sourceDir: absSrc,
      targetDir: absDest,
      stagingDir: stageDir,
      quarantineDir: srcWorkDir,
      availableInQuarantine: [{ rel: baseName, savedAt: qPath }],
      onlyInStaging: [baseName],
      failedEntries: meta.failedEntries,
      cause: commitErr,
    });
  }
}

function moveSingleSymlinkCrossVolumeSync(src, dest, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const absSrc = path.resolve(src);
  const absDest = path.resolve(dest);
  const linkTarget = fsImpl.readlinkSync(absSrc);
  const isDirTarget = detectSymlinkIsDir(fsImpl, absSrc, linkTarget);
  fsImpl.mkdirSync(path.dirname(absDest), { recursive: true });
  createSymlinkSafe(fsImpl, linkTarget, absDest, isDirTarget);
  try {
    removeSymlinkSafe(fsImpl, absSrc);
  } catch (err) {
    if (safeLstat(fsImpl, absSrc)) {
      try { removeSymlinkSafe(fsImpl, absDest); } catch {}
    }
    throw err;
  }
  return absDest;
}

function copyRecursiveSafeSync(src, dest, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const sharedBuf = opts._sharedBuf || Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const st = fsImpl.lstatSync(src);
  if (st.isSymbolicLink()) {
    const linkTarget = fsImpl.readlinkSync(src);
    const isDirTarget = detectSymlinkIsDir(fsImpl, src, linkTarget);
    fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
    createSymlinkSafe(fsImpl, linkTarget, dest, isDirTarget);
    return dest;
  }
  if (st.isDirectory()) {
    fsImpl.mkdirSync(dest, { recursive: true });
    for (const entry of fsImpl.readdirSync(src)) {
      copyRecursiveSafeSync(path.join(src, entry), path.join(dest, entry), { ...opts, _sharedBuf: sharedBuf });
    }
    return dest;
  }
  fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
  const part = path.join(path.dirname(dest), `.tuckin-copy-part-${makeNonce()}`);
  try {
    copyFileExclusiveAndHashSync(src, part, fsImpl, sharedBuf);
    fsImpl.renameSync(part, dest);
  } catch (err) {
    try { if (fsImpl.existsSync(part)) fsImpl.unlinkSync(part); } catch {}
    throw err;
  }
  return dest;
}

function safeCopySync(src, dest, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
  return copyRecursiveSafeSync(src, dest, opts);
}

/**
 * Non-destructive in-place shortcut replacement (Item D!):
 * Records BOTH newStagingPath AND oldBackupPath if commit AND old-restore both fail!
 */
function safeReplaceFileSync(src, dest, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  if (isSamePath(src, dest)) return dest;
  const absSrc = path.resolve(src);
  const absDest = path.resolve(dest);
  const destDir = path.dirname(absDest);
  fsImpl.mkdirSync(destDir, { recursive: true });

  const ext = path.extname(absDest).toLowerCase();
  const isExplicitShortcut = ext === '.lnk' || ext === '.url';
  if (!isExplicitShortcut && !opts.allowOverwriteNonShortcut) {
    return safeMoveSync(absSrc, absDest, opts);
  }

  try {
    fsImpl.renameSync(absSrc, absDest);
    return absDest;
  } catch (err) {
    if (!err || err.code !== 'EXDEV') {
      throw err;
    }

    const sharedBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    const stageDir = getStagingDirForPair(absSrc, absDest);
    const tmpNew = path.join(destDir, `.tuckin-replace-new-${makeNonce()}`);
    const tmpOld = path.join(destDir, `.tuckin-replace-old-${makeNonce()}`);
    const baseName = path.basename(absDest);
    const normSrc = normalizePathKey(absSrc);
    const normDest = normalizePathKey(absDest);

    let copied;
    try {
      copied = copyFileExclusiveAndHashSync(absSrc, tmpNew, fsImpl, sharedBuf);
    } catch (copyErr) {
      try { if (fsImpl.existsSync(tmpNew)) fsImpl.unlinkSync(tmpNew); } catch {}
      throw copyErr;
    }

    let expectedOldSha256 = null;
    if (fsImpl.existsSync(absDest)) {
      try {
        expectedOldSha256 = computeFileSha256Sync(absDest, fsImpl, sharedBuf).sha256;
      } catch (oldReadErr) {
        try { if (fsImpl.existsSync(tmpNew)) fsImpl.unlinkSync(tmpNew); } catch {}
        throw new CrossVolumeMoveError(`读取目标旧快捷方式失败（${oldReadErr?.code || 'ERR'}），已中止替换并保留原件`, {
          code: oldReadErr?.code || 'OLD_SHORTCUT_READ_FAILED',
          stage: 'verify',
          partial: false,
          rolledBack: true,
          sourceIntact: true,
          sourceDir: absSrc,
          targetDir: absDest,
          oldRestored: true,
          oldBackupPreserved: true,
          cause: oldReadErr,
        });
      }
    }

    // Persist intent & paths to stage journal + storage BEFORE quarantining absSrc or moving absDest!
    let srcWorkDir = null;
    let qSrc = null;
    const sourceIdentity = captureFileIdentity(fsImpl, absSrc);
    const meta = {
      version: 2,
      kind: 'shortcut-replace',
      sourceDir: absSrc,
      targetDir: absDest,
      normSrc,
      normDest,
      phase: 'quarantine-init',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      newStagingPath: tmpNew,
      oldBackupPath: null,
      quarantineDir: null,
      quarantinedFiles: [],
      expectedOldSha256,
      expectedNewSha256: copied.sha256,
      sourceIdentity,
    };

    try {
      fsImpl.mkdirSync(stageDir, { recursive: true });
      srcWorkDir = createExclusiveDir(fsImpl, path.dirname(absSrc), SRC_WORK_PREFIX);
      qSrc = path.join(srcWorkDir, `q.replace.${makeNonce()}`);
      meta.quarantineDir = srcWorkDir;
      meta.pendingQuarantine = { rel: baseName, qPath: qSrc, sha256: copied.sha256 };
      writeStageMetaStrict(fsImpl, stageDir, meta);
      if (typeof opts.onStageInit === 'function') {
        opts.onStageInit({
          stageDir,
          sourceDir: absSrc,
          targetDir: absDest,
          kind: 'shortcut-replace',
          newStagingPath: tmpNew,
          oldBackupPath: tmpOld,
          quarantineDir: srcWorkDir,
          expectedOldSha256,
          expectedNewSha256: copied.sha256,
          sourceIdentity,
        });
      }
      fsImpl.renameSync(absSrc, qSrc);
      meta.pendingQuarantine = null;
      meta.quarantinedFiles = [{ rel: baseName, qPath: qSrc, sha256: copied.sha256 }];
      meta.phase = 'quarantined';
      meta.updatedAt = Date.now();
      writeStageMetaStrict(fsImpl, stageDir, meta);
    } catch (qErr) {
      meta.pendingQuarantine = null;
      const qMoved = !!(qSrc && fsImpl.existsSync(qSrc));
      let srcRestored = false;
      if (qMoved && !safeLstat(fsImpl, absSrc)) {
        try { fsImpl.renameSync(qSrc, absSrc); srcRestored = true; } catch {}
      }
      const qStillExists = !!(qSrc && fsImpl.existsSync(qSrc));
      if (!qStillExists) cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);
      // Only remove tmpNew if source is confirmed intact at absSrc; otherwise preserve tmpNew!
      if (!qMoved || srcRestored) {
        try { if (fsImpl.existsSync(tmpNew)) fsImpl.unlinkSync(tmpNew); } catch {}
        cleanupEmptyStageWrapper(fsImpl, stageDir);
        throw qErr;
      }
      meta.phase = 'quarantine-failed';
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      throw new CrossVolumeMoveError(`隔离源快捷方式或写入日志失败（${qErr?.code || 'ERR'}），已保留暂存与隔离副本供核对`, {
        code: qErr?.code || 'QUARANTINE_FAILED',
        stage: 'source-cleanup',
        partial: true,
        rolledBack: false,
        sourceIntact: false,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageDir,
        newStagingPath: fsImpl.existsSync(tmpNew) ? tmpNew : null,
        quarantineDir: qStillExists ? srcWorkDir : null,
        expectedOldSha256,
        expectedNewSha256: copied.sha256,
        cause: qErr,
      });
    }

    // Verify BOTH qSrc and tmpNew before touching absDest!
    try {
      const qHash = computeFileSha256Sync(qSrc, fsImpl, sharedBuf);
      if (qHash.sha256 !== copied.sha256) {
        let srcRestored = false;
        if (!safeLstat(fsImpl, absSrc)) {
          try { fsImpl.renameSync(qSrc, absSrc); srcRestored = true; } catch {}
        }
        const qStillExists = fsImpl.existsSync(qSrc);
        if (!qStillExists) cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);
        if (srcRestored && !qStillExists) {
          try { if (fsImpl.existsSync(tmpNew)) fsImpl.unlinkSync(tmpNew); } catch {}
          cleanupEmptyStageWrapper(fsImpl, stageDir);
        }
        throw new CrossVolumeMoveError('替换快捷方式期间源文件已变化，已保留最新原件', {
          code: 'SRC_MODIFIED_DURING_MOVE',
          stage: 'source-cleanup',
          partial: !srcRestored,
          rolledBack: srcRestored && !qStillExists,
          sourceIntact: srcRestored,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: (srcRestored && !qStillExists) ? null : stageDir,
          newStagingPath: fsImpl.existsSync(tmpNew) ? tmpNew : null,
          quarantineDir: qStillExists ? srcWorkDir : null,
          expectedOldSha256,
          expectedNewSha256: copied.sha256,
          oldRestored: true,
          oldBackupPreserved: true,
        });
      }
      const stgHash = computeFileSha256Sync(tmpNew, fsImpl, sharedBuf);
      if (stgHash.sha256 !== copied.sha256) {
        let srcRestored = false;
        if (!safeLstat(fsImpl, absSrc)) {
          try { fsImpl.renameSync(qSrc, absSrc); srcRestored = true; } catch {}
        }
        const qStillExists = fsImpl.existsSync(qSrc);
        if (!qStillExists) cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);
        throw new CrossVolumeMoveError('新版快捷方式暂存文件校验不一致，已中止替换并保留原件', {
          code: 'STAGING_INTEGRITY_FAILED',
          stage: 'verify',
          partial: !srcRestored,
          rolledBack: srcRestored && !qStillExists,
          sourceIntact: srcRestored,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: stageDir,
          newStagingPath: fsImpl.existsSync(tmpNew) ? tmpNew : null,
          quarantineDir: qStillExists ? srcWorkDir : null,
          expectedOldSha256,
          expectedNewSha256: copied.sha256,
          corruptedInStaging: [{ rel: baseName, expectedSha256: copied.sha256, actualSha256: stgHash.sha256 }],
          oldRestored: true,
          oldBackupPreserved: true,
        });
      }
    } catch (verifyErr) {
      if (verifyErr instanceof CrossVolumeMoveError) throw verifyErr;
      let srcRestored = false;
      if (qSrc && fsImpl.existsSync(qSrc) && !safeLstat(fsImpl, absSrc)) {
        try { fsImpl.renameSync(qSrc, absSrc); srcRestored = true; } catch {}
      }
      const qStillExists = !!(qSrc && fsImpl.existsSync(qSrc));
      if (!qStillExists) cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);
      throw new CrossVolumeMoveError(`核验快捷方式隔离件或暂存件失败（${verifyErr?.code || 'ERR'}），已保留新旧副本供核对`, {
        code: verifyErr?.code || 'VERIFY_FAILED',
        stage: 'verify',
        partial: true,
        rolledBack: false,
        sourceIntact: srcRestored,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageDir,
        newStagingPath: fsImpl.existsSync(tmpNew) ? tmpNew : null,
        quarantineDir: qStillExists ? srcWorkDir : null,
        expectedOldSha256,
        expectedNewSha256: copied.sha256,
        cause: verifyErr,
      });
    }

    let movedOld = false;
    const stagedIdentity = captureFileIdentity(fsImpl, tmpNew);
    try {
      if (fsImpl.existsSync(absDest)) {
        const liveOld = computeFileSha256Sync(absDest, fsImpl, sharedBuf);
        if (expectedOldSha256 && liveOld.sha256 !== expectedOldSha256) {
          expectedOldSha256 = liveOld.sha256;
          meta.expectedOldSha256 = expectedOldSha256;
        }
        meta.oldBackupPath = tmpOld;
        meta.phase = 'swapping';
        meta.updatedAt = Date.now();
        writeStageMetaStrict(fsImpl, stageDir, meta);
        fsImpl.renameSync(absDest, tmpOld);
        movedOld = true;
      } else {
        meta.phase = 'swapping';
        meta.updatedAt = Date.now();
        writeStageMetaStrict(fsImpl, stageDir, meta);
      }
      // Protected handle verify + atomic no-overwrite commit so a tampered staging file or third-party race NEVER occupies absDest!
      verifyAndAtomicRenameNoOverwriteSync(fsImpl, tmpNew, absDest, copied.sha256, sharedBuf, opts);
    } catch (swapErr) {
      let oldRestoreErr = null;
      if (movedOld && fsImpl.existsSync(tmpOld) && !fsImpl.existsSync(absDest)) {
        try {
          atomicRenameNoOverwriteSync(fsImpl, tmpOld, absDest, opts);
          movedOld = false;
        } catch (orErr) {
          oldRestoreErr = orErr;
        }
      }
      let srcRestored = false;
      if (qSrc && fsImpl.existsSync(qSrc) && !safeLstat(fsImpl, absSrc)) {
        try { fsImpl.renameSync(qSrc, absSrc); srcRestored = true; } catch {}
      }
      const qStillExists = !!(qSrc && fsImpl.existsSync(qSrc));
      if (!qStillExists) cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);

      const oldStillAtDest = !movedOld && fsImpl.existsSync(absDest);
      const oldBackupPath = movedOld && fsImpl.existsSync(tmpOld) ? tmpOld : null;
      const newStagingPath = fsImpl.existsSync(tmpNew) ? tmpNew : null;
      const oldRestoreFailed = !!(movedOld && oldBackupPath && !oldStillAtDest);

      meta.phase = 'commit-failed';
      meta.oldBackupPath = oldBackupPath;
      meta.newStagingPath = newStagingPath;
      meta.quarantineDir = qStillExists ? srcWorkDir : null;
      meta.quarantinedFiles = qStillExists ? [{ rel: baseName, qPath: qSrc, sha256: copied.sha256 }] : [];
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}

      const msg = oldRestoreFailed
        ? `快捷方式原位更新及旧版归位均失败（${swapErr?.code || 'ERR'} / ${oldRestoreErr?.code || 'ERR'}），旧版保留于：${oldBackupPath}，新版保留于：${newStagingPath}`
        : `快捷方式原位更新提交失败（${swapErr?.code || 'ERR'}），旧快捷方式已归位，新版暂存于：${newStagingPath}`;

      throw new CrossVolumeMoveError(msg, {
        code: 'SHORTCUT_REPLACE_COMMIT_FAILED',
        stage: 'commit',
        partial: true,
        rolledBack: false,
        sourceIntact: srcRestored,
        sourceDir: absSrc,
        targetDir: absDest,
        stagingDir: stageDir,
        newStagingPath,
        oldBackupPath,
        expectedOldSha256,
        expectedNewSha256: copied.sha256,
        oldRestored: oldStillAtDest,
        oldRestoreFailed,
        oldBackupPreserved: oldStillAtDest || !!oldBackupPath,
        quarantineDir: qStillExists ? srcWorkDir : null,
        onlyInStaging: srcRestored ? [] : [baseName],
        cause: swapErr,
      });
    }

    // Post-commit verification of absDest BEFORE disposing quarantine or old backup!
    let postOk = false;
    let postActualSha = null;
    try {
      const dstSt = safeLstat(fsImpl, absDest);
      if (dstSt && dstSt.isFile()) {
        const dh = computeFileSha256Sync(absDest, fsImpl, sharedBuf);
        postActualSha = dh.sha256;
        postOk = dh.sha256 === copied.sha256;
      }
    } catch {}
    if (!postOk) {
      let corruptedEvidencePath = null;
      let oldRestored = false;
      let srcRestored = false;
      const identityConfirmed = matchesFileIdentity(fsImpl, absDest, stagedIdentity, normDest);
      if (identityConfirmed) {
        const evPath = path.join(stageDir, `corrupted-commit-${makeNonce()}`);
        try {
          atomicRenameNoOverwriteSync(fsImpl, absDest, evPath, opts);
          corruptedEvidencePath = evPath;
        } catch {}
        if (corruptedEvidencePath && movedOld && fsImpl.existsSync(tmpOld) && !safeLstat(fsImpl, absDest)) {
          try {
            let oldValid = !isValidSha256Hex(expectedOldSha256);
            if (isValidSha256Hex(expectedOldSha256)) {
              oldValid = computeFileSha256Sync(tmpOld, fsImpl, sharedBuf).sha256 === expectedOldSha256;
            }
            if (oldValid) {
              atomicRenameNoOverwriteSync(fsImpl, tmpOld, absDest, opts);
              if (!isValidSha256Hex(expectedOldSha256) || computeFileSha256Sync(absDest, fsImpl, sharedBuf).sha256 === expectedOldSha256) {
                oldRestored = true;
                movedOld = false;
              }
            }
          } catch {}
        }
        if (corruptedEvidencePath && qSrc && fsImpl.existsSync(qSrc) && !safeLstat(fsImpl, absSrc)) {
          try {
            fsImpl.renameSync(qSrc, absSrc);
            srcRestored = true;
          } catch {}
        }
      }
      const qStillExists = !!(qSrc && fsImpl.existsSync(qSrc));
      if (!qStillExists) cleanupEmptyDirIfEmpty(fsImpl, srcWorkDir);
      meta.phase = 'post-commit-mismatch';
      meta.oldBackupPath = movedOld && fsImpl.existsSync(tmpOld) ? tmpOld : null;
      meta.corruptedEvidencePath = corruptedEvidencePath;
      meta.corruptedInTarget = [{ rel: baseName, expectedSha256: copied.sha256, actualSha256: postActualSha }];
      meta.quarantineDir = qStillExists ? srcWorkDir : null;
      meta.quarantinedFiles = qStillExists ? [{ rel: baseName, qPath: qSrc, sha256: copied.sha256 }] : [];
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      throw new CrossVolumeMoveError(
        oldRestored
          ? '快捷方式提交后核验不一致，已安全撤离损坏件并归位旧版快捷方式，损坏证据已保留供核对'
          : '快捷方式提交后核验不一致，已保留旧版备份、损坏证据与源隔离件供恢复',
        {
          code: 'STAGING_INTEGRITY_FAILED',
          stage: 'post-commit-verify',
          partial: true,
          rolledBack: false,
          sourceIntact: srcRestored,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: stageDir,
          oldBackupPath: meta.oldBackupPath,
          oldRestored,
          oldBackupPreserved: oldRestored || !!meta.oldBackupPath,
          corruptedEvidencePath,
          expectedOldSha256,
          expectedNewSha256: copied.sha256,
          quarantineDir: qStillExists ? srcWorkDir : null,
          availableInQuarantine: qStillExists ? [{ rel: baseName, savedAt: qSrc }] : [],
          corruptedInTarget: meta.corruptedInTarget,
        }
      );
    }

    // Target-locked exclusive disposal of qSrc (with ADS check on same handle)
    const dispGen = disposeQuarantinedAfterCommitGen(
      fsImpl,
      srcWorkDir,
      [{ rel: baseName, qPath: qSrc, sha256: copied.sha256 }],
      sharedBuf,
      { ...opts, isAsync: false, targetRoot: absDest, targetKind: 'file' }
    );
    let dispRes;
    while (true) {
      const step = dispGen.next();
      if (step.done) { dispRes = step.value; break; }
    }
    if ((dispRes.targetFailures && dispRes.targetFailures.length > 0) || dispRes.preservedConflicts.length > 0 || dispRes.lockedEntries.length > 0) {
      const hasTargetFail = !!(dispRes.targetFailures && dispRes.targetFailures.length > 0);
      meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
      meta.quarantinedFiles = dispRes.remainingQFiles;
      meta.oldBackupPath = movedOld && fsImpl.existsSync(tmpOld) ? tmpOld : null;
      meta.conflicts = dispRes.preservedConflicts;
      meta.failedEntries = dispRes.lockedEntries;
      meta.updatedAt = Date.now();
      try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
      const hasMut = dispRes.preservedConflicts.length > 0;
      throw new CrossVolumeMoveError(
        hasTargetFail
          ? '快捷方式清理源隔离件前保护目标失败，已保留源隔离件与旧版备份'
          : (hasMut ? '快捷方式已更新，但源隔离件存在变更或附加流，已保留供核对' : '快捷方式已更新，但源隔离件被占用，已保留供稍后重试'),
        {
          code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
          stage: hasTargetFail ? 'post-commit-verify' : 'commit',
          partial: true,
          rolledBack: false,
          sourceIntact: false,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: stageDir,
          oldBackupPath: meta.oldBackupPath,
          expectedOldSha256,
          expectedNewSha256: copied.sha256,
          quarantineDir: srcWorkDir,
          availableInQuarantine: dispRes.remainingQFiles.map(q => ({ rel: q.rel, savedAt: q.qPath })),
          conflicts: dispRes.preservedConflicts,
          lockedEntries: dispRes.lockedEntries,
          corruptedInTarget: dispRes.targetFailures || [],
        }
      );
    }

    if (movedOld && fsImpl.existsSync(tmpOld)) {
      if (!isValidSha256Hex(expectedOldSha256)) {
        meta.phase = 'quarantine-pending';
        meta.oldBackupPath = tmpOld;
        meta.conflicts = [{ rel: path.basename(tmpOld), reason: 'old-backup-digest-unverified', savedAt: tmpOld }];
        meta.updatedAt = Date.now();
        try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
        throw new CrossVolumeMoveError('快捷方式已更新，但缺少可信的旧版备份预期摘要，已保守保留旧版备份', {
          code: 'SRC_MODIFIED_DURING_MOVE',
          stage: 'commit',
          partial: true,
          committed: true,
          rolledBack: false,
          sourceIntact: false,
          sourceDir: absSrc,
          targetDir: absDest,
          stagingDir: stageDir,
          oldBackupPath: tmpOld,
          oldBackupPreserved: true,
          expectedOldSha256,
          expectedNewSha256: copied.sha256,
          conflicts: meta.conflicts,
        });
      }
      const oldDispGen = disposeQuarantinedAfterCommitGen(
        fsImpl,
        path.dirname(tmpOld),
        [{ rel: path.basename(tmpOld), qPath: tmpOld, sha256: expectedOldSha256, targetSha256: copied.sha256 }],
        sharedBuf,
        { ...opts, isAsync: false, targetRoot: absDest, targetKind: 'file', cleanupQuarantineDir: false }
      );
      let oldDispRes;
      while (true) {
        const step = oldDispGen.next();
        if (step.done) { oldDispRes = step.value; break; }
      }
      if ((oldDispRes.targetFailures && oldDispRes.targetFailures.length > 0) || oldDispRes.preservedConflicts.length > 0 || oldDispRes.lockedEntries.length > 0 || fsImpl.existsSync(tmpOld)) {
        const hasTargetFail = !!(oldDispRes.targetFailures && oldDispRes.targetFailures.length > 0);
        const hasMut = oldDispRes.preservedConflicts.length > 0;
        meta.phase = hasTargetFail ? 'post-commit-mismatch' : 'quarantine-pending';
        meta.oldBackupPath = fsImpl.existsSync(tmpOld) ? tmpOld : null;
        meta.conflicts = oldDispRes.preservedConflicts;
        meta.failedEntries = oldDispRes.lockedEntries;
        meta.updatedAt = Date.now();
        try { writeStageMetaStrict(fsImpl, stageDir, meta); } catch {}
        throw new CrossVolumeMoveError(
          hasTargetFail
            ? '清理旧版快捷方式备份前保护目标失败，已保留旧版备份供核对'
            : (hasMut ? '快捷方式已更新，但旧版备份存在变更或附加流，已保留供核对' : '快捷方式已更新，但旧版备份被占用或无法安全清理，已保留供核对'),
          {
            code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasMut ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
            stage: hasTargetFail ? 'post-commit-verify' : 'commit',
            partial: true,
            committed: true,
            rolledBack: false,
            sourceIntact: false,
            sourceDir: absSrc,
            targetDir: absDest,
            stagingDir: stageDir,
            oldBackupPath: meta.oldBackupPath,
            oldBackupPreserved: !!meta.oldBackupPath,
            expectedOldSha256,
            expectedNewSha256: copied.sha256,
            conflicts: oldDispRes.preservedConflicts,
            lockedEntries: oldDispRes.lockedEntries,
            corruptedInTarget: oldDispRes.targetFailures || [],
          }
        );
      }
    }
    cleanupEmptyStageWrapper(fsImpl, stageDir);
    return absDest;
  }
}

/**
 * Recover a failed shortcut replacement:
 * - Strictly REQUIRES valid expectedNewSha256 / expectedOldSha256 (missing/invalid digest is REJECTED).
 * - Uses atomicRenameNoOverwriteSync so third-party files are NEVER overwritten.
 * - Re-verifies final absDest SHA-256 AFTER rename BEFORE cleaning up the other backup.
 */
function recoverShortcutReplaceSync(details, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const mode = opts.mode || 'commit-new';
  const absDest = path.resolve(details.targetDir);
  const absSrc = details.sourceDir ? path.resolve(details.sourceDir) : null;
  const newPath = details.newStagingPath || details.stagingDir || null;
  const oldPath = details.oldBackupPath || null;
  const expectedOldSha = details.expectedOldSha256 || null;
  const expectedNewSha = details.expectedNewSha256 || null;
  const sharedBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);

  if (fsImpl.existsSync(absDest)) {
    throw new CrossVolumeMoveError(`目标路径已存在其他文件，无法直接恢复快捷方式：${absDest}`, {
      code: 'CROSS_VOLUME_RESUME_CONFLICT',
      stage: 'commit',
      partial: true,
      sourceIntact: false,
      sourceDir: absSrc,
      targetDir: absDest,
      newStagingPath: newPath,
      oldBackupPath: oldPath,
      expectedOldSha256: expectedOldSha,
      expectedNewSha256: expectedNewSha,
      conflicts: [{ rel: path.basename(absDest), reason: 'target-occupied-before-shortcut-recovery' }],
    });
  }

  if (mode === 'restore-old') {
    if (!isValidSha256Hex(expectedOldSha)) {
      throw new CrossVolumeMoveError('缺少可信合法的旧版快捷方式预期摘要，已拒绝自动恢复并保留现场供手动核对', {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'verify',
        partial: true,
        sourceIntact: false,
        targetDir: absDest,
        oldBackupPath: oldPath,
        newStagingPath: newPath,
        expectedOldSha256: expectedOldSha,
        expectedNewSha256: expectedNewSha,
        unverified: true,
      });
    }
    if (!oldPath || !fsImpl.existsSync(oldPath)) {
      throw new CrossVolumeMoveError('未找到旧版快捷方式备份文件', {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'commit',
        partial: true,
        sourceIntact: false,
        targetDir: absDest,
        oldBackupPath: oldPath,
        newStagingPath: newPath,
        expectedOldSha256: expectedOldSha,
        expectedNewSha256: expectedNewSha,
      });
    }
    const oldHash = computeFileSha256Sync(oldPath, fsImpl, sharedBuf);
    if (oldHash.sha256 !== expectedOldSha) {
      throw new CrossVolumeMoveError('旧版快捷方式备份摘要校验未通过，已停止归位并保留两份文件供核对', {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'verify',
        partial: true,
        sourceIntact: false,
        targetDir: absDest,
        oldBackupPath: oldPath,
        newStagingPath: newPath,
        expectedOldSha256: expectedOldSha,
        expectedNewSha256: expectedNewSha,
        corruptedInStaging: [{ rel: path.basename(oldPath), expectedSha256: expectedOldSha, actualSha256: oldHash.sha256 }],
      });
    }
    const oldIdentity = captureFileIdentity(fsImpl, oldPath);
    verifyAndAtomicRenameNoOverwriteSync(fsImpl, oldPath, absDest, expectedOldSha, sharedBuf, opts);
    const postOldHash = computeFileSha256Sync(absDest, fsImpl, sharedBuf);
    if (postOldHash.sha256 !== expectedOldSha) {
      let corruptedEvidencePath = null;
      if (matchesFileIdentity(fsImpl, absDest, oldIdentity, normalizePathKey(absDest))) {
        const evPath = path.join(path.dirname(absDest), `.tuckin-corrupted-old-${makeNonce()}`);
        try {
          atomicRenameNoOverwriteSync(fsImpl, absDest, evPath, opts);
          corruptedEvidencePath = evPath;
        } catch {}
      }
      throw new CrossVolumeMoveError('归位后的旧版快捷方式校验不一致，已保留证据与新版暂存文件供核对', {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'post-commit-verify',
        partial: true,
        sourceIntact: false,
        targetDir: absDest,
        oldBackupPath: corruptedEvidencePath || oldPath,
        newStagingPath: newPath,
        corruptedEvidencePath,
        corruptedInTarget: [{ rel: path.basename(absDest), expectedSha256: expectedOldSha, actualSha256: postOldHash.sha256 }],
      });
    }
    return { ok: true, mode: 'restore-old', dest: absDest, newStagingPreserved: !!(newPath && fsImpl.existsSync(newPath)) };
  }

  if (!isValidSha256Hex(expectedNewSha)) {
    throw new CrossVolumeMoveError('缺少可信合法的新版快捷方式预期摘要，已拒绝自动恢复并保留现场供手动核对', {
      code: 'STAGING_INTEGRITY_FAILED',
      stage: 'verify',
      partial: true,
      sourceIntact: false,
      targetDir: absDest,
      oldBackupPath: oldPath,
      newStagingPath: newPath,
      expectedOldSha256: expectedOldSha,
      expectedNewSha256: expectedNewSha,
      unverified: true,
    });
  }
  if (!newPath || !fsImpl.existsSync(newPath)) {
    throw new CrossVolumeMoveError('未找到新版快捷方式暂存文件', {
      code: 'STAGING_INTEGRITY_FAILED',
      stage: 'commit',
      partial: true,
      sourceIntact: false,
      targetDir: absDest,
      oldBackupPath: oldPath,
      newStagingPath: newPath,
      expectedOldSha256: expectedOldSha,
      expectedNewSha256: expectedNewSha,
    });
  }
  const newHash = computeFileSha256Sync(newPath, fsImpl, sharedBuf);
  if (newHash.sha256 !== expectedNewSha) {
    throw new CrossVolumeMoveError('新版快捷方式暂存文件已被改写或损坏，已停止替换并完整保留旧版备份', {
      code: 'STAGING_INTEGRITY_FAILED',
      stage: 'verify',
      partial: true,
      sourceIntact: false,
      targetDir: absDest,
      oldBackupPath: oldPath,
      newStagingPath: newPath,
      expectedOldSha256: expectedOldSha,
      expectedNewSha256: expectedNewSha,
      corruptedInStaging: [{ rel: path.basename(newPath), expectedSha256: expectedNewSha, actualSha256: newHash.sha256 }],
    });
  }
  const newIdentity = captureFileIdentity(fsImpl, newPath);
  verifyAndAtomicRenameNoOverwriteSync(fsImpl, newPath, absDest, expectedNewSha, sharedBuf, opts);
  const postNewHash = computeFileSha256Sync(absDest, fsImpl, sharedBuf);
  if (postNewHash.sha256 !== expectedNewSha) {
    let corruptedEvidencePath = null;
    let oldRestored = false;
    if (matchesFileIdentity(fsImpl, absDest, newIdentity, normalizePathKey(absDest))) {
      const evPath = path.join(path.dirname(absDest), `.tuckin-corrupted-new-${makeNonce()}`);
      try {
        atomicRenameNoOverwriteSync(fsImpl, absDest, evPath, opts);
        corruptedEvidencePath = evPath;
      } catch {}
      if (corruptedEvidencePath && oldPath && fsImpl.existsSync(oldPath) && !safeLstat(fsImpl, absDest) && isValidSha256Hex(expectedOldSha)) {
        try {
          if (computeFileSha256Sync(oldPath, fsImpl, sharedBuf).sha256 === expectedOldSha) {
            atomicRenameNoOverwriteSync(fsImpl, oldPath, absDest, opts);
            if (computeFileSha256Sync(absDest, fsImpl, sharedBuf).sha256 === expectedOldSha) {
              oldRestored = true;
            }
          }
        } catch {}
      }
    }
    throw new CrossVolumeMoveError(
      oldRestored
        ? '提交后的新版快捷方式校验不一致，已撤离损坏件并归位旧版备份，损坏证据已保留供核对'
        : '提交后的新版快捷方式校验不一致，已保留旧版备份与证据供恢复',
      {
        code: 'STAGING_INTEGRITY_FAILED',
        stage: 'post-commit-verify',
        partial: true,
        sourceIntact: false,
        targetDir: absDest,
        oldBackupPath: oldRestored ? null : oldPath,
        oldRestored,
        newStagingPath: corruptedEvidencePath || newPath,
        corruptedEvidencePath,
        corruptedInTarget: [{ rel: path.basename(absDest), expectedSha256: expectedNewSha, actualSha256: postNewHash.sha256 }],
      }
    );
  }
  const cleanupTargetFailures = [];
  const cleanupConflicts = [];
  const cleanupLocked = [];
  let oldBackupPreserved = false;
  let sourcePreserved = false;

  if (oldPath && safeLstat(fsImpl, oldPath)) {
    const oldBackupIdentity = details.oldBackupIdentity && typeof details.oldBackupIdentity.ino === 'number' && details.oldBackupIdentity.ino > 0
      ? details.oldBackupIdentity
      : null;
    if (!isValidSha256Hex(expectedOldSha)) {
      oldBackupPreserved = true;
      cleanupConflicts.push({
        rel: path.basename(oldPath),
        reason: 'old-backup-digest-unverified',
        savedAt: oldPath,
      });
    } else if (!oldBackupIdentity) {
      oldBackupPreserved = true;
      cleanupConflicts.push({
        rel: path.basename(oldPath),
        reason: 'old-backup-identity-unverified',
        savedAt: oldPath,
      });
    } else {
      const oldDispGen = disposeQuarantinedAfterCommitGen(
        fsImpl,
        path.dirname(oldPath),
        [{
          rel: path.basename(oldPath),
          qPath: oldPath,
          sha256: expectedOldSha,
          targetSha256: expectedNewSha,
          expectedIdentity: oldBackupIdentity,
        }],
        sharedBuf,
        { ...opts, isAsync: false, targetRoot: absDest, targetKind: 'file', cleanupQuarantineDir: false }
      );
      let oldDispRes;
      while (true) {
        const step = oldDispGen.next();
        if (step.done) { oldDispRes = step.value; break; }
      }
      if (oldDispRes.targetFailures && oldDispRes.targetFailures.length) cleanupTargetFailures.push(...oldDispRes.targetFailures);
      if (oldDispRes.preservedConflicts && oldDispRes.preservedConflicts.length) cleanupConflicts.push(...oldDispRes.preservedConflicts);
      if (oldDispRes.lockedEntries && oldDispRes.lockedEntries.length) cleanupLocked.push(...oldDispRes.lockedEntries);
      if (safeLstat(fsImpl, oldPath)) oldBackupPreserved = true;
    }
  }

  if (absSrc && safeLstat(fsImpl, absSrc)) {
    const srcIdentity = details.sourceIdentity && typeof details.sourceIdentity.ino === 'number' && details.sourceIdentity.ino > 0
      ? details.sourceIdentity
      : null;
    if (!srcIdentity) {
      sourcePreserved = true;
      cleanupConflicts.push({
        rel: path.basename(absSrc),
        reason: 'source-identity-unverified',
        savedAt: absSrc,
      });
    } else {
      const srcDispGen = disposeQuarantinedAfterCommitGen(
        fsImpl,
        path.dirname(absSrc),
        [{
          rel: path.basename(absSrc),
          qPath: absSrc,
          sha256: expectedNewSha,
          targetSha256: expectedNewSha,
          expectedIdentity: srcIdentity,
        }],
        sharedBuf,
        { ...opts, isAsync: false, targetRoot: absDest, targetKind: 'file', cleanupQuarantineDir: false }
      );
      let srcDispRes;
      while (true) {
        const step = srcDispGen.next();
        if (step.done) { srcDispRes = step.value; break; }
      }
      if (srcDispRes.targetFailures && srcDispRes.targetFailures.length) cleanupTargetFailures.push(...srcDispRes.targetFailures);
      if (srcDispRes.preservedConflicts && srcDispRes.preservedConflicts.length) cleanupConflicts.push(...srcDispRes.preservedConflicts);
      if (srcDispRes.lockedEntries && srcDispRes.lockedEntries.length) cleanupLocked.push(...srcDispRes.lockedEntries);
      if (safeLstat(fsImpl, absSrc)) sourcePreserved = true;
    }
  }

  if (cleanupTargetFailures.length > 0 || cleanupConflicts.length > 0 || cleanupLocked.length > 0 || oldBackupPreserved || sourcePreserved) {
    const hasTargetFail = cleanupTargetFailures.length > 0;
    const hasConflict = cleanupConflicts.length > 0;
    throw new CrossVolumeMoveError(
      hasTargetFail
        ? '快捷方式恢复后清理源或旧备份前目标核验失败，已保全副本供核对'
        : (hasConflict
          ? '快捷方式已恢复至目标，但原路径或旧备份存在身份未核实、变更或附加流，已保全副本供核对'
          : '快捷方式已恢复至目标，但原路径或旧备份被占用无法清理，已保全副本供核对'),
      {
        code: hasTargetFail ? 'TARGET_PROTECTION_FAILED' : (hasConflict ? 'SRC_MODIFIED_DURING_MOVE' : 'QUARANTINE_CLEANUP_BLOCKED'),
        stage: hasTargetFail ? 'post-commit-verify' : 'commit',
        partial: true,
        committed: true,
        sourceIntact: false,
        sourceDir: absSrc,
        targetDir: absDest,
        newStagingPath: null,
        oldBackupPath: (oldPath && fsImpl.existsSync(oldPath)) ? oldPath : null,
        oldBackupPreserved,
        sourcePreserved,
        expectedOldSha256: expectedOldSha,
        expectedNewSha256: expectedNewSha,
        conflicts: cleanupConflicts,
        lockedEntries: cleanupLocked,
        corruptedInTarget: cleanupTargetFailures,
      }
    );
  }
  return { ok: true, mode: 'commit-new', dest: absDest };
}

function resumePendingStageSync(stageDir, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const meta = readStageMeta(fsImpl, stageDir);
  if (!meta || !meta.sourceDir || !meta.targetDir) {
    throw new CrossVolumeMoveError('无法读取有效的跨盘恢复日志', {
      code: 'STAGE_CONFLICT',
      stage: 'manifest',
      partial: true,
      sourceIntact: false,
      stagingDir: stageDir,
    });
  }
  return safeMoveSync(meta.sourceDir, meta.targetDir, opts);
}

async function resumePendingStageAsync(stageDir, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const meta = readStageMeta(fsImpl, stageDir);
  if (!meta || !meta.sourceDir || !meta.targetDir) {
    throw new CrossVolumeMoveError('无法读取有效的跨盘恢复日志', {
      code: 'STAGE_CONFLICT',
      stage: 'manifest',
      partial: true,
      sourceIntact: false,
      stagingDir: stageDir,
    });
  }
  return safeMoveAsync(meta.sourceDir, meta.targetDir, opts);
}

function safeMoveSync(src, dest, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  if (isSamePath(src, dest)) return dest;
  const absSrc = path.resolve(src);
  const absDest = path.resolve(dest);
  fsImpl.mkdirSync(path.dirname(absDest), { recursive: true });

  const existingStageDir = getStagingDirForPair(absSrc, absDest);
  const hasExistingStage = fsImpl.existsSync(existingStageDir);
  const syncOpts = { ...opts, isAsync: false };
  if (!fsImpl.existsSync(absSrc)) {
    const meta = hasExistingStage ? readStageMeta(fsImpl, existingStageDir) : null;
    if (meta && meta.normSrc === normalizePathKey(absSrc) && meta.normDest === normalizePathKey(absDest)) {
      const sharedBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      const g = resumeCommitOnlyGen(fsImpl, existingStageDir, meta, absDest, sharedBuf, null, syncOpts);
      while (true) {
        const s = g.next();
        if (s.done) return absDest;
      }
    }
  }

  if (hasExistingStage) {
    const srcStat = fsImpl.lstatSync(absSrc);
    if (srcStat.isDirectory()) {
      const gen = moveDirectoryCrossVolumeGen(absSrc, absDest, syncOpts);
      while (true) {
        const step = gen.next();
        if (step.done) return absDest;
      }
    }
    if (srcStat.isFile()) {
      const gen = moveSingleFileCrossVolumeGen(absSrc, absDest, syncOpts);
      while (true) {
        const step = gen.next();
        if (step.done) return absDest;
      }
    }
  }

  try {
    atomicRenameNoOverwriteSync(fsImpl, absSrc, absDest, syncOpts);
    return absDest;
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    const srcStat = fsImpl.lstatSync(absSrc);
    if (srcStat.isSymbolicLink()) return moveSingleSymlinkCrossVolumeSync(absSrc, absDest, syncOpts);
    if (srcStat.isDirectory()) {
      const gen = moveDirectoryCrossVolumeGen(absSrc, absDest, syncOpts);
      while (true) {
        const step = gen.next();
        if (step.done) return absDest;
      }
    }
    const gen = moveSingleFileCrossVolumeGen(absSrc, absDest, syncOpts);
    while (true) {
      const step = gen.next();
      if (step.done) return absDest;
    }
  }
}

async function safeMoveAsync(src, dest, opts = {}) {
  const fsImpl = opts.fs || nodeFs;
  const yieldEveryMs = Math.max(2, Number(opts.yieldEveryMs) || 12);
  if (isSamePath(src, dest)) return dest;
  const absSrc = path.resolve(src);
  const absDest = path.resolve(dest);
  fsImpl.mkdirSync(path.dirname(absDest), { recursive: true });
  const asyncOpts = { ...opts, isAsync: true };

  const runGenAsync = async gen => {
    let sliceStart = Date.now();
    let nextArg = undefined;
    while (true) {
      const step = gen.next(nextArg);
      nextArg = undefined;
      if (step.done) return absDest;
      if (step.value && typeof step.value.__asyncExec === 'function') {
        nextArg = await step.value.__asyncExec();
        sliceStart = Date.now();
        continue;
      }
      if (Date.now() - sliceStart >= yieldEveryMs) {
        await new Promise(resolve => setImmediate(resolve));
        sliceStart = Date.now();
      }
    }
  };

  const existingStageDir = getStagingDirForPair(absSrc, absDest);
  const hasExistingStage = fsImpl.existsSync(existingStageDir);
  if (!fsImpl.existsSync(absSrc)) {
    const meta = hasExistingStage ? readStageMeta(fsImpl, existingStageDir) : null;
    if (meta && meta.normSrc === normalizePathKey(absSrc) && meta.normDest === normalizePathKey(absDest)) {
      const sharedBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      return runGenAsync(resumeCommitOnlyGen(fsImpl, existingStageDir, meta, absDest, sharedBuf, opts.signal || null, asyncOpts));
    }
  }

  if (hasExistingStage) {
    const srcStat = fsImpl.lstatSync(absSrc);
    if (srcStat.isDirectory()) return runGenAsync(moveDirectoryCrossVolumeGen(absSrc, absDest, asyncOpts));
    if (srcStat.isFile()) return runGenAsync(moveSingleFileCrossVolumeGen(absSrc, absDest, asyncOpts));
  }

  try {
    await atomicRenameNoOverwriteAsync(fsImpl, absSrc, absDest, asyncOpts);
    return absDest;
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    const srcStat = fsImpl.lstatSync(absSrc);
    if (srcStat.isSymbolicLink()) return moveSingleSymlinkCrossVolumeSync(absSrc, absDest, asyncOpts);
    if (srcStat.isDirectory()) return runGenAsync(moveDirectoryCrossVolumeGen(absSrc, absDest, asyncOpts));
    return runGenAsync(moveSingleFileCrossVolumeGen(absSrc, absDest, asyncOpts));
  }
}

module.exports = {
  STAGE_PREFIX,
  SRC_WORK_PREFIX,
  STAGE_META_FILE,
  STAGE_PAYLOAD_SUBDIR,
  STAGE_WORK_SUBDIR,
  CrossVolumeMoveError,
  getStagingDirForPair,
  getPayloadDir,
  getMetaPath,
  readStageMeta,
  verifyStagingCompletenessSync,
  computeFileSha256Sync,
  cleanupAbandonedStagingSync,
  resumePendingStageSync,
  resumePendingStageAsync,
  recoverShortcutReplaceSync,
  safeCopySync,
  safeReplaceFileSync,
  safeMoveSync,
  safeMoveAsync,
};
