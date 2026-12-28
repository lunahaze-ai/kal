# OfferPath Bid Pilot · Windows quick start

**For a new operator** • Windows 10 or 11 x64, Google Chrome and a separate Windows account for each independent operator.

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

## Transfer applicants between laptops (v0.5.294)

Use Pilot v0.5.294 on both laptops. The installer is for a fresh Windows account and does not upgrade a previous installation. On an unpacked development copy, reload the updated extension and reopen Extension options.

1. In Chrome, open Extensions → Manage extensions → OfferPath Bid Pilot → Details → Extension options.
2. Save any pending edits. Choose **Export applicants**, check the names, and enter a unique password of at least 12 characters twice. Choose **Download encrypted file**.
3. Move the downloaded .pilot file privately. Give the recipient the password separately. There is no password recovery.
4. On the receiving laptop open the same page, choose **Import applicants**, select the file, enter the password and choose **Review file**. Select the people to add. On a fresh workspace review and confirm the shared answers. Existing profiles are skipped. If shared answers are already configured, different incoming values become individual overrides.
5. Review import results, contact details, professional links and the approved PDF. Verify one form in Single mode before using Auto.

Transfers contain the applicant editor fields, approved PDFs, shared answers and individual overrides, including custom answers. They exclude free-form notes outside the editor, learned answer history, job lists, queues, application history and account credentials. Transfer files are limited to 96 MiB. Split large groups into smaller batches.
