// Only this small supervisor stays resident after first-launch setup. UI Automation
// runs in a separate, time-limited instance of the existing console adapter.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Record = System.Collections.Generic.Dictionary<string,object>;

public sealed class WindowTracker {
    readonly HashSet<long> seen = new HashSet<long>();
    readonly HashSet<long> timedOut = new HashSet<long>();
    static readonly HashSet<string> retryable = new HashSet<string> {
        "DeferredNoForegroundClaude", "FocusChanged", "FocusChangedBeforeExecute", "ForegroundActivationDenied",
        "DevToolsNotForeground", "ApplicationExited", "WindowNotReady", "FrontendFocusNotVerified",
        "ConsoleFocusNotVerified", "ApplicationIdentityChanged", "ExistingFileDialog"
    };
    int pid;
    long ticks;
    bool fresh;

    public void Observe(int processId, long start, long registryTicks, long skipThrough, long[] windows) {
        fresh = start >= registryTicks && start > skipThrough;
        if (pid != processId || ticks != start) {
            pid = processId;
            ticks = start;
            seen.Clear();
            timedOut.Clear();
            // A replacement watcher leaves existing windows alone, but can
            // localize a settings window opened later in the same process.
            if (!fresh) seen.UnionWith(windows);
        } else {
            seen.IntersectWith(windows);
            timedOut.IntersectWith(windows);
        }
    }
    public bool Pending(long window, bool applied) {
        if (applied) seen.Add(window);
        return !seen.Contains(window);
    }
    public bool Eligible(long window, string kind) {
        if (!fresh && kind == "main") seen.Add(window);
        return (kind == "main" || kind == "setup") && !seen.Contains(window);
    }
    public string Complete(long window, string state, bool submitted) {
        if (!submitted && state == "AdapterTimeout" && timedOut.Add(window)) return state;
        if (!submitted && retryable.Contains(state)) return "WaitingForClaude";
        seen.Add(window);
        return state;
    }
}

public sealed class RuntimeWatcher {
    const int MaxReportEvents = 64;
    public sealed class Settings {
        public string[] adapter { get; set; }
        public bool watch { get; set; }
        public bool activate { get; set; }
        public int seconds { get; set; }
        public string mutex { get; set; }
        public long skipThrough { get; set; }
        public int parentId { get; set; }
        public long parentTicks { get; set; }
        public string parentExe { get; set; }
        public string registry { get; set; }
        public string registryHash { get; set; }
        public string preference { get; set; }
        public string preferenceHash { get; set; }
    }
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly WindowTracker windows = new WindowTracker();
    readonly Settings options;
    readonly string executable, reportFile, stopFile;
    readonly Record report;
    readonly List<Record> events = new List<Record>();
    readonly long registryTicks;
    Process parent;
    string otherSource;

    RuntimeWatcher(Settings settings) {
        options = settings;
        executable = typeof(RuntimeWatcher).Assembly.Location;
        reportFile = Path.Combine(Path.GetDirectoryName(executable), "result.json");
        report = json.Deserialize<Record>(File.ReadAllText(reportFile));
        report["events"] = events;
        stopFile = (string)report["stopFile"];
        if (options.parentId > 0) registryTicks = File.GetLastWriteTimeUtc(options.registry).Ticks;
    }
    void Save() { File.WriteAllText(reportFile, json.Serialize(report)); }
    static string Hash(string path) {
        using (var stream = File.OpenRead(path))
        using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }
    bool Current() {
        if (!options.watch) return true;
        if (File.Exists(stopFile)) return false;
        if (options.parentId == 0) return true;
        try {
            if (!RuntimeConsoleBridge.ProcessIdentity(parent, options.parentExe, options.parentTicks)) return false;
            if (Hash(options.registry) != options.registryHash) return false;
            if (String.IsNullOrEmpty(options.preference)) return true;
            return (File.Exists(options.preference) ? Hash(options.preference) : "missing") == options.preferenceHash;
        } catch { return false; }
    }
    static Record Failure(string state, bool submitted = false) {
        return new Record { { "state", state }, { "errorKind", state }, { "scriptSubmitted", submitted } };
    }
    public static Record RunAdapter(string exe, string[] args, int timeout, Func<string> cancelled) {
        var quoted = Array.ConvertAll(args, arg => {
            if (arg.Contains("\"")) throw new ArgumentException("Invalid adapter argument");
            return "\"" + arg + "\"";
        });
        var start = new ProcessStartInfo(exe, String.Join(" ", quoted)) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        using (var child = Process.Start(start)) {
            var output = child.StandardOutput.ReadToEndAsync();
            var errors = child.StandardError.ReadToEndAsync();
            var clock = Stopwatch.StartNew();
            while (!child.HasExited) {
                var reason = cancelled();
                int remaining = timeout - (int)clock.ElapsedMilliseconds;
                if (String.IsNullOrEmpty(reason) && remaining > 0) {
                    if (child.WaitForExit(Math.Min(remaining, 250))) break;
                    continue;
                }
                try { child.Kill(); } catch (InvalidOperationException) { } catch (System.ComponentModel.Win32Exception) { }
                bool submitted = !child.WaitForExit(5000) || !errors.Wait(1000) || errors.Result.Contains("CLAUDE_ZH_SUBMITTING");
                return Failure(String.IsNullOrEmpty(reason) ? "AdapterTimeout" : reason, submitted);
            }
            if (!output.Wait(1000) || String.IsNullOrWhiteSpace(output.Result)) return Failure("AdapterError", true);
            try { return json.Deserialize<Record>(output.Result); }
            catch (ArgumentException) { return Failure("AdapterError", true); }
        }
    }
    Record Invoke(string[] args, int timeout, Process target) {
        return RunAdapter(executable, args, timeout, () => {
            if (!Current()) return "OwnerChanged";
            return target != null && target.HasExited ? "ApplicationExited" : null;
        });
    }
    Record Apply(Process target, long ticks, long handle, string kind) {
        var args = new List<string>(options.adapter);
        if (options.parentId > 0) args.AddRange(new[] { "--parent", options.parentId.ToString(), options.parentTicks.ToString(),
            options.parentExe, "--registry", options.registry, options.registryHash });
        if (target != null) args.AddRange(new[] { "--watch-target", target.Id.ToString(), ticks.ToString(),
            "--watch-window", handle.ToString(), kind });
        if (options.activate) args.Add("--activate-claude");
        var result = Invoke(args.ToArray(), 120000, target);
        if (target != null && !result.ContainsKey("applicationPid")) {
            result["applicationPid"] = target.Id;
            result["applicationStartTicks"] = ticks.ToString();
        }
        var entry = new Record(result);
        entry["time"] = DateTime.Now.ToString("o");
        if (target != null) {
            entry["windowHandle"] = handle.ToString();
            entry["windowKind"] = kind;
        }
        // Repeated focus failures must not grow the report past the serializer limit.
        if (events.Count == MaxReportEvents) events.RemoveAt(0);
        events.Add(entry);
        Save();
        return result;
    }
    void Scan(Process target, long ticks, long main) {
        int pid = target.Id;
        var handles = RuntimeConsoleBridge.WindowHandles(pid);
        windows.Observe(pid, ticks, registryTicks, options.skipThrough, handles);
        foreach (long handle in handles) {
            if (!windows.Pending(handle, RuntimeConsoleBridge.WasApplied(handle))) continue;
            if (!Current() || target.HasExited) break;
            var classification = Invoke(new[] { "--classify-window", options.adapter[0], pid.ToString(), ticks.ToString(),
                handle.ToString(), main.ToString() }, 5000, target);
            if ((string)classification["state"] != "WindowClassified") continue;
            string kind = (string)classification["kind"];
            if (!windows.Eligible(handle, kind) || !RuntimeConsoleBridge.MaySchedule(handle, pid, kind, options.activate)) continue;
            if (!Current() || target.HasExited) break;
            Console.WriteLine(json.Serialize(new { state = "LoadingLanguage", applicationPid = pid, windowKind = kind }));
            var result = Apply(target, ticks, handle, kind);
            string state = windows.Complete(handle, (string)result["state"], Object.Equals(result["scriptSubmitted"], true));
            Console.WriteLine(state == "WaitingForClaude" ? json.Serialize(new { state, applicationPid = pid }) : json.Serialize(result));
        }
    }
    void Poll() {
        var processes = RuntimeConsoleBridge.ClaudeProcesses();
        try {
            Process candidate = null;
            foreach (var process in processes) {
                try {
                    if (process.MainWindowHandle == IntPtr.Zero) continue;
                    var source = process.MainModule.FileName;
                    if (!String.Equals(source, options.adapter[0], StringComparison.OrdinalIgnoreCase)) {
                        if (source != otherSource) {
                            otherSource = source;
                            Console.WriteLine("{\"state\":\"SourceChanged\"}");
                        }
                        continue;
                    }
                    if (candidate != null) return;
                    candidate = process;
                } catch (InvalidOperationException) { } catch (System.ComponentModel.Win32Exception) { }
            }
            if (candidate == null) return;
            long ticks;
            try { ticks = candidate.StartTime.ToUniversalTime().Ticks; }
            catch (InvalidOperationException) { return; } catch (System.ComponentModel.Win32Exception) { return; }
            Scan(candidate, ticks, candidate.MainWindowHandle.ToInt64());
        } finally { foreach (var process in processes) process.Dispose(); }
    }
    int Run() {
        if (!options.watch) {
            Console.WriteLine(json.Serialize(Apply(null, 0, 0, null)));
            return 0;
        }
        if (options.parentId > 0) parent = Process.GetProcessById(options.parentId);
        using (parent)
        using (var mutex = new Mutex(false, options.mutex)) {
            bool owned = false;
            try {
                try { owned = mutex.WaitOne(6000); } catch (AbandonedMutexException) { owned = true; }
                if (!owned) return 32;
                if (!Current()) return 33;
                Console.WriteLine("Watching original Claude. Stop file: " + stopFile);
                var clock = Stopwatch.StartNew();
                while ((parent != null || clock.Elapsed.TotalSeconds < options.seconds) && Current()) {
                    Poll();
                    Thread.Sleep(1000);
                }
            } finally { if (owned) mutex.ReleaseMutex(); }
        }
        return 0;
    }
    public static int Start(string encoded) {
        var watcher = new RuntimeWatcher(json.Deserialize<Settings>(Encoding.UTF8.GetString(Convert.FromBase64String(encoded))));
        try { return watcher.Run(); }
        finally {
            watcher.report["finishedAt"] = DateTime.Now.ToString("o");
            watcher.Save();
        }
    }
}
