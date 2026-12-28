# OfferPath Bid Pilot · Windows quick start

**For a new operator** • Windows 10 or 11 x64, Google Chrome and a separate Windows account for each independent operator.

## Updating an existing Windows installation

See the [one-time upgrade guide](Pilot-One-Time-Upgrade.txt). For versions before v0.5.296, back up your profiles, close Chrome, run the new installer once and select **Update Pilot**. Open Chrome again. The extension keeps its folder and identity.

Installed copies check for stable releases on GitHub every six hours when Chrome is running and Pilot is idle. Close Pilot panels and applicant settings after use. Allow a few idle minutes for activation. Only compatible application files are updated. Runtime, permissions and development checkouts require separate handling. See [Windows setup](Pilot-Windows-Setup.txt).

## Fresh setup on another Windows account

Sign in to that Windows account and close Chrome. If **Fresh Pilot setup** appears after you select **Install Pilot**, verify the account name. Choose **Yes** to start empty and switch all Chrome profiles on that Windows account to the new companion. Previous files stay in place. If you see **Update Pilot**, choose **Fresh installation** to start empty. Close Chrome first and confirm the Windows account. Setup moves the previous folder to a dated backup in %LOCALAPPDATA%. Keep it private. Chrome preferences may remain. **Update Pilot** keeps your active data.

## Install once

1. Open **OfferPathPilotSetup.exe** from a trusted source. Select **Install Pilot**. The installer includes Python and the companion. It registers the companion for the current Windows account.
2. Leave Setup open. In Chrome, enter `chrome://extensions` in the address bar.
3. Turn on **Developer mode** and choose **Load unpacked**. Paste the folder path that Setup copied into the folder picker and choose **Select Folder**. Use **Copy extension folder again** if needed.
4. Pin **OfferPath Bid Pilot** from Chrome’s extensions menu. Setup ends here. Repeat steps 2–4 for another Chrome profile on the same account, using the same folder.

This build is unsigned and distributed outside the Chrome Web Store. Follow your organization's installation rules. If Chrome blocks developer extensions, ask your administrator for a supported deployment. Do not turn off operating system protections.

## Collect links without an applicant

Close the applicant setup tab. Open Pilot on JobRight and choose **Scrape**. Under **Save to**, use **Local inbox** and choose **Start collecting**. Use **Copy links** for each filtered category. See [the second-laptop guide](Pilot-Windows-Setup.txt) for setup and transfer instructions.

## Add a person

1. Use the applicant page that opens automatically or go to **Extensions → OfferPath Bid Pilot → Details → Extension options**.
2. On first use, review **Global Answers** and confirm them once for this workspace. Leave uncertain fields blank. To change them later, use **Apply → Settings → Global Answers**.
3. Select **Add applicant**. Choose a readable PDF up to 10 MiB and enter the U.S. mailing address shared with the home address. Review the suggested name, email and phone. If extraction misses a required detail, expand Contact details and correct it. Keep scanned PDFs and applicants with different home and mailing addresses under manual review.
4. Review the optional LinkedIn, GitHub, website and portfolio links. Expand **Global Answers** and check **Override** beside any answer that differs for this applicant. Clear the override to restore inheritance. Save the applicant.
5. Individual custom answers supersede shared custom answers for matching questions. Use custom answers for additional questions only. Use the built-in settings for salary, authorization, availability and preferences. Annual salary questions asking for one amount use the lower bound. Previously prepared applications should be refreshed after changes.

## Check the first application

Open the extension and select **Apply**. Select the applicant and **Single** mode. Under **Queue**, paste an approved Greenhouse, Ashby or Lever link. Select **Prepare application**. Check the actual employer form and attached résumé. During testing, leave Submit untouched.

**Auto can submit real applications.** Enable it only after reviewing the results and receiving permission for that applicant. Begin with one job at a time. Model drafting is optional and starts off for new installations. To use it, configure your own provider under **Settings**.

## Local data

Profiles, PDFs and queue history are stored under `%LOCALAPPDATA%\OfferPathPilot`. Chrome profiles on this Windows account share those files. Protect the folder and its backups. Never distribute a populated installation folder. Share the original installer and these instructions.

If the panel reports a disconnected companion, rerun Setup on the same account and reload the extension. Setup refuses to replace a different registered Pilot installation. For a separate operator, use a fresh Windows account.

## Personal backups and moving to your own laptop

Use **Backup Applicants** to keep a private copy of your profiles. Use **Restore Applicants** to recover missing profiles on this laptop or move them to another laptop you own. Keep both the backup and password private. Changes do not sync between laptops.

1. Open `chrome://extensions` and choose **OfferPath Bid Pilot > Details > Extension options**.
2. Save edits and confirm Global Answers. Under **Personal backups**, choose **Backup Applicants**, select profiles, enter a unique password of at least 12 characters twice and choose **Download encrypted backup**.
3. Keep the `.pilot` file on a private encrypted drive. Save the password separately. Pilot cannot recover it.
4. On your own laptop, open **Extension options > Restore Applicants**, select your backup, enter the password and choose **Review backup**. Choose the profiles to restore. Existing profiles are skipped.
5. Review the Global Answers if prompted. Choose **Confirm answers and restore** or **Restore selected**. Check the restored profiles and PDFs in Single mode before using Auto.

See the [personal backup and restore guide](Pilot-Applicant-Backup-Restore.txt) for included data, limits and how existing answers are handled. Backups from v0.5.294 still work.
