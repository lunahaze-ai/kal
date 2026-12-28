Windows x64 integration test for OfferPath 4.32.1. Deploy the matching server before testing Apply.

1. Back up local applicants and close Chrome. Run OfferPathPilotSetup.exe and choose Update Pilot for an existing account. Fresh installation starts a separate workspace.
2. Reload Pilot in Chrome and approve access to app.offerpath.bid. This permission change requires manual installation.
3. Open [Bid Pilot settings](https://app.offerpath.bid/settings#pilot) as an admin. Confirm answers, select an enabled mailbox and save a profile with a PDF up to 2 MB. Keep OfferPath open.
4. Refresh applicants in Pilot and start in Single mode. Check the matching inbox and enter any application verification code manually.

Managed profiles have separate queues. Existing local profiles and history stay on disk and do not automatically appear in Apply. Scraping and job links remain local. This prerelease does not replace the stable auto-update.
