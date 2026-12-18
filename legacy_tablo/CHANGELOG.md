# Changelog

## 0.7.1

- Fix changing the live TV quality, which failed with "Authentication failure". The first time you change it, the add-on registers itself with the Tablo (it shows up as "Home Assistant Legacy Tablo"), the same way the Tablo apps do.
- Clearer message after changing the quality.

## 0.7.0

- Change the live TV quality from the Live TV tab, so remote viewing over a slow connection doesn't buffer.

## 0.6.1

- If the Tablo is offline when you open the add-on, the page keeps trying and fills in by itself once the Tablo is back. No need to reload or restart the add-on.

## 0.6.0

- Delete recordings: tap the trash button on a recording, then tap again to confirm.

## 0.5.0

- Record from the Guide: tap a later show to record that episode, or set its series to record new episodes or every airing.

## 0.4.0

- Finds the Tablo again when its IP address changes, such as after switching between Wi-Fi and Ethernet. No need to update `tablo_host`.

## 0.3.0

- New Guide tab: a 12-hour grid of every channel. Tap a show that's on now to watch it, or a later show for its details. Shows scheduled to record are marked with a red dot.

## 0.2.0

- Renamed to Legacy Tablo Viewer, with a new icon and logo.
- Live TV cards show what's on now and next, with a progress bar.
- Streams stay alive during long shows.
- Closing the player frees the tuner, so switching channels doesn't run out of tuners.

## 0.1.0

- First release: live TV, recordings, tuner and disk status.
