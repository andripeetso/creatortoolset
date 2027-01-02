# Creator Toolset for iPhone

The phone side of Creator Toolset: talk to your AI, get footage into the Media Library, watch your finals and read
your scripts while you film. It talks to any Creator Toolset server: the one on your own computer, your own server,
or a hosted one.

[Download on the App Store](https://creatortoolset.com/iphone) for iOS 17 or later, or [build from source](#build-and-test).
[Connect to your Mac or server](#connecting-a-computer) before you start.

## After you connect

The app follows your phone’s light or dark appearance. The five tabs show what your account can use.

- **Chats** opens first: the assistant's chats, one row each, with a badge when one asks you something. The round
  button starts a new chat. Replies are text only: a picture in a reply keeps its description, and the app never
  loads an address a reply names. A photo or video sent with a message goes into the workspace's Media Library by
  Upload's own road (one the library has already is not added again), and the reply waits until every file is ready:
  uploaded, and where the library blurs faces, copied to the main computer and blurred there. Each file says where
  it is ("Uploading · 40%", "Waiting for the main computer", "Blurring") and the reply what it waits for; one that
  failed says why, with Retry. The message can be sent and the app closed: the server starts the reply by itself. On
  an older server, and in a workspace whose Media Library is a plug-in's, a video goes up as the chat's own file.
  Which of the two is asked of the server as the upload begins, never guessed: with no connection the message waits,
  Queued, and nothing of it goes up. A file taken off in Upload's Activity before it was in marks its message Not sent.
- **Projects** groups your work by stage. Tap **Review** at the top or open **Tools → Review** to see every
  video in the workspace’s Review list. Search by name or filter by status. Tap a video to watch earlier versions,
  leave timed comments, approve it or request changes. Open a project to see its edits or read the **Script**
  beside the camera lens as you film. To start an edit, choose **New edit**, pick clips from Photos in order and
  tap **Start**. Uploads continue in the background. The server starts editing when it has all the clips.
- **Media** opens the Media Library. Tap **Upload** to pick clips from Photos. Transfers continue with the phone
  locked. With Live Activities enabled, the Lock Screen shows the upload stage, files left and progress.
  Each file counts equally, including files still in Photos. The last percent waits for server confirmation.
  iOS 26 and later can give the app extra time to prepare clips while locked. If you cancel that task or iOS
  ends its processing time, tap **Try again** in Activity to resume the paused uploads. Swiping the app away stops background transfers
  until you reopen it. If your server uses a plug-in for the Media Library, your clips go there with the same sign-in.
  A file the server holds for its blur says in Activity how far it is, as in a chat, until it is ready (read every 5
  seconds while it changes, up to a minute apart while it doesn't, and not at all once it failed, until Retry). A file to
  blur always goes up as it is, never as the phone's own 720p copy: the main computer needs the original.
- **Publish** shows finished work. Save a video to Photos, copy its post description, split it into stories,
  send it to the team or mark it published. With Media Library access, tap the calendar button to open Publisher.
  If Finals is off and Media Library is on, Publish opens Publisher directly.
- **Tools** includes **Upload media**, Story Splitter, Caption Studio and, on servers with the plug-in, Face Blur.
  You can also manage your account, computers, notifications, appearance, Wi-Fi-only uploads and Photos access here.

On a server with a plug-in for the AI Editor, each AI Editor edit is a card in Projects and opens its own thread, and the
phone registers for push (then it posts no notifications of its own, so nothing is told twice). Share → Creator
Toolset links your own post to its Workshop project or saves a link to the Analyzer, using the sign-in the app shares
through its keychain group.

## Connecting a computer

On first launch, tap **Create a free account** to [set up your account and get the Mac app](https://creatortoolset.com/download).
You can also **Send setup link to Mac**. Back on your iPhone, tap **Sign in** and choose the same Apple,
Google or GitHub account you used on your Mac. Keep the Mac app running. The iPhone looks for it automatically.
If your Mac doesn’t appear, check **Settings → Computers → Reach from anywhere** on your Mac.
Choose **Other ways to connect** for the scanner or address field. Later, use
**Tools → Computers → Add a computer**.

- **Sign in** with the same account as your Mac to find computers connected to it.
- **Scan a code.** In the Mac app, choose **Start another way → From my phone** on first launch or
  **Settings → Computers → Create link** later. For a local Mac, keep the app running, join the same Wi-Fi
  and choose **Turn on Network access** if offered. Scan the QR code in the iPhone app and connect.
  If you used Camera and the link opens in Safari, choose **Open in the app**. The web page leaves the
  one-time code for the app.
- **Type the address** and enter the code or sign in with your username and password. Without a scheme,
  a local address uses HTTP and other addresses use HTTPS.

To send footage, open the same workspace on your iPhone, choose **Media → Upload**, select your clips and tap **Upload**.
The Mac’s **From my phone** screen lists the uploaded videos.

An account with a sign-in code turned on asks for it after the password (here and for a computer on the account): the
six digits from an authenticator app, which the iPhone's Passwords app can fill in, or one of its recovery codes. On a
server that asks every account for a code, one without it is sent to the server's sign-in page to set it up first.

Each sign-in cookie is kept in the Keychain and sent only to its server; the account's token is kept there too and
goes only to creatortoolset.com. The app never sends a request or its sign-in to another site's address, even one the
server passed on. The Keychain items sit in a group the app shares with its Share extension
(`com.creatortoolset.ios.shared`, in both targets' entitlements).

## Plug-ins

The phone learns what the server has the way the computer's app does: `GET /api/plugins` (which plug-ins),
`GET /api/auth/check` (which tools the account has) and `GET /api/library/:id/sources` (whether a plug-in's source
is the Media Library). A plug-in's screens live in `CreatorToolset/Studio/` and show only on a server that has it.

## Build and test

Xcode 26 or newer.

```sh
pnpm build:ios                         # simulator build
pnpm test:ios                          # unit tests (IOS_SIMULATOR=… picks the device)
```

The tests in `ServerTests.swift` run against a real server when one is given, and are skipped otherwise: sign-in,
the one-time sign-in link, a 70 MiB background upload, the duplicate answer, a New edit of two clips (waiting
on its uploads, then started with both as its sources), and the routes each screen reads.

```sh
TEST_RUNNER_CT_TEST_SERVER=http://127.0.0.1:43127 TEST_RUNNER_CT_TEST_PASSWORD=<APP_SECRET> pnpm test:ios
```

Use a scratch `DATA_DIR`. These tests sign in as `admin`, add files and temporarily enable sign-in codes.
On a fresh server, enable Originals in the test workspace's Media Library settings and turn on server video work
so the test can upload through a password session and play the processed clip.
`TEST_RUNNER_CT_TEST_STUDIO=1` when that server has the studio plug-in.
`-startTab <0-4>` or `-startTab chats|projects|media|publish|tools` as a launch argument opens that tab (for simulator
screenshots); in a debug build `-localServer <address>` adds a server without sign-in, `-OpenPath /assistant` (or any
page path) opens its screen on its tab, and
`-signinDemo list|none|password|old|add|problem|partly|code|wrong|setup` shows the sign-in screen with a made-up account and asks no server anything
(`-servers '<hex of a saved list's JSON>'` gives one launch a connected computer, so the tabs show).
`-newEdit YES` opens New edit on Projects, and in a debug build `-newEditFiles <path>,<path>` picks those files.

The server side of the contract is `apps/captions/api/ios-contract.test.ts` with
`apps/captions/api/__fixtures__/ios-public-paths.json`: every path the app calls. Add a path there when the app
starts calling it.

## On a phone, and TestFlight

Open `CreatorToolset.xcodeproj`, pick your team under Signing & Capabilities and run. To upload a build to App Store
Connect: `DEVELOPMENT_TEAM=<team id> pnpm --filter @creator-toolset/ios ios:archive` (the bundle id needs an App
Store Connect record under that team; a fork changes `PRODUCT_BUNDLE_IDENTIFIER` first).

### App Review

The app does nothing without a server, so each submission gives the reviewer a username and password for a test
account on a server with content in it (Tools → Computers → Add a computer → type its address, then the password
sign-in), in App Store Connect's sign-in fields, never in this repository. The notes to paste with it:

- Creator Toolset connects to the person's own Creator Toolset server: on their computer, on their home network
  (`http://` addresses, hence `NSAllowsArbitraryLoads`) or on a server they run. Nothing is hosted for them.
- Native screens: Chats, Projects with a prompter camera, Media with background uploads, Publish, Tools,
  Face Blur, Story Splitter, Caption Studio. Tools with no screen of their own open the server's web pages.
- Background modes: `audio` keeps a video playing in Picture in Picture and the read-aloud of a reply going with the
  phone locked. `fetch` checks for waiting work. `processing` prepares selected clips and retries uploads.
- Account: Sign in with Apple, Google or GitHub makes a creatortoolset.com account. Tools → Account → Delete account
  deletes it; Tools → Settings links the Privacy Policy and Terms.
