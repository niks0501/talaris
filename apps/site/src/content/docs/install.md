---
title: "Install and first open"
group: Begin
order: 2
lead: "Offline transcription for Windows 11 sets itself up in a few small steps, with a practice interview ready when you are."
---

<!--store-->

1. Open Talaris. The speech files that turn sound into text are a separate download.
2. Press **Test** and say a few words. Talaris answers **Talaris hears you** or **No sound yet**.
3. On **Speech files**, press **Download** for **Fast** (488 MB) and, if you want it, **More accurate** (574 MB). Your browser downloads them from huggingface.co. Then press **Add file** and pick each one. Talaris checks it and keeps its own copy, so you can delete the download. Press **Later** to do this another time, under **Speech files** in **Settings**. Recording works meanwhile.
4. With both added, choose **Fast** or **More accurate** on **How should Talaris listen?** You can change it later.
5. Add **My words**, or press **Later**.

> [!warn] Before you uninstall, [back up your interviews](../files/#the-windows-package). Removing Talaris deletes interviews kept in the app’s Windows package folder.

## Where to find it afterwards

Talaris lives beside the clock, in the Windows tray. Press <kbd>Ctrl+Shift+Space</kbd> to show or hide it from any app.

## What your PC needs

| Need | Detail |
| --- | --- |
| Windows | Windows 11, 64-bit |
| Free space | About 91 MB for the installed app alone. Allow 2.3 GB while adding both speech files, or about 1.2 GB after you delete the downloads |
| Microphone | Only for recording. Audio files work without one |
| Internet | To download Talaris and the speech files, and if you choose Ask AI |

## Try an alpha test build

For technical testers. An alpha is an early, unsigned build, listed under [GitHub pre-releases](https://github.com/niks0501/talaris/releases). If none is listed, there is nothing to try yet. It is not the released Talaris, and Windows names it Talaris Preview.

> [!warn] Use made-up interviews only, never a real participant's recording. Windows cannot tell who published this build, installing needs an administrator and can affect every user of the PC, and the app is not sandboxed. Uninstalling deletes its interviews, settings and speech files, and a recovery key cannot bring the interviews back.

If you tried an earlier test build, save any recording and close it first. A newer one can repair or encrypt the older test files. Never force an uninstall or a downgrade.

1. Download the `.msix` file from the pre-release.
2. In PowerShell, in that folder, run `Get-FileHash .\the-file.msix` and compare the result with the SHA-256 on the pre-release page. Stop if they differ.
3. In PowerShell as administrator, run `Add-AppxPackage -Path .\the-file.msix -AllowUnsigned`.
4. Add the speech files with the steps above.

A newer alpha installed the same way keeps your test data. Talaris does not update itself.
