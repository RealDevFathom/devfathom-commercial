# Watch a recording from an audit entry or receipt

**Hardware acceptance is pending.** The supported source is a branch-local MediaMTX
recording exposed by the registered gateway. The app cannot query a DVR archive directly.
No camera, DVR or gateway needs to be changed to run the synthetic tests.

## Who can watch

The workspace owner or a member with an explicit `camera:playback` grant can watch a
recording only for a branch and source they can already access. In pharmacy Team, the
owner can grant **Watch camera recordings** with the usual fresh approval. An explicit
denial takes precedence. Cashiers and managers receive no new default grants.

- In **Audit log**, choose **Watch recording** beside a branch entry or in its details.
  This requires existing administrator access to the audit log. Restaurant uses the
  same player with its own active branches and camera registry.
- In the pharmacy counter, open a settled receipt or look it up by receipt number.
  Playback uses the completed sale time. The button stays outside the printable receipt.
- The player opens up to 30 seconds before the action and ends up to 60 seconds after.
  Select the action marker to jump to it, step by ten seconds or change cameras.
  The timestamp is in workspace time. A configured clock correction appears separately.

## Recorder prerequisites

The [registered gateway](001-configured-gateway-live-view.md) must already have an
authorized reader for the camera path. For playback the same verified HTTPS origin
must expose MediaMTX's authenticated `/list` and `/get` playback endpoints for that path.
A live-only HLS endpoint cannot supply recordings. Use a video-only, browser-decodable
fMP4 source. The app does no transcoding. Playback requests ignore upstream URLs.

Each `CAMERA_MEDIAMTX_BINDINGS` entry supports these optional server-only fields.

| Field                         | Meaning                                                                                                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `counterDeviceId`             | Registered counter or terminal ID. A match takes priority over the branch counter camera.                                                                |
| `recordingClockOffsetSeconds` | Recorder clock minus actual time in seconds. Positive means ahead. Defaults to zero. This correction is configured, never guessed.                       |
| `recordingRetentionDays`      | Whole days kept by the recorder. When supplied, the app refuses older reads. This does not change recorder settings or the still-photo retention period. |

With no retention setting the player reports a gap if the recorder has no coverage.
It cannot distinguish an expired recording from an offline camera from a gap alone.

## Privacy and verification

Each click authorizes one bounded request, with a 30-second delivery deadline.
Only an audit or sale ID and optional camera ID are accepted. After the gateway
read, the server rechecks access and commits a `camera.playback` audit entry before
releasing video. The entry records the viewer, source, camera, branch and time window.
A view means the server authorized release. Browser decoding may still fail.

The server buffers at most 48 MiB of video per read in memory. No persistent media
copy, reusable gateway link or export action is created. The client releases the
temporary video URL on close, camera change or after three minutes. Revocation
cannot recall bytes already delivered to a viewer.

For acceptance on approved equipment, use a controlled test transaction at a known
counter. Confirm the correct camera, action marker, clock correction and audit row.
Check that an ungranted cashier sees no control, that another branch is inaccessible,
and that a missing recording gives a readable explanation. Keep existing recordings
and recorder settings intact.
