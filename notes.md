## Windows update safety

- v0.7.1 was withdrawn after a reported antivirus warning. The specific warning could not be reproduced or diagnosed. Do not run or restore the withdrawn installer.
- Starting with v0.7.2, Pilot rejects the withdrawn version and installer digest. Staged updates must still match the latest public GitHub release before installation. Failed checks discard the staged package and schedule a retry.
- The release build checks the embedded archive and scans both its expanded contents and the installer with Microsoft Defender. Neither scan reported a threat on the build machine. The isolated setup smoke test and upgrade from v0.7.0 passed.

Download **OfferPathPilotSetup.exe** and choose **Update Pilot** to keep existing data. The installer is unsigned. Check SHA256SUMS.txt and keep Windows protections enabled. If you receive a warning, stop and record the detection name, time and affected file.
