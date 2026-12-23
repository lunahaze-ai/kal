using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

internal static class NativeHostLauncher
{
    private static int Main(string[] args)
    {
        try
        {
            string binary = Process.GetCurrentProcess().MainModule.FileName;
            string[] configuration = File.ReadAllLines(Path.ChangeExtension(binary, ".txt"));
            if (configuration.Length < 4 || args.Length == 0 ||
                Array.FindIndex(configuration, 3, id => args[0].TrimEnd('/') == "chrome-extension://" + id) < 0)
            {
                return 1;
            }

            var start = new ProcessStartInfo(configuration[0], "-B \"" + configuration[1] + "\"");
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.EnvironmentVariables["AUTO_BID_CODEX_EXE"] = configuration[2];
            using (var child = Process.Start(start))
            {
                Task input = Task.Run(() =>
                {
                    using (Stream source = Console.OpenStandardInput())
                    using (Stream destination = child.StandardInput.BaseStream)
                    {
                        Relay(source, destination);
                    }
                });
                using (Stream destination = Console.OpenStandardOutput())
                {
                    Relay(child.StandardOutput.BaseStream, destination);
                }
                child.WaitForExit();
                if (input.IsFaulted) return 1;
                return child.ExitCode;
            }
        }
        catch (Exception)
        {
            Console.Error.WriteLine("Auto Bid could not start its local host.");
            return 1;
        }
    }

    private static void Relay(Stream source, Stream destination)
    {
        byte[] buffer = new byte[16384];
        int length;
        while ((length = source.Read(buffer, 0, buffer.Length)) != 0)
        {
            destination.Write(buffer, 0, length);
            destination.Flush();
        }
    }
}
