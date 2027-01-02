// Runs from the private update cache, never from the directory being replaced.
using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Threading;
using Microsoft.Win32;

internal static class DesktopUpdate {
    const string AppId = "c7cfe331-3064-5e20-909b-958fa99b0722";

    static string Arg(string name) {
        return Environment.GetEnvironmentVariable("MP_UPDATE_" + name);
    }

    static bool Same(string a, string b) {
        return String.Equals(a, b, StringComparison.OrdinalIgnoreCase);
    }

    static void Verify(Stream file) {
        using (var sha = SHA256.Create()) {
            string hash = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "");
            if (!Same(hash, Arg("HASH"))) throw new InvalidDataException();
        }
    }

    static void WaitFor(int id, string expectedPath) {
        Process process;
        try { process = Process.GetProcessById(id); }
        catch (ArgumentException) { return; }
        using (process) {
            if (expectedPath != null && !process.HasExited) {
                try {
                    if (!Same(process.MainModule.FileName, expectedPath)) throw new InvalidDataException();
                } catch (Exception) { if (!process.HasExited) throw; }
            }
            if (!process.WaitForExit(60000)) throw new TimeoutException();
        }
    }

    static bool Busy() {
        Process[] processes = Process.GetProcessesByName("MarkPilot");
        foreach (Process process in processes) process.Dispose();
        return processes.Length != 0;
    }

    static void CheckProduct(string file, string version) {
        if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
        var info = FileVersionInfo.GetVersionInfo(file);
        if (info.ProductName != "MarkPilot" || info.ProductVersion != version) throw new InvalidDataException();
    }

    static string ReplacePortable(string path, string file) {
        CheckProduct(path, Arg("FROM"));
        string next = Path.Combine(Path.GetDirectoryName(path), Guid.NewGuid().ToString("N") + ".exe");
        var destination = new FileStream(next, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        try {
            using (destination)
            using (var input = File.OpenRead(file)) input.CopyTo(destination);
            using (var copy = File.OpenRead(next)) Verify(copy);
            CheckProduct(next, Arg("TO"));
            File.Replace(next, path, null);
        } finally {
            if (File.Exists(next)) File.Delete(next);
        }
        return path;
    }

    static string RunSetup(string file) {
        string dir = Arg("DIR");
        string installed = Registry.GetValue(@"HKEY_CURRENT_USER\Software\" + AppId, "InstallLocation", null) as string;
        string key = @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\" + AppId;
        if (String.IsNullOrEmpty(dir) || !Same(installed, dir) ||
            Registry.GetValue(key, "DisplayVersion", null) as string != Arg("FROM")) throw new InvalidDataException();
        var info = new ProcessStartInfo(file, "/S /currentuser --updated --no-desktop-shortcut /D=\"" + dir + "\"");
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        using (var setup = Process.Start(info)) {
            setup.WaitForExit();
            if (setup.ExitCode != 0) throw new IOException();
        }
        string launch = Path.Combine(dir, "MarkPilot.exe");
        CheckProduct(launch, Arg("TO"));
        return launch;
    }

    static int Main() {
        try {
            string portable = Arg("PORTABLE"), file = Arg("FILE");
            bool wrapper = !String.IsNullOrEmpty(portable);
            if (new Version(Arg("TO")) <= new Version(Arg("FROM"))) return 1;
            WaitFor(Int32.Parse(Arg("PID")), null);
            if (wrapper) WaitFor(Int32.Parse(Arg("STUB")), portable);
            for (int i = 0; i < 30 && Busy(); ++i) Thread.Sleep(250);
            if (Busy()) return 2;
            string launch;
            using (var handle = File.OpenRead(file)) {
                Verify(handle);
                launch = wrapper ? ReplacePortable(portable, file) : RunSetup(file);
            }
            File.Delete(file);
            if (Arg("RESTART") == "1") {
                var start = new ProcessStartInfo(launch) {
                    UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(launch)
                };
                foreach (string key in Environment.GetEnvironmentVariables().Keys) {
                    if (key.StartsWith("PORTABLE_EXECUTABLE_") || key.StartsWith("MP_UPDATE_"))
                        start.EnvironmentVariables.Remove(key);
                }
                Process.Start(start);
            }
            return 0;
        } catch (Exception) {
            // Leave the package available for a verified retry on the next launch.
            return 3;
        }
    }
}
