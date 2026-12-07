# installer/bin — pre-built service wrapper for Windows

`WinSW-x64.exe` is the [WinSW](https://github.com/winsw/winsw) service wrapper
used to register gresy as a Windows service. It is NOT committed to git
(3rd-party binary); `build-installer.mjs` requires it here before assembling
the archive.

## Fetch it once

`installer/fetch-winsw.mjs` downloads and pins it:

```sh
node installer/fetch-winsw.mjs
```

The script downloads WinSW v2.x x64 from GitHub releases, verifies the SHA256
against a pinned hash in `installer/winsw-pin.json`, and writes
`installer/bin/WinSW-x64.exe`. Re-run after bumping the pinned version.
