# Creator Toolset helper

A Linux computer of yours (with or without an NVIDIA graphics card) turns speech into text for your Creator Toolset
server, with models it downloads itself. Today it makes the Media Library's transcripts when Settings → AI → Voice
runs them on your computers, and it keeps copies of your Media Library in a folder on it (Settings → Media Library →
Copies).

The server hands these files out itself, at `<server>/helper/`, so the computer needs nothing but the server's
address.

## Media Library and Editor work

For proxies, frame inspection and renders, choose Settings → Computers → Add computer → Linux → Media Library and Editor.
For library jobs on network shares without Editor work, choose Media Library only. Both use the same video service.
It runs separately from the speech helper. Each service needs its own one-time code.

On Linux, install Node 22.13 or newer, pnpm 10, Git, curl, FFmpeg and systemd. Copy the command from Settings
and run it as the Linux user who will do the work. The server needs an HTTPS address.

The command downloads the public release matching the Mac app, checks its tag, and builds it under
`~/.local/share/creator-toolset-worker/`. Without a Mac version it uses the latest public release.
If the one-time code expires during the build, copy the refreshed command. Setup reuses the finished build.
The pairing stays in `~/.config/ct-library-worker.env` with owner-only permissions.

Connect the network shares on Linux. Under Settings → Computers, choose the computer’s menu → Set up.

- **Change work** switches between Media Library only and Media Library and Editor. Library-only work reads media
  on connected network shares and in its own cache and job folders. Editor work can use files the Linux user
  can read and takes one library job at a time. Load balancing applies to the work the computer accepts.
- **Match this Mac** installs the matching public release when the versions differ or the worker’s version is
  unknown. It keeps the same connection, work settings and data. Older installations first report their version
  after this update. Mac updates do not automatically restart the Linux service.

Run the command on the selected computer when idle. It checks the server and computer before changing the service.
If setup stops partway through, run the same command again. After removing the computer, use Add computer to connect it
again. To keep the service running after logging out, run `loginctl enable-linger "$USER"`.

## Speech and copies

Choose Settings → Computers → Add computer → Linux → Speech and copies. Run the command on Linux as the user
who will run the service. The one-time code lasts ten minutes.

It needs Python 3 and curl (and `uv` or `python3-venv`). It puts everything in `~/.local/share/creator-toolset-helper`
(`CT_HELPER_HOME` to change it), pairs this computer with your account, installs faster-whisper and onnx-asr in its own
virtual environment (with CUDA 12's cuBLAS and cuDNN when `nvidia-smi` is there) and starts the systemd user service
`creator-toolset-helper`. To keep it running while you are logged out: `loginctl enable-linger $USER`.

By hand: copy `helper.py` and `requirements.txt`, make a virtual environment with them, then
`python helper.py pair <server> <code>` and `python helper.py run`.

## Docker (a NAS that keeps a copy)

On a NAS (a TrueNAS custom app, or any Docker host) the helper keeps copies of your Media Library and nothing else:
the image has the standard library only, no speech models. Build it from this folder's `Dockerfile` and `helper.py`:

```sh
mkdir helper && cd helper && curl -fsSL -O <server>/helper/Dockerfile -O <server>/helper/helper.py
docker build -t creator-toolset-helper .
docker run -d --restart unless-stopped --name creator-toolset-helper \
  -e CT_SERVER=<server> -e CT_PAIR_CODE=<code> \
  -v /mnt/tank/helper:/data -v /mnt/tank/library-copy:/copies creator-toolset-helper
```

It runs as user and group 568 (the TrueNAS apps user), never root, so the copy's files belong to that user. Another
user: `docker build --build-arg PUID=1000 --build-arg PGID=1000 .`, or `docker run --user 1000:1000`. Both folders must
be writable by it.

`/data` keeps its token (`config.json`, mode 0600): the code is used once, on the first start. Make it a bind mount
of a folder on the host as above: with no mount, or an anonymous volume, the pairing is lost each time the container
is made again (an update), and the code no longer works. Mount the dataset the copy goes in at `/copies`. When the
dataset is not mounted the copy finds no marker there and asks to be reconnected; it never writes into the empty
folder under it. Then in Creator Toolset: Settings → Media Library → Copies → Add copy → this computer →
`/copies`. `/copies` is on its folder list (`CT_FOLDERS`, see Folders below); add `-e CT_FOLDERS=/copies:/footage`
for more. A folder mounted at another path than on the NAS (`-v /mnt/tank/footage:/footage`) has both paths in its
folder record (`hostPath`, `mountPath`): the helper reads it at `/footage` and reports the NAS's path, so every computer
reads the same one. Once the computer is removed in Settings → Devices the helper exits (status 3) on each start: stop the
container, empty `/data` and start it again with a new code.

## What it does

- Keeps a long poll open to the server, also while it downloads or transcribes (a computer silent for 40 s is offline).
- Downloads only the models you press Download for under Settings → AI → Voice, from the model's Hugging Face
  conversion, into `models/<id>/`, and deletes the ones you remove. Nothing else is deleted.
- Runs Whisper (large-v3 turbo, large-v3) with faster-whisper: on the graphics card in float16, else on the CPU in int8.
  Parakeet TDT 0.6B v3 (English) with onnx-asr, on the CPU.
- Sends back the words with their times. One transcript at a time.
- A copy: one file at a time, each written as `.<name>.<computer id>.partial`, checked on the disk against the
  library's size and checksum and renamed. A newer version moves the older one into `.versions/`; a file of yours in
  the way stays and the new one goes beside it as `<name> 2`. `.creatortoolset-copy.json` at the folder's top says
  which copy it is (without it, or on another disk than when the job began, the copy asks to be reconnected);
  `.creatortoolset-copy.lock` keeps a second computer out. A Mac and a helper read and write the same folder the same
  way. Nothing in the folder is ever deleted but this computer's own partials. Copies need no speech libraries.
- Sends an original it holds to the server when another computer's copy needs it.
- Reports its disks (network shares and local disks) every minute, and lists its folders (Folders below).

## Folders

The helper reads and writes only in the folders on its list. The server can't add one: a folder listing (Add copy's
folder browser) or a copy into a folder that is not on it is refused with a sentence that says so. The list is:

- the folders you add on this computer: `helper.py add <folder>` (in a container, `helper.py add <folder> <path on the
  host>`), `helper.py remove <folder>`, `helper.py folders` to see them; and `CT_FOLDERS` (":"-separated);
- the copy folders it already keeps (`copies.json`);
- your Settings → Folders Media folders for this computer, from the server, each only while it is there (its path in
  the container exists).

Every 15 minutes, and at once when the server's folders change, it lists each Media folder of this computer: the size
and time of each video, sound and picture file, and a fingerprint of it (SHA-256 of its size, first MiB and last MiB),
read one file at a time with a pause between files and kept in `scans.json`, so a file is read again only when its
size or time changes. It sends the listing in pages of up to 2000 files; the server answers the files it does not know
and the helper indexes each where it is (its fingerprint, and its length and size when `ffprobe` is there). No file is
uploaded. A folder that is not there is reported as not found, or, when the drive it is on was connected before and
is not now, as that drive being away: its files read "not checked", never "missing". A folder that can't be read in 10
seconds is named as unreadable and its files are not checked this time. A file the helper copies is hashed (SHA-256)
and the hash goes with the next listing. Each computer keeps its own id (`machineId` in `config.json`), so pairing it
again keeps its place in your library.

## Logs, stop, remove

```sh
journalctl --user -u creator-toolset-helper -f
systemctl --user disable --now creator-toolset-helper
rm ~/.config/systemd/user/creator-toolset-helper.service
rm -r ~/.local/share/creator-toolset-helper
```

Removing the computer in Settings → Devices ends its token: the helper stops and asks to be paired again.

## Licences of the models

Whisper large-v3 turbo by OpenAI (MIT), Whisper large-v3 by OpenAI (Apache-2.0), Parakeet TDT 0.6B v3 by NVIDIA
(CC-BY-4.0). The helper downloads community conversions of them for its runtimes: deepdml/faster-whisper-large-v3-turbo-ct2,
Systran/faster-whisper-large-v3, istupakov/parakeet-tdt-0.6b-v3-onnx.
