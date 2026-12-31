<h1 align="center">ProjeBan | پروژه‌بان</h1>

<p align="center"><b>All your projects and tasks on your own phone — Persian-first, no account, no server — with Claude working alongside you when you want it.</b></p>

<p align="center"><b>English</b> · <a href="README.md">فارسی</a></p>

<p align="center">
  <img alt="Status: beta" src="https://img.shields.io/badge/status-beta-orange">
  <img alt="Android" src="https://img.shields.io/badge/Android-3DDC84?logo=android&logoColor=white">
  <img alt="Flutter" src="https://img.shields.io/badge/Flutter-02569B?logo=flutter&logoColor=white">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-64%20tools-6E56CF">
  <img alt="By Toraj Mohseni" src="https://img.shields.io/badge/by-Toraj%20Mohseni-blue">
</p>

![Dashboard: projects with progress, current phase and stuck tasks](assets/dashboard.jpg)

ProjeBan is a Persian project manager for Android that runs entirely on your own phone: no account, no server, no internet needed. You break a project into phases, tasks and subtasks, progress is calculated for you, and deadlines stay in front of you with Jalali (Persian calendar) dates and reminders. If you work with Claude, the in-app assistant and the MCP server connect Claude Code, Claude Desktop and Cursor to your projects so they can move work forward — always with your approval.

**[Download the latest release](https://github.com/ersan0874/projeban-releases/releases/latest)** — installation is covered in [Quick start and install](#quick-start-and-install).

Built by [Toraj Mohseni](https://torajmohseni.ir). This repository is where app releases are published; the source code is private and is not published here.

## ProjeBan is completely free

ProjeBan's server, Android app and iOS app are all completely free, and their releases are published right here in [Releases](https://github.com/ersan0874/projeban-releases/releases). Download and use them — no subscription, no payment.

The other two apps in the "Ban" family are enterprise products, delivered privately for each company under a separate contract:

- **[Instaban](https://github.com/ersan0874/instaban-showcase)** — company Instagram management: scheduling, DMs, comments and stats
- **[Moshtariban](https://github.com/ersan0874/moshtariban-showcase)** — company customer management (CRM): files, follow-ups and sales reports

## Table of contents

- [Features](#features)
- [Quick start and install](#quick-start-and-install)
- [How to use it](#how-to-use-it)
- [MCP connection](#mcp-connection)
- [Gallery](#gallery)
- [Technology and architecture](#technology-and-architecture)
- [Privacy and security](#privacy-and-security)
- [Status and roadmap](#status-and-roadmap)
- [FAQ](#faq)
- [Why the code is not public](#why-the-code-is-not-public)

## Features

| Feature | What it does for you |
|---|---|
| Project → phase → task → subtask | Every project breaks into small steps, and the progress percentage is calculated from completed work — no manual numbers |
| Offline, no account | Everything lives on your phone; no sign-up, no server, no internet |
| Task timer | Time each task and see how long it really took |
| Jalali deadlines and reminders | Due dates use the Persian calendar, with reminders before things run late |
| Today planner | See today's tasks in one place and plan your day from there |
| Ideas | An idea that pops up mid-work is captured on the spot and can later become a project |
| Work and personal tabs | Company work and personal life never get mixed up |
| "Stuck" flag | A task waiting on someone or something is marked so it does not get lost among the rest |
| Search | Find any project or task with a few letters |
| Backup and restore | Export a backup file of all your data and restore it whenever you like |
| Password vault | Passwords and sensitive details are kept with AES-256 encryption and fingerprint unlock |
| Claude AI assistant | Say or type what you want, in Persian; the assistant shows its plan as a checklist and only acts after you approve it |
| In-phone and cloud MCP servers | Claude Code, Claude Desktop and Cursor connect straight to your projects; see [MCP connection](#mcp-connection) |

## Quick start and install

1. Download the APK from the [latest release](https://github.com/ersan0874/projeban-releases/releases/latest).

2. If you want to be sure the file arrived intact and untouched, compare its SHA256 fingerprint with the value published on that release page.

3. Open the file and confirm the install. Since the app does not come from Google Play, Android may ask once for permission to install from this source; allow it.

4. Open the app and create your first project. There is no account or sign-up.

**Updating:** install the new version over the old one; your data stays in place and there is no need to uninstall first. For extra peace of mind, take a backup before updating.

## How to use it

1. **Create a project and break it down** — split it into phases, write tasks for each phase, and break big tasks into subtasks. The progress percentage updates itself.

2. **Give every task a deadline** — pick a Jalali date and a reminder; mark anything blocked with the "stuck" flag.

3. **Plan your day with the Today planner** — check today's tasks in the morning, run the timer on each one, and see how far you got by the end of the day.

4. **Keep ideas and passwords in place** — ideas in their own section, passwords in the fingerprint-protected vault.

5. **Ask the Claude assistant for help** — speak or type in Persian; the assistant first shows a checklist of what it plans to do and only touches your data after you approve.

## MCP connection

ProjeBan offers two ways to connect AI tools:

- **MCP server inside the phone:** with your phone and computer on the same Wi-Fi, you switch the server on inside the app and connect Claude Code, Claude Desktop or Cursor using the token the app gives you. Your data never leaves the phone, and you can switch the server off or change the token at any time.
- **Cloud MCP server with 64 tools:** for reaching your projects remotely, without the phone. Setup and the full tool list are in [mcp-server/README.md](mcp-server/README.md).

Either way, access requires your token; without it, nobody reaches your data.

## Gallery

> Web version screenshots with demo data:

![A project page: phases and tasks with checkmarks and dates](assets/main.jpg)

*A project page: phases and tasks with checkmarks and dates*

![Weekly report: this week's calendar with done and planned work](assets/stats.jpg)

*Weekly report: this week's calendar with done and planned work*

![Dashboard on mobile](assets/mobile.jpg)

*Dashboard on mobile*

![Project screen](docs/screenshots/2-project.png)
*Project screen — phases, tasks and progress percentage at a glance*

![Task screen](docs/screenshots/4-task.png)
*Task screen — subtasks, Jalali deadline, timer and the "stuck" flag*

![Today planner](docs/screenshots/6-today.png)
*Today planner — today's tasks and planning the day from one place*

![Ideas](docs/screenshots/5-ideas.png)
*Ideas — capture an idea quickly before it slips away*

![Password vault](docs/screenshots/10-vault.png)
*Vault — passwords protected with AES-256 and fingerprint*

![AI assistant](docs/screenshots/7-assistant.png)
*Claude assistant — ask in Persian, by voice or text*

![Assistant approval checklist](docs/screenshots/8-assistant-plan.png)
*Approval checklist — the assistant shows its plan first and acts only after you approve*

![MCP server](docs/screenshots/11-mcp.png)
*In-phone MCP server — Claude Code, Claude Desktop and Cursor connect with a token*

## Technology and architecture

The app is built with Flutter for Android and is offline-first: data is stored on the phone itself and no server is needed for everyday use. The vault is kept separate with AES-256 encryption and fingerprint unlock. The AI assistant and the MCP server are a layer on top of the same data, and they only touch it with your token and approval.

```mermaid
flowchart LR
    A[ProjeBan on your phone] --> B[(Data on the phone)]
    A --> C[AES-256 vault]
    D[Claude assistant] -. with your approval .-> A
    E[Claude Code, Desktop, Cursor] -. MCP and token .-> A
```

## Privacy and security

| Topic | How it works |
|---|---|
| User account | None; the app works without sign-up |
| Where data lives | On your own phone; it is not sent to a server for everyday use |
| Internet | Not needed for projects and tasks; only the AI assistant and the cloud MCP server need a connection |
| Password vault | AES-256 encryption with fingerprint unlock |
| MCP connection | Token required; the in-phone server works on your own Wi-Fi and can be switched off at any time |
| AI assistant | Shows a checklist before any change and waits for your approval |
| Backup | The backup file is yours to keep wherever you like |

## Status and roadmap

- **Status:** beta; published as an APK from this repository and in daily use.
- **Next:** a more capable assistant and MCP toolset, plus fixes for issues found during the beta. Send suggestions and bug reports through my personal site.

## FAQ

**Do I need an account or internet to use it?**
No. Projects, tasks, the timer and the vault all work fully offline on your phone. Internet is only needed for the Claude assistant and the cloud MCP server.

**Where is my data stored?**
On your own phone. With backup you can export your data file and restore it on another phone.

**How do I update?**
Download the new APK from [Releases](https://github.com/ersan0874/projeban-releases/releases/latest) and install it over the previous version; your data stays. Take a backup first for peace of mind.

**How do I know the downloaded file is intact?**
Compare the file's SHA256 fingerprint with the value published on that release page; if they match, the file arrived untouched.

**Does the AI assistant change things without my permission?**
No. It first shows a checklist of what it plans to do and only acts after you approve.

**What is MCP good for?**
If you work with Claude Code, Claude Desktop or Cursor, they can see your projects and tasks directly and update them with your token — no need to re-explain where things stand every time.

**Are the vault passwords safe?**
They are encrypted with AES-256 and unlocked with your fingerprint. Still, keep a backup: if the phone is lost, the backup is the only way back.

## Why the code is not public

ProjeBan's source code is private and is not published in this repository. Only ready-to-install app releases (APK) and the MCP connection guide are published here, so anyone can download and use the app.

If your company or team wants a similar Persian tool — project management, an internal panel, or AI connected to your own system — it is built by [Toraj Mohseni](https://torajmohseni.ir); message me through my personal site: [torajmohseni.ir](https://torajmohseni.ir)

And if you just want to get your work organised right now: **[Download ProjeBan from Releases](https://github.com/ersan0874/projeban-releases/releases/latest)**
