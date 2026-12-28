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
    void copy() {
        Clipboard.SetText(Path.Combine(app(root),"extension"));
        body.Text="The extension folder path is on your clipboard.\n\n1. In Chrome, open chrome://extensions and enable Developer mode.\n2. Click Load unpacked. Paste the path into the folder box and select it.\n3. Open OfferPath Bid Pilot and choose Scrape for links only.\n\nRepeat in each Chrome profile. No extension ID is needed.";
    }
    Setup() {
        Text="OfferPath  •  Pilot setup"; ClientSize=new Size(570,318);
        Font=new Font("Segoe UI",10); BackColor=Color.White; StartPosition=FormStartPosition.CenterScreen;
        FormBorderStyle=FormBorderStyle.FixedDialog; MaximizeBox=false;
        Controls.AddRange(new Control[]{title,body,action});
        title.Text="Set up OfferPath Bid Pilot";
        body.Text="Install the companion, Python and the Chrome extension files for this Windows account. Pilot checks GitHub for stable updates when idle.\n\nChrome will ask you to load the extension once per profile.\n\n"+root;
        bool upgrading=Directory.Exists(root);
        if(upgrading) {
            title.Text="Update OfferPath Bid Pilot";
            body.Text="Close Chrome before updating. Pilot keeps your profiles, queues and answers. After this upgrade, Pilot checks GitHub for stable updates automatically.";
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
                    body.Text="Reopen Chrome. Pilot checks for stable updates every six hours while idle. Your existing profiles and queues remain in place.";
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
