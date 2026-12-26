---
title: "Files and storage"
group: Help
order: 20
lead: "Your interviews are kept in one folder on your PC, encrypted, and they are yours."
---

| What | Where |
| --- | --- |
| Interviews | %LOCALAPPDATA%\Talaris\jobs |
| Speech files | %LOCALAPPDATA%\Talaris\models |
| Settings | %LOCALAPPDATA%\Talaris\settings.json |

Choose **Open interviews folder** from the tray menu to see them.

## The Windows package

If you installed Talaris from the Microsoft Store or as a Windows package, Windows may keep the Talaris folder somewhere else, inside the app’s own folder under %LOCALAPPDATA%\Packages. It does so unless %LOCALAPPDATA%\Talaris was there before you installed. A test package built from the source code never uses that folder: its folder is named Talaris.LocalTest.

**Open interviews folder** opens a folder named jobs, wherever it is kept. The folder that jobs is in is the one this page calls the Talaris folder.

Removing a packaged Talaris deletes a Talaris folder kept that way, with your interviews in it. Copy what you want to keep first.

Talaris encrypts your saved interviews, your settings and your **My words**, so their files do not open outside Talaris. Files you save or copy elsewhere, and anything on the clipboard, are not encrypted. Someone who uses your signed-in Windows account can still reach your interviews, so lock your PC.

## If Windows is reset

A reset, or a move to another PC or account, can erase the Talaris folder or leave it locked. Do two things before that happens:

1. In **Settings** under **Storage**, choose **Recovery key**, then **Make a recovery key**. Keep it on paper or a USB drive, not on this PC.
2. Copy the interviews you cannot lose to another drive, with **Copy interview to a folder** or your saved Word files.

| What you have | What you get back | How |
| --- | --- | --- |
| Copies saved elsewhere | Everything in them | Open them. To put an interview back, close Talaris and paste its copied folder into the jobs folder |
| The locked Talaris folder and your recovery key | Your interviews, settings and My words | Open Talaris, type the key and choose **Unlock** |
| The locked Talaris folder, no key | Nothing for now | **Start fresh** moves it aside and keeps it, in case the key turns up |
| No folder and no copy | Nothing | A recovery key cannot bring back erased files |

For a new PC, close Talaris there, put your old **Talaris** folder in place of the new one, then open Talaris and unlock it with your key. If the new PC already has interviews, paste only the old interview folders into its jobs folder. **Storage** then shows them as locked, and the old key opens them.

After **Start fresh**, **Storage** shows the interviews you set aside. Your recovery key brings them back. Settings and My words stay in the folder that was set aside.

## Delete an interview

In Review, under **More**, **Delete interview** removes its recording, its text and its quotes. It cannot be undone. A name you typed in **My words** stays there until you remove it.

## Make a copy

**Copy interview to a folder** saves the sound and the text together. The copy is not encrypted, so anyone who has the folder can play and read it. Keep it somewhere your consent form allows.
