using System;
using System.IO;
using System.IO.Compression;
using System.Drawing;
using System.Diagnostics;
using System.Reflection;
using System.Windows.Forms;
using System.Threading.Tasks;
using Microsoft.Win32;

class Setup : Form {
    static string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OfferPathPilot");
    const string key = @"Software\Google\Chrome\NativeMessagingHosts\com.offerpath.pilot";
    Label title = new Label {Left=26, Top=25, Width=540, Height=46, Font=new Font("Segoe UI",18,FontStyle.Bold)};
    Label body = new Label {Left=28, Top=82, Width=518, Height=152};
    Button action = new Button {Left=28, Top=244, Width=510, Height=44, FlatStyle=FlatStyle.Flat, BackColor=Color.RoyalBlue, ForeColor=Color.White};
    bool ready;
    static string app(string home) { return Path.Combine(home, "OfferPath-bid", "auto_bid"); }
    static void extract(string home) {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("pilot.zip"))
        using (var zip = new ZipArchive(stream,ZipArchiveMode.Read)) {
            zip.ExtractToDirectory(home);
        }
        configure(home);
    }
    static void configure(string home) {
        var start = new ProcessStartInfo(Path.Combine(home,"runtime","python.exe"),
            "-E -s -B configure.py") {WorkingDirectory=app(home),UseShellExecute=false,CreateNoWindow=true,RedirectStandardError=true};
        using(var p=Process.Start(start)) {
            var err=p.StandardError.ReadToEnd();
            p.WaitForExit();
            if(p.ExitCode!=0) throw new Exception("Component check failed. "+err);
        }
    }
    static string registration() {
        using(var old=Registry.CurrentUser.OpenSubKey(key)) {
            return old==null ? null : (string)old.GetValue("");
        }
    }
    static void install(string previous, bool upgrading) {
        string manifest=Path.Combine(app(root),"host-build","manifest.json");
        bool existing=Directory.Exists(root);
        if(existing!=upgrading || registration()!=previous)
            throw new Exception("Pilot setup changed. Close and reopen Setup.");
        if(existing && previous!=null && !string.Equals(previous,manifest,StringComparison.OrdinalIgnoreCase))
            throw new Exception("Two Pilot installations were found. Your files and registration have been preserved.");
        if(!existing) {
            Directory.CreateDirectory(root);
            var marker=Path.Combine(root,"setup-incomplete.txt");
            File.WriteAllText(marker,"Setup did not finish.");
            extract(root);
            File.Delete(marker);
        }
        if(!File.Exists(manifest) || File.Exists(Path.Combine(root,"setup-incomplete.txt")))
            throw new Exception("An incomplete installation exists at "+root+". Rename it before trying again. Your files are preserved.");
        if(existing) {
            string stage=Path.Combine(Path.GetTempPath(),"Pilot-"+Guid.NewGuid().ToString("N"));
            try {
                extract(stage);
                var start=new ProcessStartInfo(Path.Combine(stage,"runtime","python.exe"),
                    "-E -s -B pilot_update.py --upgrade") {WorkingDirectory=app(stage), UseShellExecute=false, CreateNoWindow=true};
                using(var child=Process.Start(start)) {
                    child.WaitForExit();
                    if(child.ExitCode!=0) throw new Exception("Upgrade could not finish. Close Chrome and try again. Your data is preserved.");
                }
            } finally {
                try { if(Directory.Exists(stage)) Directory.Delete(stage,true); } catch(IOException) {}
            }
        }
        if(registration()!=previous) throw new Exception("Pilot registration changed. Reopen Setup.");
        if(!existing && previous!=null)
            File.WriteAllText(Path.Combine(root,"previous-companion-path.txt"),previous);
        using(var k=Registry.CurrentUser.CreateSubKey(key)) k.SetValue("",manifest);
    }
    static void requireIdle() {
        int session=Process.GetCurrentProcess().SessionId;
        foreach(var name in new[]{"chrome","AutoBidHost"}) {
            foreach(var process in Process.GetProcessesByName(name)) using(process) {
                if(process.SessionId==session)
                    throw new Exception("Exit Chrome completely on this Windows account, then try Fresh installation again.");
            }
        }
    }

    static string startFresh(string previous) {
        requireIdle();
        if(!Directory.Exists(root) || (File.GetAttributes(root)&FileAttributes.ReparsePoint)!=0)
            throw new Exception("Cannot safely move this Pilot folder. No files were changed.");
        string stage=root+"-Staging-"+Guid.NewGuid().ToString("N");
        string backup=root+"-Backup-"+DateTime.Now.ToString("yyyyMMdd-HHmmss")+"-"+Guid.NewGuid().ToString("N").Substring(0,6);
        string manifest=Path.Combine(app(root),"host-build","manifest.json");
        try {
            extract(stage);
            if(previous!=null) File.WriteAllText(Path.Combine(stage,"previous-companion-path.txt"),previous);
            requireIdle();
            if(registration()!=previous) throw new Exception("Pilot registration changed. Reopen Setup.");
            Directory.Move(root,backup);
        } catch {
            try { if(Directory.Exists(stage)) Directory.Delete(stage,true); } catch(IOException) {}
            throw;
        }
        bool placed=false;
        try {
            Directory.Move(stage,root);
            placed=true;
            configure(root); // The launcher must reference its permanent location.
            if(registration()!=previous) throw new Exception("Pilot registration changed. Reopen Setup.");
            using(var k=Registry.CurrentUser.CreateSubKey(key)) k.SetValue("",manifest);
        } catch(Exception failure) {
            try {
                if(placed) Directory.Move(root,stage);
                Directory.Move(backup,root);
            } catch(Exception) {
                throw new Exception("Setup stopped. Your previous installation is preserved at:\n"+backup);
            }
            throw new Exception("Your previous Pilot folder was restored.\n"+failure.Message);
        }
        return backup;
    }

    void copy() {
        Clipboard.SetText(Path.Combine(app(root),"extension"));
        body.Text="The extension folder path is on your clipboard.\n\n1. In Chrome, open chrome://extensions and enable Developer mode.\n2. Click Load unpacked. Paste the path into the folder box and select it.\n3. Open OfferPath Bid Pilot and choose Scrape for links only.\n\nRepeat in each Chrome profile. No extension ID is needed.";
    }
    Setup() {
        Icon=System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Text="OfferPath  •  Pilot setup"; ClientSize=new Size(570,318);
        Font=new Font("Segoe UI",10); BackColor=Color.White; StartPosition=FormStartPosition.CenterScreen;
        FormBorderStyle=FormBorderStyle.FixedDialog; MaximizeBox=false;
        Controls.AddRange(new Control[]{title,body,action});
        title.Text="Set up OfferPath Bid Pilot";
        body.Text="Install the companion, Python and the Chrome extension files for this Windows account. Pilot checks GitHub for stable updates when idle.\n\nChrome will ask you to load the extension once per profile.\n\n"+root;
        bool upgrading=Directory.Exists(root);
        if(upgrading) {
            ClientSize=new Size(570,370);
            title.Text="Update OfferPath Bid Pilot";
            var fresh=new Button {Left=28,Top=300,Width=510,Height=44,Text="Fresh installation…",FlatStyle=FlatStyle.Flat};
            Controls.Add(fresh);
            fresh.Click+=async delegate {
                string previous=registration();
                string account=Environment.UserDomainName+"\\"+Environment.UserName;
                var choice=MessageBox.Show(this,
                    "Start with empty Pilot data for "+account+"?\n\n"+
                    "All Chrome profiles on this Windows account will use the new workspace. Other Windows accounts are unaffected.\n\n"+
                    "Your old installation, applicants, answers and queues will be moved to a private backup folder. Chrome preferences may remain.\n\n"+
                    "Close Chrome before continuing. Start fresh?",
                    "Confirm fresh installation",MessageBoxButtons.YesNo,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2);
                if(choice!=DialogResult.Yes) return;
                fresh.Enabled=action.Enabled=ControlBox=false;
                fresh.Text="Preparing fresh installation…";
                try {
                    string backup=await Task.Run(()=>startFresh(previous));
                    ready=true;
                    fresh.Visible=false;
                    title.Text="Fresh installation complete";
                    body.Text="Reopen Chrome and reload Pilot at chrome://extensions. If needed, choose Load unpacked and paste the extension folder path.\n\nYour previous installation is saved at:\n"+backup;
                    action.Text="Done";
                    var copyPath=new Button {Left=28,Top=300,Width=510,Height=44,Text="Copy extension folder path"};
                    copyPath.Click+=delegate {try { Clipboard.SetText(Path.Combine(app(root),"extension"));copyPath.Text="Folder path copied"; } catch(Exception e){MessageBox.Show(e.Message,Text);} };
                    Controls.Add(copyPath);
                } catch(Exception e) {
                    MessageBox.Show(this,e.Message,Text);
                    fresh.Text="Fresh installation…";
                } finally {fresh.Enabled=action.Enabled=ControlBox=true;}
            };
            action.EnabledChanged+=delegate {fresh.Enabled=action.Enabled; if(ready) fresh.Visible=false;};
            body.Text="Windows account: "+Environment.UserDomainName+"\\"+Environment.UserName+"\n\nUpdate Pilot keeps your data and adds access to app.offerpath.bid. Fresh installation starts empty with a backup. Close Chrome first.";
            action.Text="Update Pilot";
        } else action.Text="Install Pilot";
        action.Click+=async delegate {
            try {
                if(ready){if(upgrading) Close(); else copy();return;}
                string previous=registration();
                if(!upgrading && previous!=null) {
                    var choice=MessageBox.Show(this,
                        "Start fresh for "+Environment.UserDomainName+"\\"+Environment.UserName+"?\n\n"+
                        "This switches Pilot for all Chrome profiles on this Windows account. The old files stay in place. No applicants, answers or queues will be copied.\n\n"+
                        "Previous connection:\n"+previous+"\n\nClose Chrome first. Continue?",
                        "Fresh Pilot setup",MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2);
                    if(choice!=DialogResult.Yes) return;
                }
                action.Enabled=false;ControlBox=false;action.Text="Installing and checking components…";
                await Task.Run(()=>install(previous,upgrading));
                ready=true;
                if(upgrading) {
                    title.Text="Pilot is ready";
                    body.Text="Reopen Chrome and reload Pilot in chrome://extensions. Approve access to app.offerpath.bid. Your local data is preserved. Future compatible updates install when idle.";
                    action.Text="Done";
                } else {title.Text="Connect Chrome";action.Text="Copy extension folder again";copy();}
            } catch(Exception e){MessageBox.Show(e.Message,Text);action.Text=ready?"Copy extension folder":"Try again";}
            finally{action.Enabled=true;ControlBox=true;}
        };
    }
    [STAThread] static int Main(string[] args) {
        if(args.Length==2 && args[0]=="--test-extract" && !Directory.Exists(args[1])) {
            try { extract(Path.GetFullPath(args[1]));return 0; }
            catch(Exception e){Console.Error.WriteLine(e);return 1;}
        }
        Application.EnableVisualStyles();Application.Run(new Setup());return 0;
    }
}
