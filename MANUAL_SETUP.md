# OfferPath Bid Pilot Windows setup

Use this guide for a new operator on a separate Windows account or computer. For an authorized operator adding another applicant to an existing installation, start at step 4.

## 1. Prepare a clean workspace

Use a clean copy of the application source from the same release. Keep this layout in a permanent folder, for example `C:\OfferPath`.

```text
C:\OfferPath\
  OfferPath-bid\
    auto_bid\
      extension\manifest.json
      install_host.py
      NativeHostLauncher.cs
      setup\BidPilot.ico
      host.py
      requirements.txt
      ...remaining source files...
    ref\
  Profile\
  Job Applications\
  Resumes\Attachments\
```

Start with empty applicant folders and an empty ref folder. Exclude the previous operator's data, databases, logs, browser profiles, credentials, host-build, local environments, application history, reports and applicant files. Chrome profiles on one Windows account can share applicant files and the companion database. Use separate Windows accounts and separate workspaces for independent operators.

## 2. Install dependencies

Use Windows x64, Chrome, Python 3.13 x64 with the Python launcher, and Codex CLI. The installer checks for a real codex.exe even if you plan to use Claude Code or Ollama later. Use the operator's own provider account. Open PowerShell in the new workspace.

```powershell
Set-Location C:\OfferPath\OfferPath-bid\auto_bid
Get-Command codex.exe
Test-Path "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
py -3.13 -m venv .\data\venv
.\data\venv\Scripts\python.exe -m pip install -r .\requirements.txt
.\data\venv\Scripts\python.exe -m pip check
```

Stop if the compiler check returns False or dependency installation fails. Install the missing Windows .NET Framework compiler or resolve the reported dependency error first.

## 3. Connect Chrome

1. Open `chrome://extensions`, enable Developer mode, click **Load unpacked**, and choose `C:\OfferPath\OfferPath-bid\auto_bid\extension`.
2. Copy the 32-character ID shown on the extension card. Repeat in each intended Chrome profile using the same folder.
3. Run the following from the same PowerShell directory. Replace the example placeholders with actual IDs. Omit the second argument for one ID.

```powershell
.\data\venv\Scripts\python.exe -B .\install_host.py FIRST_EXTENSION_ID SECOND_EXTENSION_ID
```

If Codex is outside PATH, append `--codex-exe "C:\actual\path\codex.exe"`. The installer builds the launcher and registers it for the current Windows user. Chrome starts the companion on demand. Pin OfferPath Bid and open **Apply**. If the connection fails, check the ID, executable paths and Windows account, rerun registration, then reload the extension. Repeat registration after moving the workspace.

## 4. Add an applicant

Replace Alex Example everywhere with the exact applicant name. Save files as UTF-8 Markdown, with no extra .txt suffix. Use only confirmed answers. Leave unknown answers empty.

**Profile\Alex Example.md**

```markdown
# Alex Example

## Personal Information

| Field | Value |
| --- | --- |
| Full name | Alex Example |
| Email | alex@example.com |
| Phone | |
| Address | |
```

Replace the example email with the email on the approved PDF. Enter the complete U.S. address in the format `street, city, ST 12345`. Include relevant experience, education and skills below the table if available.

**Resumes\Attachments\Alex Example.pdf**

Use the approved, readable PDF up to 10 MiB. A text-based PDF makes contact extraction easier. Match the filename exactly in the next file.

**Job Applications\Alex Example - Application.md**

```markdown
---
type: job-application
profile: "[[Alex Example]]"
resume: "[[Alex Example.pdf]]"
---

# Alex Example - Application

## Application Answers

| Question | Answer |
| --- | --- |
| Currently authorized to work lawfully in the United States | |
| Currently authorized to work for all employers in the United States on a full-time basis | |
| Requires U.S. employment visa sponsorship now or in the future | |
| Spoken languages | |
| English proficiency | |
```

Only if the applicant confirms a shared address, add the exact sentence `My mailing address and residence are the same.` on its own line below the table. If the addresses differ, review mailing fields manually. Confirm eligibility, sponsorship and language answers individually. Some fallback rules assume U.S. authorization or no sponsorship. Test those questions in Single mode before enabling Auto, especially for applicants with different answers.

## 5. Verify before enabling Auto

1. Close and reopen the panel. Select the applicant. If **needs setup** appears, check full name, email, matching PDF email, exact links and PDF readability.
2. In **Settings → Drafting provider**, choose the operator's configured provider. Test the connection where available and save with **Done**.
3. In **Single → Queue**, paste one authorized Greenhouse, Lever or Ashby posting and click **Prepare application**. This can populate a real employer form. Leave Submit untouched during testing.
4. Inspect the actual form after it settles. Check applicant name, email, phone, attached PDF, address, city, state, ZIP, country, language, work authorization and sponsorship. Check reversed wording such as working without sponsorship. Review questions that are absent from the test form separately.
5. Repeat in each profile. Confirm the correct applicant and queue before switching windows. Resolve discrepancies before proceeding. Readiness only checks basic source consistency.
6. With the applicant's permission to submit, select **Auto**, choose one concurrent job initially and approve submission in that window. Auto can submit real applications. Review results before increasing to five jobs. Check **Verify submission** before retrying any uncertain application.

## 6. Optional collection and updates

Start with pasted links. For collection, use **Scrape**, select the correct applicant, configure filters and verify a small batch before handing jobs to Apply. Review [HiringCafe instructions](HIRINGCAFE.md) for source-specific limits.

After extension changes, reload the extension in each Chrome profile. When updating code, keep the operator's private data and applicant folders separate from the source distribution. Back up the workspace before migrating it.
