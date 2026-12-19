'use strict';
const { spawn, execFile } = require('node:child_process');

// Cross-platform Desktop & Fullscreen Guard (Windows + macOS)
// - Windows: single persistent hidden Win32 helper blocked on stdin ReadLine (0% idle CPU, ~1-2ms query latency)
//   Detects:
//     1) Fullscreen apps / games / videos / presentations (SHQueryUserNotificationState + foreground rect >= monitor bounds)
//     2) Desktop active state (foreground is Progman / WorkerW / Shell_TrayWnd, OR all normal app windows are minimized)
// - macOS: on-demand AppleScript/System Events check (cached 250ms, 0% idle CPU)

const WIN_PS_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class TuckInScreenGuard {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
  public struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);
  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll", EntryPoint = "GetWindowLong")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int pquns);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  private static string GetCls(IntPtr h) {
    if (h == IntPtr.Zero) return "";
    var sb = new StringBuilder(128);
    GetClassName(h, sb, sb.Capacity);
    return sb.ToString();
  }

  private static bool IsDesktopOrShellClass(string cls) {
    return cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd";
  }

  public static string Query(uint selfPid) {
    int quns = 5;
    try { SHQueryUserNotificationState(out quns); } catch {}
    // Only trust D3D exclusive fullscreen (3) and presentation mode (4) from QUNS.
    // QUNS_BUSY (2) fires falsely for screen-recorder selection borders / transparent HUD overlays!
    bool fullscreen = (quns == 3 || quns == 4);

    IntPtr fg = GetForegroundWindow();
    uint fgPid = 0;
    if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
    string fgCls = GetCls(fg);

    int fgExStyle = (fg != IntPtr.Zero) ? GetWindowLong(fg, -20) : 0; // GWL_EXSTYLE
    bool fgIsOverlay = (fgExStyle & (0x00000020 | 0x00000080 | 0x08000000)) != 0; // WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
    bool fgIsDesktop = (fg == IntPtr.Zero) || IsDesktopOrShellClass(fgCls);

    bool maximized = false;
    if (fg != IntPtr.Zero && !fgIsDesktop && !fgIsOverlay && fgPid != selfPid) {
      if (IsZoomed(fg)) maximized = true;
      RECT wr;
      if (GetWindowRect(fg, out wr)) {
        IntPtr mon = MonitorFromWindow(fg, 2);
        MONITORINFO mi = new MONITORINFO();
        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
        if (mon != IntPtr.Zero && GetMonitorInfo(mon, ref mi)) {
          RECT mr = mi.rcMonitor;
          RECT wa = mi.rcWork;
          if (!fullscreen && wr.Left <= mr.Left + 2 && wr.Top <= mr.Top + 2 && wr.Right >= mr.Right - 2 && wr.Bottom >= mr.Bottom - 2) {
            fullscreen = true;
          }
          if (!maximized && wr.Left <= wa.Left + 8 && wr.Top <= wa.Top + 8 && wr.Right >= wa.Right - 8 && wr.Bottom >= wa.Bottom - 8) {
            maximized = true;
          }
        }
      }
    }

    bool onDesktop = false;
    if (!fullscreen) {
      if (fgIsDesktop) {
        onDesktop = true;
      } else {
        int visibleApps = 0;
        EnumWindows((h, l) => {
          if (!IsWindowVisible(h) || IsIconic(h)) return true;
          uint pid = 0;
          GetWindowThreadProcessId(h, out pid);
          if (pid == selfPid) return true;
          string c = GetCls(h);
          if (IsDesktopOrShellClass(c) || c == "Windows.UI.Core.CoreWindow" || c == "ApplicationFrameWindow") {
            if (IsDesktopOrShellClass(c)) return true;
          }
          int exStyle = GetWindowLong(h, -20); // GWL_EXSTYLE
          if ((exStyle & (0x00000020 | 0x00000080 | 0x08000000)) != 0) return true; // WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
          int cloaked = 0;
          try { DwmGetWindowAttribute(h, 14, out cloaked, 4); } catch {}
          if (cloaked != 0) return true;
          RECT r;
          if (!GetWindowRect(h, out r)) return true;
          if ((r.Right - r.Left) < 120 || (r.Bottom - r.Top) < 80) return true;
          visibleApps++;
          return false; // found at least 1 normal visible app window
        }, IntPtr.Zero);
        onDesktop = (visibleApps == 0);
      }
    }

    string safeCls = (fgCls ?? "").Replace("\\\\", "\\\\\\\\").Replace("\\"", "");
    return "{\\"fullscreen\\":" + (fullscreen ? "true" : "false")
      + ",\\"maximized\\":" + (maximized ? "true" : "false")
      + ",\\"onDesktop\\":" + (onDesktop ? "true" : "false")
      + ",\\"fgClass\\":\\"" + safeCls + "\\",\\"quns\\":" + quns + "}";
  }
}
"@
$selfPid = [uint32]$env:TUCKIN_SELF_PID
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $res = [TuckInScreenGuard]::Query($selfPid)
    [Console]::Out.WriteLine($res)
  } catch {
    [Console]::Out.WriteLine('{"fullscreen":false,"onDesktop":false,"fgClass":"err","quns":5}')
  }
  [Console]::Out.Flush()
}
`;

class ScreenGuard {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.buf = '';
    this.pendingResolvers = [];
    this.disposed = false;
    this.lastState = { fullscreen: false, maximized: false, onDesktop: false, fgClass: '', quns: 5 };
    this.lastQueryAt = 0;
    this.inFlight = false;

    if (process.platform === 'win32') {
      this._spawnWinHelper();
    }
  }

  _spawnWinHelper() {
    if (this.disposed || this.proc) return;
    try {
      const encoded = Buffer.from(WIN_PS_SCRIPT, 'utf16le').toString('base64');
      const child = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle', 'Hidden',
        '-EncodedCommand', encoded,
      ], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, TUCKIN_SELF_PID: String(process.pid) },
      });
      this.proc = child;
      this.ready = false;
      this.buf = '';

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        this.buf += chunk;
        let idx;
        while ((idx = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          if (line === 'READY') {
            this.ready = true;
            continue;
          }
          const resolve = this.pendingResolvers.shift();
          if (resolve) {
            try {
              resolve(JSON.parse(line));
            } catch {
              resolve(this.lastState);
            }
          }
        }
      });

      child.on('exit', () => {
        this.proc = null;
        this.ready = false;
        while (this.pendingResolvers.length) {
          const r = this.pendingResolvers.shift();
          r(this.lastState);
        }
      });
    } catch {
      this.proc = null;
    }
  }

  _queryMac() {
    return new Promise(resolve => {
      const script = [
        'tell application "System Events"',
        '  set frontApp to first application process whose frontmost is true',
        '  set appName to name of frontApp',
        '  set isFull to false',
        '  try',
        '    if (count of windows of frontApp) > 0 then',
        '      set isFull to value of attribute "AXFullScreen" of front window of frontApp',
        '    end if',
        '  end try',
        '  set winCount to 0',
        '  try',
        '    set winCount to count of (windows of frontApp whose value of attribute "AXSubrole" is "AXStandardWindow")',
        '  end try',
        '  return appName & "|" & (isFull as text) & "|" & (winCount as text)',
        'end tell',
      ].join('\n');

      execFile('osascript', ['-e', script], { timeout: 600 }, (err, stdout) => {
        if (err || !stdout) {
          resolve({ fullscreen: false, onDesktop: true, fgClass: 'mac-fallback', quns: 5 });
          return;
        }
        const parts = String(stdout).trim().split('|');
        const appName = parts[0] || '';
        const fullscreen = String(parts[1]).toLowerCase() === 'true';
        const winCount = parseInt(parts[2] || '0', 10) || 0;
        const onDesktop = !fullscreen && appName === 'Finder' && winCount === 0;
        resolve({ fullscreen, onDesktop, fgClass: appName, quns: fullscreen ? 2 : 5 });
      });
    });
  }

  async queryState() {
    const now = Date.now();
    if (now - this.lastQueryAt < 140) {
      return this.lastState;
    }
    if (this.inFlight) {
      return this.lastState;
    }
    this.inFlight = true;
    try {
      let res = this.lastState;
      if (process.platform === 'win32') {
        if (!this.proc && !this.disposed) this._spawnWinHelper();
        if (this.proc && this.ready && !this.proc.killed && this.proc.stdin.writable) {
          res = await new Promise(resolve => {
            let done = false;
            const timer = setTimeout(() => {
              if (!done) { done = true; resolve(this.lastState); }
            }, 250);
            this.pendingResolvers.push(val => {
              if (!done) {
                done = true;
                clearTimeout(timer);
                resolve(val);
              }
            });
            try {
              this.proc.stdin.write('\n');
            } catch {
              if (!done) { done = true; clearTimeout(timer); resolve(this.lastState); }
            }
          });
        }
      } else if (process.platform === 'darwin') {
        res = await this._queryMac();
      } else {
        res = { fullscreen: false, onDesktop: true, fgClass: 'other', quns: 5 };
      }
      this.lastState = res;
      this.lastQueryAt = Date.now();
      return res;
    } finally {
      this.inFlight = false;
    }
  }

  dispose() {
    this.disposed = true;
    if (this.proc) {
      try { this.proc.stdin.end(); } catch {}
      try { this.proc.kill(); } catch {}
      this.proc = null;
    }
  }
}

module.exports = { ScreenGuard };
