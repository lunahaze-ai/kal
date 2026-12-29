## Device pairing and Update now

- Fixed a Cloudflare 1010 rejection during Connect this PC. Pilot now distinguishes network blocks from account and workspace errors.
- Use OfferPath 5.4.1 to expire unfinished pairing attempts. Open Apply > OfferPath sync > Connect this PC and confirm your workspace. Pair only on a trusted Windows account. All its Pilot browsers can sync after sign-out. Revoke access in OfferPath Settings > Bid Pilot > Connected devices.
- Use Apply > OfferPath sync > Update now to check for future releases immediately. After a verified download, finish active jobs and close Pilot panels in all profiles. Leave Chrome running for a few idle minutes.

## Windows setup

Download **OfferPathPilotSetup.exe**. Existing users should choose **Update Pilot** to preserve local data. See the attached setup, upgrade and backup guides.

Microsoft Defender reported no threats in this installer during the release scan. The isolated setup smoke test and update from v0.7.0 passed. Verify downloads using SHA256SUMS.txt.
