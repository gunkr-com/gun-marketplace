param(
    [Parameter(Mandatory)][string]$SessionRoot,
    [Parameter(Mandatory)][string]$ProcessIds,
    [switch]$CodexTrees
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

# Restart Manager resolves processes using known local files, without opening
# process memory, requiring administrator rights, or interrupting any process.
# Only its resource registration and query operations are used.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class RolloutFileUsers {
    [StructLayout(LayoutKind.Sequential)]
    private struct UniqueProcess {
        public int ProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME StartTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessInfo {
        public UniqueProcess Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string ApplicationName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string ServiceName;
        public int ApplicationType;
        public uint AppStatus;
        public uint TerminalSessionId;
        [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint handle, int flags, StringBuilder sessionKey);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(uint handle, uint fileCount, string[] filenames,
        uint appCount, IntPtr apps, uint serviceCount, IntPtr services);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(uint handle, out uint needed, ref uint count,
        [In, Out] ProcessInfo[] apps, ref uint reasons);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint handle);

    private static UniqueProcess[] GetUsers(string[] files) {
        uint handle;
        int status = RmStartSession(out handle, 0, new StringBuilder(33));
        Check(status);
        try {
            Check(RmRegisterResources(handle, (uint)files.Length, files, 0, IntPtr.Zero, 0, IntPtr.Zero));
            uint needed, count = 0, reasons = 0;
            ProcessInfo[] apps = null;
            for (int attempt = 0; attempt < 5; attempt++) {
                status = RmGetList(handle, out needed, ref count, apps, ref reasons);
                if (status == 0) {
                    var result = new UniqueProcess[count];
                    for (int i = 0; i < result.Length; i++) result[i] = apps[i].Process;
                    return result;
                }
                if (status != 234) Check(status); // ERROR_MORE_DATA
                if (needed == 0 || needed > 100000) throw new InvalidOperationException("Invalid process count");
                count = needed;
                apps = new ProcessInfo[count];
            }
            throw new InvalidOperationException("Process list changed too often");
        } finally {
            RmEndSession(handle);
        }
    }

    private static void Check(int code) {
        if (code != 0) throw new System.ComponentModel.Win32Exception(code);
    }

    private static void Match(string[] files, Dictionary<int, long> targets, Dictionary<int, List<string>> result) {
        if (files.Length == 0) return;
        var users = new HashSet<int>();
        foreach (UniqueProcess user in GetUsers(files)) {
            long expected;
            long start = ((long)(uint)user.StartTime.dwHighDateTime << 32) | (uint)user.StartTime.dwLowDateTime;
            // CIM exposes microseconds; FILETIME exposes 100ns ticks.
            if (targets.TryGetValue(user.ProcessId, out expected) && Math.Abs(start - expected) < 10) users.Add(user.ProcessId);
        }
        if (users.Count == 0) return;
        if (files.Length == 1) {
            foreach (int user in users) result[user].Add(files[0]);
            return;
        }
        // Query a batch first and split only batches in use by a target PID.
        int half = files.Length / 2;
        var left = new string[half];
        var right = new string[files.Length - half];
        Array.Copy(files, 0, left, 0, left.Length);
        Array.Copy(files, half, right, 0, right.Length);
        Match(left, targets, result);
        Match(right, targets, result);
    }

    public static Dictionary<int, List<string>> Find(string[] files, int[] pids, long[] startTimes) {
        var targets = new Dictionary<int, long>();
        for (int i = 0; i < pids.Length; i++) targets.Add(pids[i], startTimes[i]);
        var result = new Dictionary<int, List<string>>();
        foreach (int pid in targets.Keys) result.Add(pid, new List<string>());
        for (int i = 0; i < files.Length; i += 64) {
            var batch = new string[Math.Min(64, files.Length - i)];
            Array.Copy(files, i, batch, 0, batch.Length);
            Match(batch, targets, result);
        }
        return result;
    }
}
'@

$pids = [int[]]($ProcessIds.Split(',') | ForEach-Object { [int]$_ })
if (-not (Test-Path -LiteralPath $SessionRoot -PathType Container)) {
    throw "Codex sessions directory is unavailable"
}
$files = [string[]]@(Get-ChildItem -LiteralPath $SessionRoot -Filter 'rollout-*.jsonl' -Recurse -File | ForEach-Object FullName)
$owners = @{}
if ($CodexTrees) {
    $processes = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate)
    $byId = @{}
    $children = @{}
    foreach ($process in $processes) {
        $id = [int]$process.ProcessId
        $parent = [int]$process.ParentProcessId
        $byId[$id] = $process
        if (-not $children.ContainsKey($parent)) { $children[$parent] = @() }
        $children[$parent] += $process
    }
    function Find-CodexRoots($process) {
        if ($process.Name -ieq 'codex.exe') { return $process }
        foreach ($child in $children[[int]$process.ProcessId]) {
            if ($child.CreationDate -ge $process.CreationDate -and $child.ProcessId -ne $process.ProcessId) { Find-CodexRoots $child }
        }
    }
    function Get-CodexTree($process) {
        if ($process.Name -ieq 'codex.exe') { [int]$process.ProcessId }
        foreach ($child in $children[[int]$process.ProcessId]) {
            if ($child.CreationDate -ge $process.CreationDate -and $child.ProcessId -ne $process.ProcessId) { Get-CodexTree $child }
        }
    }
    foreach ($terminalPid in $pids) {
        $owners[$terminalPid] = @()
        if (-not $byId.ContainsKey($terminalPid)) { continue }
        $roots = @(Find-CodexRoots $byId[$terminalPid])
        if ($roots.Count -gt 1) { throw 'Multiple Codex process trees in a terminal' }
        if ($roots.Count -eq 1) { $owners[$terminalPid] = @(Get-CodexTree $roots[0]) }
    }
} else {
    foreach ($terminalPid in $pids) { $owners[$terminalPid] = @($terminalPid) }
}
$ownerIds = [int[]]@($owners.Values | ForEach-Object { $_ } | Sort-Object -Unique)
$startTimes = [long[]]@($ownerIds | ForEach-Object {
    if ($CodexTrees) { $byId[$_].CreationDate.ToUniversalTime().ToFileTimeUtc() }
    else { (Get-Process -Id $_).StartTime.ToUniversalTime().ToFileTimeUtc() }
})
$matches = [RolloutFileUsers]::Find($files, $ownerIds, $startTimes)
$rows = @($pids | ForEach-Object {
    $terminalPid = $_
    $openFiles = @($owners[$terminalPid] | ForEach-Object { $matches[[int]$_].ToArray() } | Sort-Object -Unique)
    @{ pid = $terminalPid; files = $openFiles }
})
ConvertTo-Json -InputObject $rows -Depth 4 -Compress
