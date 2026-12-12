<p align="center"><img src="art/logo-500.png" alt="Legacy Tablo Viewer" width="400"></p>

A Home Assistant add-on for watching live TV and recordings from a **legacy Tablo OTA DVR**, right from the Home Assistant sidebar.

Tablo no longer develops for its legacy devices, and its web app no longer works in Chrome. This add-on talks to the Tablo on your local network and serves everything through Home Assistant, so it works in any browser and in the Home Assistant mobile apps, at home or remotely.

![Guide grid with a show's recording options open](art/screenshot-guide.png)

| Live TV | Recordings |
| --- | --- |
| ![Live TV channels with what's on now and next](art/screenshot-live.png) | ![Recordings library](art/screenshot-recordings.png) |

## Features

- **Live TV** with what's on now and next for every channel, and a progress bar for the current show
- **Guide grid** for the next 12 hours: tap a show that's on now to watch it, or any later show to record it, or record every new or every airing of a series. Shows scheduled to record are marked with a red dot.
- **Recordings** library with thumbnails and a filter; delete a recording from its card
- **Plays in the browser** using hls.js (Chrome, Firefox, Edge, Safari) or native HLS where needed
- **Tuner and disk status** in the header
- **No direct browser-to-Tablo connection**: the add-on proxies the API and the video, so it works over Home Assistant remote access, Tailscale, and HTTPS, and avoids Chrome's local network restrictions

## Requirements

- Home Assistant OS or Supervised (add-ons are not available on Container or Core installs)
- A legacy network-connected Tablo (DUAL, DUAL LITE, QUAD and similar). Tested on a DUAL LITE running firmware 2.2.60. The 4th-generation and HDMI Tablos use a different, authenticated API and are not supported.
- A Tablo guide subscription for program names; channels and recordings still play without one

## Install

[![Add repository to Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fbradymholt%2Fha-legacy-tablo)

Or manually:

1. In Home Assistant go to **Settings → Add-ons → Add-on Store**, open the **⋮** menu and choose **Repositories**.
2. Add `https://github.com/bradymholt/ha-legacy-tablo`.
3. Find **Legacy Tablo Viewer** in the store, click **Install**, then **Start**.
4. Turn on **Show in sidebar**.

## Configuration

| Option | Description |
|---|---|
| `tablo_host` | Optional. The Tablo's IP address, e.g. `192.168.1.50`. If it's empty or the Tablo stops answering there (its IP changed), the add-on finds it through Tablo's discovery service, which only works when Home Assistant and the Tablo share an internet connection. A fixed IP from your router is still the most reliable option. |

## How it works

Legacy Tablos run an unauthenticated JSON API on port 8885. To play something, the add-on asks the Tablo to start a session, which returns an HLS playlist. The add-on rewrites the playlist so every request goes back through it, forwards byte-range requests for the video segments, and keeps the session alive while you watch. Closing the player ends the session so the tuner is free for the next channel.

Video is streamed at the Tablo's own quality setting (set in the Tablo's settings, separately for live TV and recordings). If remote viewing stutters, lower the live TV quality to 720p.

## Disclaimer

This is an unofficial project. It is not affiliated with, endorsed by, or supported by Tablo or its owners. "Tablo" is used only to describe the devices this add-on works with.

## License

MIT. Bundles [hls.js](https://github.com/video-dev/hls.js) (Apache License 2.0).
