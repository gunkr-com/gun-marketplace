// Test-only process fixtures. Each command runs a local JavaScript stub without
// involving a shell on Windows (where Node cannot spawn a shebang script).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function stubExecutable(dir, name, source) {
  const stub = path.join(dir, `${name}.cjs`);
  fs.writeFileSync(stub, source);
  if (process.platform !== "win32") {
    const executable = path.join(dir, name);
    const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    fs.writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(stub)} "$@"\n`, { mode: 0o755 });
    return executable;
  }

  // .NET Framework is included in Windows and provides a native executable
  // launcher. Quote arguments according to Windows' argv parsing rules; in
  // particular, preserve embedded quotes, newlines and trailing backslashes.
  const executable = path.join(dir, `${name}.exe`);
  const launcher = path.join(dir, "test-stub.exe");
  if (!fs.existsSync(launcher)) {
    const codePath = path.join(dir, "test-stub.cs");
    const code = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

class TestStub {
    static string Quote(string arg) {
        var text = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char ch in arg) {
            if (ch == '\\') { backslashes++; continue; }
            text.Append('\\', ch == '"' ? backslashes * 2 + 1 : backslashes);
            text.Append(ch);
            backslashes = 0;
        }
        text.Append('\\', backslashes * 2).Append('"');
        return text.ToString();
    }
    static int Main(string[] args) {
        string script = Path.ChangeExtension(Assembly.GetExecutingAssembly().Location, ".cjs");
        var command = new StringBuilder(Quote(script));
        foreach (string arg in args) command.Append(' ').Append(Quote(arg));
        var start = new ProcessStartInfo(${JSON.stringify(process.execPath)}, command.ToString());
        start.UseShellExecute = false;
        using (var child = Process.Start(start)) {
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
`;
    fs.writeFileSync(codePath, code);
    const compiler = ["Framework64", "Framework"]
      .map((folder) => path.join(process.env.WINDIR || process.env.SystemRoot, "Microsoft.NET", folder, "v4.0.30319", "csc.exe"))
      .find((file) => fs.existsSync(file));
    if (!compiler) throw new Error("Windows .NET Framework C# compiler is required for executable test fixtures");
    const built = spawnSync(compiler, ["/nologo", `/out:${launcher}`, codePath], { encoding: "utf8" });
    if (built.status !== 0) throw new Error(`Failed to compile executable test fixture: ${built.stdout}${built.stderr}`);
  }
  fs.copyFileSync(launcher, executable);
  return executable;
}
