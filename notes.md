## Security notice
Version 0.5.300 was withdrawn after Microsoft Defender flagged the installer as Trojan:Win32/Wacatac.B!ml. Do not run or restore that installer. The original detection has not been confirmed as a false positive. If you ran it, review Windows Security and perform a full scan.

## Windows x64 replacement
Rebuilt in a separate directory with fresh CPython 3.13.18 (20261215) and hash-locked dependencies. Local Microsoft Defender scans of this unsigned installer and unpacked files reported no threats with definitions 1.469.12.0. These results are not a guarantee. Keep antivirus enabled and stop if any alert appears. The updated client rejects the withdrawn version and installer hash.

Download OfferPathPilotSetup.exe and verify it against SHA256SUMS.txt. Back up profiles and close Chrome before selecting Update Pilot. Existing installs retain their runtime and local data. Users upgrading from 0.5.298 or earlier should upgrade manually and review the new Chrome permission. For managed applicants sign in to [Settings → Bid Pilot](https://app.offerpath.bid/settings#pilot) as an admin.